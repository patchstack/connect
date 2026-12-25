// Which packages get the full probe tier: the list bundled with this release (ADVISORY_PACKAGES), and, for
// a build that holds a site credential, the packages the API reports advisories for in the app's own
// locked versions. Never fewer than the bundled list.
//
// The request carries the contract version and the name and exact version of each locked package the
// lockfile records as installed from the public npm registry (locked-packages.ts), deduplicated and
// capped (`advisory_lookup` in probe-contract.json). Nothing else about the app is sent: no source, no
// paths, no workspace, local, git or private-registry package. The site credential and the API base are
// the ones every other command uses (PATCHSTACK_PULSE_AUTH or PATCHSTACK_API_KEY, `.patchstackrc.local.json`,
// PATCHSTACK_SITE_UUID and PATCHSTACK_ENDPOINT or `.patchstackrc.json`), exchanged for a bearer token as
// the rule fetch does. Where the exchange gives no token, nothing is sent.
//
// One lookup per project folder and process, whatever the number of modules or bundler environments.
// The answer is cached under `node_modules/.cache/patchstack/`, keyed by the request body, the endpoint
// and the contract version, for the TTL the API gives (bounded); a second, smaller file maps a hash of the
// unparsed lockfiles and settings to that key, so a fresh answer is found without parsing the lockfile.
// A 403, 404 or 410 is remembered for an hour under the same key, and no request is made meanwhile. A
// failed lookup uses a cached answer for the same request however old, else the bundled list; it never
// fails a build. Build processes that look up the same request at once share one request through a lock
// file beside the cache.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { threadId } from 'node:worker_threads';
import { PROBE_CONTRACT } from '../protect/probes/probe-contract.js';
import { switchSetting } from '../protect/probes/switch.js';
import { readBoundedJson } from '../bounded-response.js';
import { resolveConfig } from '../config.js';
import { assertConnectableEndpoint, isCanonicalUuid } from '../endpoint-policy.js';
import { clearPulseToken, getPulseToken } from '../pulse-token.js';
import type { Config } from '../types.js';
import { lockfileStamp, publicLockedPackages, readLockfileInputs } from './locked-packages.js';
import { writeWhole } from './write-whole.js';

/** Which source decided the list a build used. */
export type AdvisoryListSource = 'api' | 'cache' | 'stale-cache' | 'bundled';

/**
 * The packages the API added to the bundled lists for this build. Plain data, so it can travel in loader
 * options to bundler workers.
 */
export interface AdvisoryList {
  source: AdvisoryListSource;
  /** Packages given the tier of ADVISORY_PACKAGES, besides those in it. */
  packages: string[];
  /** Packages given return probes as RETURN_PROBE_PACKAGES are, besides those in it. */
  returnProbes: string[];
}

export interface AdvisoryLookupOptions {
  /** The project folder: where the lockfile, the config files and `node_modules` are. Default the working directory. */
  cwd?: string;
  /** `false` skips the lookup: the bundled list, and no request. */
  advisoryLookup?: boolean;
  /** Environment to read the lookup's own settings from (the switches and the timeout). Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** For tests. */
  fetchImpl?: typeof fetch;
  /** Where the one informational line goes. Default `console.log`. */
  log?: (line: string) => void;
  /** For tests: the clock. */
  now?: () => number;
}

const LOOKUP = PROBE_CONTRACT.advisory_lookup;
const LIMITS = LOOKUP.limits;
const NAME = new RegExp(LOOKUP.name_pattern);
const VERSION = new RegExp(LOOKUP.version_pattern);
const ADVISORY = new RegExp(PROBE_CONTRACT.advisory_pattern as string);
const TIERS = new Set(LOOKUP.tiers);
const RESPONSE_FIELDS = new Set(LOOKUP.response_fields);
const PACKAGE_FIELDS = new Set(LOOKUP.response_package_fields);
/** The cache folder inside the project's `node_modules`. */
export const ADVISORY_CACHE_DIR = join('node_modules', '.cache', 'patchstack');
const CACHE_PREFIX = 'advisory-list-';
/** A refusal remembered: a 403, 404 or 410 for a request. */
const FAILURE_PREFIX = 'advisory-refused-';
/** From a hash of the unparsed lockfiles and settings to the request key. */
const SOURCE_PREFIX = 'advisory-source-';
/** The effective list's hash, which bundler caches depend on. */
export const ADVISORY_STAMP_FILE = 'advisory-list.stamp';
const CACHE_VERSION = 2;
/** Cache files of each kind kept; the oldest go first. */
const CACHE_KEEP = 16;
/** How long a refusal is remembered. */
const REFUSAL_TTL_MS = 3600_000;
/** Statuses that say the endpoint or the site does not answer this lookup, and will not for a while. */
const REMEMBERED_STATUSES = new Set([403, 404, 410]);
const LOG_PREFIX = '[patchstack] dormant probes:';

export const BUNDLED_LIST: AdvisoryList = Object.freeze({ source: 'bundled', packages: [], returnProbes: [] }) as AdvisoryList;

/** One package as sent. */
export interface LockedPackage {
  name: string;
  version: string;
}

/** One package as the API answers it, after validation. */
export interface AdvisoryEntry {
  name: string;
  version: string;
  tier: 'full' | 'return';
  advisories?: string[];
}

/** The settings that turn the lookup off, and the timeout, from the environment and `.patchstackrc.json`. */
export function advisoryLookupSettings(
  env: Record<string, string | undefined>,
  dir: string,
  option?: boolean,
): { on: boolean; why?: string; timeoutMs: number } {
  const timeoutMs = lookupTimeout(env.PATCHSTACK_PROBES_ADVISORY_TIMEOUT_MS);
  if (switchSetting('PATCHSTACK_PROBES', env.PATCHSTACK_PROBES, true) === false) return { on: false, why: 'PATCHSTACK_PROBES is off', timeoutMs };
  let file: { probes?: unknown } = {};
  try {
    file = JSON.parse(readFileSync(join(dir, '.patchstackrc.json'), 'utf8')) as { probes?: unknown };
  } catch {
    // No config file, or one that does not parse: nothing in it turns the lookup off.
  }
  if (option === false) return { on: false, why: 'advisoryLookup is false', timeoutMs };
  const probes = file?.probes;
  const fromFile = probes !== null && typeof probes === 'object' ? (probes as { advisoryLookup?: unknown }).advisoryLookup : undefined;
  if (!switchSetting('PATCHSTACK_PROBES_ADVISORY_LOOKUP', env.PATCHSTACK_PROBES_ADVISORY_LOOKUP, fromFile !== false)) {
    return { on: false, why: 'the advisory lookup is off', timeoutMs };
  }
  return { on: true, timeoutMs };
}

/** The lookup's time budget in milliseconds: the setting within its bounds, or the default. */
export function lookupTimeout(value: string | undefined): number {
  const n = Number(value);
  if (value === undefined || value.trim() === '' || !Number.isFinite(n)) return LIMITS.defaultTimeoutMs;
  return Math.min(LIMITS.maxTimeoutMs, Math.max(LIMITS.minTimeoutMs, Math.round(n)));
}

/**
 * The packages to send, from what a lockfile lists: names and versions only, deduplicated, valid as the
 * contract says, production packages before development-only ones, then by name and version; at most
 * maxPackages, and as many as fit in maxRequestBytes. What is past the cap is not looked up, and keeps
 * the bundled tier. `dropped` counts it.
 */
export function lookupRequest(entries: ReadonlyArray<{ name: string; version: string; dev?: boolean }>): { body: string; sent: LockedPackage[]; dropped: number } {
  const seen = new Map<string, { name: string; version: string; dev: boolean }>();
  for (const entry of entries) {
    const { name, version } = entry;
    if (typeof name !== 'string' || typeof version !== 'string') continue;
    if (name.length > LIMITS.maxNameLength || version.length > LIMITS.maxVersionLength || !NAME.test(name) || !VERSION.test(version)) continue;
    const key = `${name}@${version}`;
    const dev = entry.dev === true;
    const known = seen.get(key);
    if (!known) seen.set(key, { name, version, dev });
    else if (!dev) known.dev = false;
  }
  const ordered = [...seen.values()].sort((a, b) => Number(a.dev) - Number(b.dev) || compare(a.name, b.name) || compare(a.version, b.version));
  const head = `{"contract":${JSON.stringify(PROBE_CONTRACT.version)},"packages":[`;
  let bytes = Buffer.byteLength(head) + 2;
  const sent: LockedPackage[] = [];
  for (const { name, version } of ordered) {
    if (sent.length >= LIMITS.maxPackages) break;
    const size = Buffer.byteLength(JSON.stringify({ name, version })) + (sent.length > 0 ? 1 : 0);
    if (bytes + size > LIMITS.maxRequestBytes) break;
    bytes += size;
    sent.push({ name, version });
  }
  const body = JSON.stringify({ contract: PROBE_CONTRACT.version, packages: sent });
  return { body, sent, dropped: ordered.length - sent.length };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The API's answer, checked against the contract: null where anything in it does not fit. Entries for a
 * name and version that were not sent are left out, as are duplicates. `ttl` is clamped to its bounds.
 */
export function validateLookupResponse(data: unknown, sent: ReadonlyArray<LockedPackage>): { packages: AdvisoryEntry[]; ttl: number } | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (Object.keys(record).some((key) => !RESPONSE_FIELDS.has(key))) return null;
  const list = record.packages;
  if (!Array.isArray(list) || list.length > LIMITS.maxPackages) return null;
  let ttl = LIMITS.defaultTtl;
  if (record.ttl !== undefined) {
    if (typeof record.ttl !== 'number' || !Number.isInteger(record.ttl) || record.ttl < 0) return null;
    ttl = Math.min(LIMITS.maxTtl, Math.max(LIMITS.minTtl, record.ttl));
  }
  const asked = new Set(sent.map(({ name, version }) => `${name}@${version}`));
  const kept = new Map<string, AdvisoryEntry>();
  for (const item of list as unknown[]) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const entry = item as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !PACKAGE_FIELDS.has(key))) return null;
    const { name, version, tier, advisories } = entry;
    if (typeof name !== 'string' || typeof version !== 'string' || typeof tier !== 'string' || !TIERS.has(tier)) return null;
    if (name.length > LIMITS.maxNameLength || version.length > LIMITS.maxVersionLength) return null;
    if (advisories !== undefined) {
      if (!Array.isArray(advisories) || advisories.length > LIMITS.maxAdvisoriesPerPackage) return null;
      if (advisories.some((id) => typeof id !== 'string' || !ADVISORY.test(id))) return null;
    }
    const key = `${name}@${version}`;
    if (!asked.has(key)) continue;
    const known = kept.get(key);
    // One entry per package and version: `return` includes what `full` gives.
    if (known && (known.tier === 'return' || tier === 'full')) continue;
    kept.set(key, { name, version, tier: tier as AdvisoryEntry['tier'], ...(advisories !== undefined ? { advisories: [...(advisories as string[])] } : {}) });
  }
  return { packages: [...kept.values()], ttl };
}

/** The lists a validated answer gives. */
function listFrom(source: AdvisoryListSource, entries: AdvisoryEntry[]): AdvisoryList {
  const packages = new Set<string>();
  const returnProbes = new Set<string>();
  for (const entry of entries) {
    packages.add(entry.name);
    if (entry.tier === 'return') returnProbes.add(entry.name);
  }
  return { source, packages: [...packages].sort(), returnProbes: [...returnProbes].sort() };
}

/** The lookup URL for a manifest endpoint: beside `/manifest`, as the rules URL is. */
export function lookupUrl(manifestEndpoint: string, siteUuid: string): string {
  const url = new URL(manifestEndpoint);
  const path = url.pathname.replace(/\/$/, '');
  const tail = LOOKUP.path.replace('{site}', encodeURIComponent(siteUuid));
  url.pathname = path.endsWith('/manifest') ? `${path.slice(0, -'/manifest'.length)}${tail}` : `/monitor/pulse${tail}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}


interface CacheEntry {
  version: number;
  key: string;
  fetchedAt: number;
  ttl: number;
  packages: AdvisoryEntry[];
}

/** The largest cache file read: an answer is at most maxResponseBytes, and its entry little more. */
const CACHE_MAX_BYTES = LIMITS.maxResponseBytes * 2;
/** The largest refusal or source file read. */
const SMALL_MAX_BYTES = 4096;

const fileFor = (dir: string, prefix: string, key: string) => join(dir, `${prefix}${key.slice(0, 32)}.json`);

/** A file's JSON, where it is a plain file (never a link) no larger than `max`; else null. Throws where it does not parse. */
function readBoundedFile(file: string, max: number): unknown {
  const info = lstatSync(file);
  if (!info.isFile() || info.size > max) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * A cache entry for `key`, checked again against the contract. `sent` is the request; null where it is
 * not at hand (found through the lockfile's hash), and then the entry's own packages stand for it, since
 * the key binds them to the request they answered.
 */
function readCache(file: string, key: string, sent: LockedPackage[] | null): CacheEntry | null {
  try {
    const data = readBoundedFile(file, CACHE_MAX_BYTES) as Partial<CacheEntry> | null;
    if (data?.version !== CACHE_VERSION || data.key !== key || typeof data.fetchedAt !== 'number' || !Number.isFinite(data.fetchedAt)) return null;
    const asked = sent ?? (Array.isArray(data.packages) ? (data.packages as unknown[]).map((p) => (p ?? {}) as LockedPackage) : []);
    const checked = validateLookupResponse({ packages: data.packages, ttl: data.ttl }, asked);
    return checked ? { version: CACHE_VERSION, key, fetchedAt: data.fetchedAt, ttl: checked.ttl, packages: checked.packages } : null;
  } catch {
    return null;
  }
}

const fresh = (entry: CacheEntry, now: number) => entry.fetchedAt <= now + 60_000 && now - entry.fetchedAt < entry.ttl * 1000;

/** Whether the API refused the request for `key` (403, 404, 410) within the last hour. */
function refusedRecently(dir: string | null, key: string, now: number): boolean {
  if (dir === null) return false;
  try {
    const data = readBoundedFile(fileFor(dir, FAILURE_PREFIX, key), SMALL_MAX_BYTES) as { version?: unknown; key?: unknown; at?: unknown } | null;
    if (data?.version !== CACHE_VERSION || data.key !== key || typeof data.at !== 'number' || !Number.isFinite(data.at)) return false;
    return data.at <= now + 60_000 && now - data.at < REFUSAL_TTL_MS;
  } catch {
    return false;
  }
}

/** The request key and the count past the cap that the lockfiles and settings hashed to `source` gave, where known. */
function readSource(dir: string | null, source: string): { key: string; dropped: number } | null {
  if (dir === null) return null;
  try {
    const data = readBoundedFile(fileFor(dir, SOURCE_PREFIX, source), SMALL_MAX_BYTES) as { version?: unknown; source?: unknown; key?: unknown; dropped?: unknown } | null;
    if (data?.version !== CACHE_VERSION || data.source !== source || typeof data.key !== 'string' || !/^[0-9a-f]{64}$/.test(data.key)) return null;
    return { key: data.key, dropped: typeof data.dropped === 'number' && Number.isInteger(data.dropped) && data.dropped >= 0 ? data.dropped : 0 };
  } catch {
    return null;
  }
}

/** Write a small cache file, best effort: a read-only `node_modules` only means the next build asks again. */
function keep(dir: string | null, prefix: string, key: string, data: unknown): void {
  if (dir === null) return;
  try {
    const file = fileFor(dir, prefix, key);
    writeWhole(file, JSON.stringify(data));
    prune(dir, prefix, file.slice(dir.length + 1));
  } catch {
    // Not writable.
  }
}

/** Keep the newest files of one kind only. */
function prune(dir: string, prefix: string, keep: string): void {
  try {
    const files = readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
      .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const { name } of files.slice(CACHE_KEEP)) if (name !== keep) unlinkSync(join(dir, name));
  } catch {
    // Pruning is best effort.
  }
}

type Outcome = { ok: true; packages: AdvisoryEntry[]; ttl: number } | { ok: false; reason: string; status?: number };

/**
 * One request within `timeoutMs`, the credential exchange included. The token comes first: without one,
 * the package list is not sent. A 401 renews the token once, and is sent again only with a new one.
 */
async function request(
  config: Config,
  url: string,
  body: string,
  sent: LockedPackage[],
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Outcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<Outcome>((done) => {
    timer = setTimeout(() => {
      controller.abort();
      done({ ok: false, reason: `no answer within ${timeoutMs} ms` });
    }, timeoutMs);
  });
  const attempt = (async (): Promise<Outcome> => {
    const configured = { ...config, timeoutMs };
    try {
      assertConnectableEndpoint(configured, url);
    } catch {
      return { ok: false, reason: 'the endpoint is not one requests are sent to' };
    }
    const send = async (): Promise<Response | null> => {
      const token = await getPulseToken(configured, fetchImpl);
      if (token === null || controller.signal.aborted) return null;
      return fetchImpl(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': '@patchstack/connect', Authorization: `Bearer ${token}` },
        body,
        signal: controller.signal,
      });
    };
    try {
      let response = await send();
      if (response !== null && response.status === 401) {
        void response.body?.cancel().catch(() => {});
        clearPulseToken(configured);
        response = await send();
      }
      if (response === null) return { ok: false, reason: 'the credential was refused or the API could not be reached' };
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        return { ok: false, reason: `the API answered ${response.status}`, status: response.status };
      }
      let data: unknown;
      try {
        data = await readBoundedJson(response, LIMITS.maxResponseBytes);
      } catch (error) {
        const message = (error as Error)?.message ?? '';
        return { ok: false, reason: /exceeds/.test(message) ? 'the answer is too large' : 'the answer is not JSON' };
      }
      const checked = validateLookupResponse(data, sent);
      return checked ? { ok: true, ...checked } : { ok: false, reason: 'the answer does not fit the contract' };
    } catch {
      return { ok: false, reason: controller.signal.aborted ? `no answer within ${timeoutMs} ms` : 'the API could not be reached' };
    }
  })();
  try {
    return await Promise.race([attempt, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** A lock older than this was left by a process that stopped: no lookup runs longer. */
const STALE_LOCK_MS = LIMITS.maxTimeoutMs + 5_000;

/**
 * Hold the lock for `key` while `work` runs, so build processes that look up the same request at once
 * send it once. Where another process holds it, wait for what it leaves in the cache, up to `waitMs`;
 * a string is why there is nothing. Where no lock can be made (no writable cache folder), `work` runs.
 */
async function withLock<T>(lockFile: string | null, waitMs: number, work: () => Promise<T>, waited: () => T | null): Promise<T | string> {
  if (lockFile === null) return work();
  const mine = `${process.pid}.${threadId}.${randomBytes(6).toString('hex')}`;
  const take = (): boolean | null => {
    let fd: number;
    try {
      fd = openSync(lockFile, 'wx');
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'EEXIST' ? false : null;
    }
    try {
      writeSync(fd, mine);
    } catch {
      // An empty lock still holds.
    } finally {
      closeSync(fd);
    }
    return true;
  };
  let got = take();
  if (got === false) {
    // A stale lock is moved aside under a name of this process's own. A rename succeeds for one process
    // only, so one process takes the lock over; where what was moved is not stale after all (another
    // process took the lock over meanwhile), it is put back.
    try {
      if (Date.now() - statSync(lockFile).mtimeMs > STALE_LOCK_MS) {
        const aside = `${lockFile}.${mine}.stale`;
        renameSync(lockFile, aside);
        const moved = lstatSync(aside);
        if (Date.now() - moved.mtimeMs > STALE_LOCK_MS) got = take();
        else {
          try {
            linkSync(aside, lockFile);
          } catch {
            // Yet another lock is there now; it holds.
          }
        }
        unlinkSync(aside);
      }
    } catch {
      // Moved or removed by another process meanwhile: wait for that one.
    }
  }
  if (got === null) return work();
  if (got) {
    try {
      return await work();
    } finally {
      try {
        // Only a lock of this process's own: one taken over as stale is another's now.
        if (readFileSync(lockFile, 'utf8') === mine) unlinkSync(lockFile);
      } catch {
        // Already gone.
      }
    }
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise((done) => setTimeout(done, 50));
    const answer = waited();
    if (answer !== null) return answer;
    if (!existsSync(lockFile)) return waited() ?? 'the lookup another build process made failed';
  }
  return `the lookup another build process made gave no answer within ${waitMs} ms`;
}

/** The lookup itself, without the memo `resolveAdvisoryList` keeps for a build. */
export async function lookupAdvisoryList(options: AdvisoryLookupOptions = {}): Promise<{ list: AdvisoryList; line: string | null; freshForMs?: number }> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const settings = advisoryLookupSettings(env, cwd, options.advisoryLookup);
  // Switched off, or nothing to look up with (no site credential, no lockfile): the bundled list, said by
  // nothing, as a build without either is the usual case and not a failure.
  const quiet = { list: BUNDLED_LIST, line: null };
  if (!settings.on) return quiet;
  const bundled = (why: string) => ({ list: BUNDLED_LIST, line: `${LOG_PREFIX} the advisory list bundled with this release (${why})` });
  let config: Config;
  try {
    config = await resolveConfig({ cwd });
  } catch {
    return bundled('the project configuration does not read');
  }
  if (!isCanonicalUuid(config.siteUuid) || typeof config.pulseAuth !== 'string' || config.pulseAuth === '') return quiet;
  // A custom endpoint only the committed config names is not used until it is confirmed, as for every request.
  if (config.endpointTrusted === false) return bundled('the endpoint in .patchstackrc.json is not confirmed');
  let url: string;
  try {
    url = lookupUrl(config.endpoint, config.siteUuid);
  } catch {
    return bundled('the endpoint is not a URL');
  }
  const inputs = readLockfileInputs(cwd, env);
  if (inputs === null) return quiet;
  const cacheDir = existsSync(join(cwd, 'node_modules')) ? join(cwd, ADVISORY_CACHE_DIR) : null;
  const summary = (list: AdvisoryList, dropped: number) =>
    `${list.packages.length} with advisories in this app's locked versions${dropped > 0 ? `; ${dropped} past the request cap not looked up` : ''}`;
  // How long an answer stays fresh from now: what is left of its TTL.
  const freshFor = (fetchedAt: number, ttl: number) => Math.max(0, fetchedAt + ttl * 1000 - now());
  const fromCache = (entry: CacheEntry, dropped: number) => {
    const list = listFrom('cache', entry.packages);
    return { list, line: `${LOG_PREFIX} advisory list from the cache (${summary(list, dropped)})`, freshForMs: freshFor(entry.fetchedAt, entry.ttl) };
  };
  // While the API refuses this request, nothing is asked and nothing said: an expired answer, else the bundled list.
  const whileRefused = (entry: CacheEntry | null) => (entry ? { list: listFrom('stale-cache', entry.packages), line: null } : quiet);

  // The answer these lockfiles and settings gave before, found without parsing them.
  const source = createHash('sha256').update(`${url}\n${PROBE_CONTRACT.version}\n${CACHE_VERSION}\n${inputs.digest}`).digest('hex');
  const known = readSource(cacheDir, source);
  if (known !== null && cacheDir !== null) {
    const entry = readCache(fileFor(cacheDir, CACHE_PREFIX, known.key), known.key, null);
    if (entry && fresh(entry, now())) return fromCache(entry, known.dropped);
    if (refusedRecently(cacheDir, known.key, now())) return whileRefused(entry);
  }

  const locked = await publicLockedPackages(cwd, inputs, env);
  if (locked === null) return quiet;
  const { body, sent, dropped } = lookupRequest(locked);
  if (sent.length === 0) return bundled('no package from the public npm registry in the lockfile');
  const key = createHash('sha256').update(`${url}\n${PROBE_CONTRACT.version}\n${body}`).digest('hex');
  const cacheFile = cacheDir === null ? null : fileFor(cacheDir, CACHE_PREFIX, key);
  keep(cacheDir, SOURCE_PREFIX, source, { version: CACHE_VERSION, source, key, dropped });

  const cached = cacheFile === null ? null : readCache(cacheFile, key, sent);
  if (cached && fresh(cached, now())) return fromCache(cached, dropped);
  if (refusedRecently(cacheDir, key, now())) return whileRefused(cached);

  let lockFile: string | null = null;
  if (cacheDir !== null) {
    try {
      mkdirSync(cacheDir, { recursive: true });
      lockFile = join(cacheDir, `${CACHE_PREFIX}${key.slice(0, 32)}.lock`);
    } catch {
      lockFile = null;
    }
  }
  type Shared = Outcome & { shared?: true; refused?: true };
  const fromOther = (): Shared | null => {
    const entry = cacheFile === null ? null : readCache(cacheFile, key, sent);
    if (entry && fresh(entry, now())) return { ok: true, packages: entry.packages, ttl: entry.ttl, shared: true };
    return refusedRecently(cacheDir, key, now()) ? { ok: false, reason: 'refused', refused: true } : null;
  };
  const outcome = await withLock<Shared>(lockFile, settings.timeoutMs, async () => {
    const result = await request(config, url, body, sent, settings.timeoutMs, options.fetchImpl ?? globalThis.fetch);
    // Only an answer that fits the contract is kept, and a refusal for an hour; a server error, a timeout
    // or a network failure never is.
    if (result.ok) keep(cacheDir, CACHE_PREFIX, key, { version: CACHE_VERSION, key, fetchedAt: now(), ttl: result.ttl, packages: result.packages } satisfies CacheEntry);
    else if (result.status !== undefined && REMEMBERED_STATUSES.has(result.status)) keep(cacheDir, FAILURE_PREFIX, key, { version: CACHE_VERSION, key, at: now(), status: result.status });
    return result;
  }, fromOther);
  if (typeof outcome !== 'string' && outcome.ok) {
    const list = listFrom(outcome.shared ? 'cache' : 'api', outcome.packages);
    return { list, line: `${LOG_PREFIX} advisory list from ${outcome.shared ? 'the cache' : 'the Patchstack API'} (${summary(list, dropped)})`, freshForMs: outcome.ttl * 1000 };
  }
  if (typeof outcome !== 'string' && outcome.refused) return whileRefused(cached);
  const reason = typeof outcome === 'string' ? outcome : outcome.reason;
  if (cached) {
    const list = listFrom('stale-cache', cached.packages);
    return { list, line: `${LOG_PREFIX} advisory list from an expired cache entry, as the lookup failed (${reason}; ${summary(list, dropped)})` };
  }
  return bundled(`the lookup failed: ${reason}`);
}

/** How often a remembered list checks that the lockfiles it was looked up for are unchanged. */
const LOCKFILE_RECHECK_MS = 1000;
/** How long a list with no TTL of its own (bundled, refused, or after a failure) is remembered. */
const REMEMBER_MS = 5 * 60_000;

interface Remembered {
  list: Promise<AdvisoryList>;
  /** The lockfiles as they were on disk when the lookup started. */
  lockfiles: string;
  checkedAt: number;
  /** Until the lookup answers, the list is shared; then it holds for the answer's TTL. */
  expiresAt: number;
}

const memo = new Map<string, Remembered>();

/**
 * The advisory list for the project in `cwd`, said in one line when it is looked up. Remembered per folder
 * and setting for one build generation: modules of the same build share one lookup, and a later build
 * (a watch-mode rebuild after `npm install`, say) looks again once the lockfiles change on disk or the
 * answer's TTL has passed. Never rejects: any failure gives the bundled list.
 */
export function resolveAdvisoryList(options: AdvisoryLookupOptions = {}): Promise<AdvisoryList> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const key = `${cwd}\n${options.advisoryLookup === false ? 0 : 1}`;
  const now = options.now ?? Date.now;
  const at = now();
  let entry = memo.get(key);
  if (entry && at >= entry.expiresAt) entry = undefined;
  // The lockfiles are checked (a few file stats) at most once a second, not for every module.
  if (entry && at - entry.checkedAt >= LOCKFILE_RECHECK_MS) {
    if (lockfileStamp(cwd) === entry.lockfiles) entry.checkedAt = at;
    else entry = undefined;
  }
  if (entry) return entry.list;
  const fresh: Remembered = { lockfiles: lockfileStamp(cwd), checkedAt: at, expiresAt: Number.POSITIVE_INFINITY, list: Promise.resolve(BUNDLED_LIST) };
  fresh.list = lookupAdvisoryList({ ...options, cwd }).then(
    ({ list, line, freshForMs }) => {
      if (line !== null) {
        try {
          (options.log ?? console.log)(line);
        } catch {
          // Saying it is best effort.
        }
      }
      fresh.expiresAt = now() + Math.max(LOCKFILE_RECHECK_MS, freshForMs ?? REMEMBER_MS);
      return list;
    },
    () => {
      fresh.expiresAt = now() + REMEMBER_MS;
      return BUNDLED_LIST;
    },
  );
  memo.set(key, fresh);
  return fresh.list;
}

/** Forget the lists this process looked up, so the next build looks again. For tests and watch mode. */
export function forgetAdvisoryLists(): void {
  memo.clear();
  stamped.clear();
}

/** A hash of what a list changes in a build: its packages and their tiers, not where it came from. */
export function advisoryListDigest(list: AdvisoryList): string {
  let digest = digests.get(list);
  if (digest === undefined) {
    digest = createHash('sha256').update(JSON.stringify({ packages: [...list.packages].sort(), returnProbes: [...list.returnProbes].sort() })).digest('hex');
    digests.set(list, digest);
  }
  return digest;
}

// A list is not changed once made, so its hash is worked out once: a build asks for it per module.
const digests = new WeakMap<AdvisoryList, string>();

/**
 * Write the list's hash to `node_modules/.cache/patchstack/advisory-list.stamp` under `root`, where it
 * differs from what is there, and return the file: a module a bundler caches depends on it, so a changed
 * list rebuilds the module and an unchanged one leaves the file (and the bundler's cache) as it was. Null
 * where it cannot be written (no `node_modules`, a read-only folder): the build goes on without it.
 */
export function writeAdvisoryStamp(root: string, list: AdvisoryList): string | null {
  if (!existsSync(join(root, 'node_modules'))) return null;
  const file = join(root, ADVISORY_CACHE_DIR, ADVISORY_STAMP_FILE);
  const text = `${advisoryListDigest(list)}\n`;
  try {
    if (lstatSync(file).isFile() && readFileSync(file, 'utf8') === text) return file;
  } catch {
    // Not there yet.
  }
  try {
    writeWhole(file, text);
    return file;
  } catch {
    return null;
  }
}

// The list each root's stamp was last written with, and the file: the latest successful write only.
const stamped = new Map<string, { list: AdvisoryList; file: string }>();

/**
 * The stamp of `list` under `root` for a loader that looks the list up itself (Turbopack): written where
 * the root's stamp was last written with another list, or never, so a build generation (a fresh lookup
 * gives a new list) checks the file again and a list that comes back (A, then B, then A) rewrites it. A
 * failed write is not remembered, so the next module tries again.
 */
export function advisoryStampFor(root: string, list: AdvisoryList): string | null {
  const last = stamped.get(root);
  if (last !== undefined && last.list === list) return last.file;
  const file = writeAdvisoryStamp(root, list);
  if (file === null) stamped.delete(root);
  else stamped.set(root, { list, file });
  return file;
}
