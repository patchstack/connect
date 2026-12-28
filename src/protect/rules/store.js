// Rule cache as a TIERED store of a `{ bundle, etag, variant, fetchedAt, buildId, matchedBuildId, source,
// probeState }` envelope:
//   1. memory     — always present; last-known-good within the process. Survives refreshes and is
//                   the fallback when the disk isn't writable (read-only FS, sandbox).
//   2. durable    — filesystem (default, via `cacheDir`) OR a pluggable adapter (`ruleCache`, e.g.
//                   a KV store for filesystem-less runtimes). Survives process restarts.
// read: memory → durable → null.  write: memory + best-effort durable.  Everything is fail-open —
// a read/write error yields "no cache" rather than throwing.
//
// Node's fs/path are loaded LAZILY (dynamic import), never as a static top-level import: this module
// is part of the WinterCG/edge-safe graph (Next edge middleware, Workers, Deno, Supabase Functions),
// where a static `node:fs` import fails to resolve at build/load time and would take the whole guard
// down. On those runtimes the disk tier simply reports "no cache" and the memory tier (or a pluggable
// `ruleCache` adapter) carries last-known-good.

import { canonicalBuildId } from '../../build-id.js';

let fsMod; // memoized Node filesystem operations, or null when unavailable
async function loadFs() {
  if (fsMod !== undefined) return fsMod;
  try {
    const [fs, path] = await Promise.all([import('node:fs'), import('node:path')]);
    // An edge build's stand-in for these has no exports.
    if (typeof fs.readFileSync !== 'function' || typeof path.join !== 'function') throw new Error('no filesystem');
    fsMod = fsOperations(fs, path);
  } catch {
    fsMod = null; // no filesystem here (edge runtime) — memory/adapter tiers still work
  }
  return fsMod;
}

/** The filesystem operations, now: Node's own (see `nodeBuiltin`), or null where there are none. */
function fsNow() {
  if (fsMod) return fsMod;
  const fs = nodeBuiltin('node:fs');
  const path = nodeBuiltin('node:path');
  return fs && path ? fsOperations(fs, path) : null;
}

function fsOperations(fs, path) {
  return {
    chmodSync: fs.chmodSync,
    closeSync: fs.closeSync,
    constants: fs.constants,
    fstatSync: fs.fstatSync,
    fsyncSync: fs.fsyncSync,
    lstatSync: fs.lstatSync,
    openSync: fs.openSync,
    readFileSync: fs.readFileSync,
    mkdirSync: fs.mkdirSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
    writeFileSync: fs.writeFileSync,
    join: path.join,
  };
}

/**
 * The rules source a guard is configured for, as a string an envelope can be compared against.
 *
 * A cache is only ever one source's last-known-good. The same `cacheDir` can be shared by a site and a
 * re-provisioned site, by the site-UUID and token paths, or by two endpoints, and an envelope read for
 * the wrong one would be enforced, attributed and revalidated as if it were this guard's own policy. So
 * every envelope carries the source it was fetched for, and an envelope for any other source — or for
 * none, as every cache written before this existed — reads as no cache.
 *
 * The token is never stored: its SHA-256 identifies it. Null when there is no live source, or when this
 * runtime cannot compute a digest, and a null identity reads nothing.
 */
export async function sourceIdentity(options = {}) {
  return identityOf(options, tokenToDigest(options) ? await sha256Hex(options.token) : null);
}

/**
 * `sourceIdentity`, computed without waiting, for a guard reading its cache as its module loads. The token's
 * digest needs Node's own crypto here; where there is none it is null, and a null identity reads nothing.
 */
export function sourceIdentitySync(options = {}) {
  return identityOf(options, tokenToDigest(options) ? sha256HexSync(options.token) : null);
}

function hasSiteUuid(options) {
  return typeof options.siteUuid === 'string' && options.siteUuid.trim() !== '';
}

/** Whether the identity is the token's: no site UUID, and a token. */
function tokenToDigest(options) {
  return !hasSiteUuid(options) && typeof options.token === 'string' && options.token !== '';
}

/** The identity text, given the token's SHA-256 (hex) where the source is the token. */
function identityOf(options, tokenDigest) {
  if (hasSiteUuid(options)) {
    const endpoint = typeof options.pulseRulesUrl === 'string' ? options.pulseRulesUrl : '';

    return `site:${options.siteUuid.trim().toLowerCase()}@${endpoint}`;
  }
  if (tokenToDigest(options)) {
    if (tokenDigest === null) return null;
    const endpoint = typeof options.baseUrl === 'string' ? options.baseUrl : '';

    return `token:${tokenDigest}@${endpoint}`;
  }

  return null;
}

async function sha256Hex(text) {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof TextEncoder === 'undefined') return null;
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));

    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function sha256HexSync(text) {
  try {
    const crypto = nodeBuiltin('node:crypto');
    return crypto ? crypto.createHash('sha256').update(text, 'utf8').digest('hex') : null;
  } catch {
    return null;
  }
}

/** A Node built-in module without an import (`process.getBuiltinModule`), or null where there is none. */
export function nodeBuiltin(name) {
  try {
    // `process` taken whole first: edge bundlers warn on `process.getBuiltinModule`.
    const node = typeof process === 'undefined' ? null : process;
    return typeof node?.getBuiltinModule === 'function' ? node.getBuiltinModule(name) ?? null : null;
  } catch {
    return null;
  }
}

// A revalidation that changed nothing still moves `fetchedAt`, and that is kept in memory at once. The durable
// copy is rewritten for it at most this often, so an unchanged ruleset checked every 30 seconds does not cost
// a file write and an fsync each time, while a restart still finds an age no more than this far behind.
export const REVALIDATION_PERSIST_MS = 3_600_000;

export function makeStore(options = {}) {
  let mem = null;
  const durable = durableTier(options);
  let identity;
  const identityOf = () => (identity ??= sourceIdentity(options));
  // When the durable copy was last written, by `fetchedAt`. Null until this store wrote or read one.
  let persistedFetchedAt = null;
  // The ETag of the last update this guard refused, and the request it answered. In memory only: it saves
  // re-downloading the same refused bundle on every check, and a restart asking once more costs one download.
  let refused = null;

  const read = async () => {
    if (mem) return mem;
    const source = await identityOf();
    if (source === null) return null;
    const env = await durable.read();
    if (!env || env.source !== source) return null;
    mem = env;
    persistedFetchedAt = env.fetchedAt;

    return env;
  };

  return {
    read,
    /**
     * @param {object} env
     * @param {{ revalidated?: boolean }} [how] `revalidated`: the source answered that `env` is unchanged
     *   apart from `fetchedAt`, so the durable copy may wait (see REVALIDATION_PERSIST_MS).
     */
    async write(env, { revalidated = false } = {}) {
      if (!env) return;
      const stamped = { ...env, source: await identityOf() };
      // A write replaces the probe state kept beside the rules (see `keepProbeState`): the durable copy
      // must lose it at once, or a restart would bring back a switch or probe rules the source has since
      // replaced.
      const dropsProbeState = (mem?.probeState ?? null) !== null && (stamped.probeState ?? null) === null;
      mem = stamped;
      if (
        !dropsProbeState
        && revalidated
        && persistedFetchedAt !== null
        && typeof stamped.fetchedAt === 'number'
        && stamped.fetchedAt - persistedFetchedAt < REVALIDATION_PERSIST_MS
      ) {
        return;
      }
      persistedFetchedAt = typeof stamped.fetchedAt === 'number' ? stamped.fetchedAt : null;
      await durable.write(stamped);
    },
    /**
     * Keeps the probe state of an update refused for its request rules (`{ probes_off: true }`, or its
     * probe rules, their refusals and site values) beside the last usable rules, apart from their ETag,
     * variant and verdict: those still describe the rules kept, and are what the next request revalidates.
     * Durable, so a restart while the source cannot be reached runs the newest switch and probe rules the
     * guard accepted, not the ones the kept rules carry. Null clears it. Written only when it changes.
     */
    async keepProbeState(delivered) {
      const current = await read();
      const next = delivered && typeof delivered === 'object' ? { delivered, at: Date.now() } : null;
      if (JSON.stringify(current?.probeState?.delivered ?? null) === JSON.stringify(next?.delivered ?? null)) return;
      const base = current ?? { bundle: null, etag: null, variant: null, fetchedAt: null, buildId: null, matchedBuildId: null };
      const stamped = { ...base, probeState: next, source: await identityOf() };
      mem = stamped;
      await durable.write(stamped);
    },
    /** The update last refused: `{ etag, variant, buildId }`, or null. */
    refused() {
      return refused;
    },
    noteRefused(marker) {
      refused = marker && typeof marker.etag === 'string' && marker.etag !== '' ? { ...marker } : null;
    },
  };
}

// The durable tier: a caller-supplied adapter wins; otherwise a disk cache under `cacheDir`; if
// neither is configured, a no-op (memory-only — fine for a long-lived process).
function durableTier(options) {
  const adapter = options.ruleCache;
  if (adapter && typeof adapter.read === 'function' && typeof adapter.write === 'function') {
    return {
      read: async () => {
        try {
          return toEnvelope(await adapter.read());
        } catch {
          return null;
        }
      },
      write: async (env) => {
        try {
          await adapter.write(env);
        } catch {
          /* best-effort */
        }
      },
    };
  }
  const dir = options.cacheDir;
  return {
    read: async () => cacheRead(dir),
    write: async (env) => cacheWrite(dir, env),
  };
}

async function cacheWrite(dir, env) {
  if (!dir) return;
  const fs = await loadFs();
  if (!fs) return; // filesystem-less runtime — memory tier only
  const target = fs.join(dir, 'patchstack-rules.json');
  const temporary = fs.join(dir, `.patchstack-rules-${randomSuffix()}.tmp`);
  let descriptor = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const directory = fs.lstatSync(dir);
    if (directory.isSymbolicLink() || !directory.isDirectory()) return;

    let mode;
    try {
      const current = fs.lstatSync(target);
      if (current.isSymbolicLink() || !current.isFile()) return;
      mode = current.mode & 0o7777;
    } catch (error) {
      if (error?.code !== 'ENOENT') return;
    }

    descriptor = fs.openSync(temporary, 'wx', mode ?? 0o600);
    fs.writeFileSync(descriptor, JSON.stringify(env), 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    if (mode !== undefined) fs.chmodSync(temporary, mode);
    try {
      fs.renameSync(temporary, target);
    } catch (error) {
      if (typeof process === 'undefined' || process.platform !== 'win32'
        || (error?.code !== 'EEXIST' && error?.code !== 'EPERM')) throw error;
      try {
        fs.unlinkSync(target);
      } catch (unlinkError) {
        if (unlinkError?.code !== 'ENOENT') throw unlinkError;
      }
      fs.renameSync(temporary, target);
    }
  } catch {
    /* cache is best-effort — the memory tier still holds last-known-good */
  } finally {
    if (descriptor !== null) {
      try { fs.closeSync(descriptor); } catch { /* best-effort */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* already renamed or never created */ }
  }
}

async function cacheRead(dir) {
  if (!dir) return null;
  const fs = await loadFs();
  return fs ? envelopeFile(fs, dir) : null;
}

/**
 * The envelope a guard's store reads for this source, read now rather than awaited: for a guard reading
 * its cache as its module loads, before a protection exists (see `startGuardProbeRules`). The same file,
 * checks and identity as `makeStore().read()`: an envelope for another source, or for none, reads as no
 * cache. The disk tier only (a `ruleCache` adapter answers asynchronously), and Node only. Never throws.
 */
export function readEnvelopeNow(options = {}) {
  try {
    if (!options.cacheDir) return null;
    const source = sourceIdentitySync(options);
    if (source === null) return null;
    const fs = fsNow();
    const env = fs ? envelopeFile(fs, options.cacheDir) : null;
    return env && env.source === source ? env : null;
  } catch {
    return null;
  }
}

/** The envelope in `dir`, read and checked as the disk tier reads it, or null. */
function envelopeFile(fs, dir) {
  const target = fs.join(dir, 'patchstack-rules.json');
  let descriptor = null;
  try {
    const entry = fs.lstatSync(target);
    if (entry.isSymbolicLink() || !entry.isFile() || entry.size > 16 * 1024 * 1024) return null;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    descriptor = fs.openSync(target, flags);
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.size > 16 * 1024 * 1024) return null;
    return toEnvelope(JSON.parse(fs.readFileSync(descriptor, 'utf8')));
  } catch {
    return null;
  } finally {
    if (descriptor !== null) {
      try { fs.closeSync(descriptor); } catch { /* best-effort */ }
    }
  }
}

function randomSuffix() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  } catch {
    // The exclusive create below is the collision backstop.
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// Accept the current { bundle, etag, variant, fetchedAt, buildId, matchedBuildId } envelope, the older { bundle, etag }
// one, and a legacy bare bundle (pre-envelope cache files).
//
// Two identity fields, and the difference between them is the whole point.
//
// `buildId` is which map identity was PRESENTED when this bundle was fetched. It scopes the conditional
// request: revalidating against another map's ETag would return 304 and hand that map's
// bundle back as current.
//
// `matchedBuildId` is the map the PLATFORM confirmed these coordinates belong to. Only that
// licenses a build-scoped rule to enforce. It is null unless a server said so explicitly, so an older
// platform, an unrecognised verdict and a cache written before any of this existed all read the same:
// no confirmation, and scoped rules detect only.
export function toEnvelope(value) {
  if (!value || typeof value !== 'object') return null;
  const probeState = probeStateOf(value.probeState);
  if (value.bundle && typeof value.bundle === 'object') {
    const buildId = canonicalBuildId(value.buildId);
    const matched = canonicalBuildId(value.matchedBuildId);

    return {
      bundle: value.bundle,
      etag: value.etag ?? null,
      // Which rules the etag was served for (see `ruleVariant`). Null for an envelope written before this
      // was recorded, which then matches no request: it is fetched in full once rather than revalidated.
      variant: typeof value.variant === 'string' ? value.variant : null,
      // When the rules service last delivered or confirmed this bundle, in epoch milliseconds. Null when
      // unknown, as for every envelope written before this was recorded.
      fetchedAt: epochMs(value.fetchedAt),
      buildId,
      // A confirmation belongs to the presentation stored beside it. A crossed or partially written
      // envelope confirms nothing, even when one of its fields happens to name the current map.
      matchedBuildId: buildId !== null && matched === buildId ? matched : null,
      source: typeof value.source === 'string' ? value.source : null,
      ...(probeState ? { probeState } : {}),
    };
  }
  // The probe state of a refused update kept where no usable rules had been fetched yet: the switch and
  // probe rules hold over the bundled or empty fallback too.
  if (value.bundle === null && probeState) {
    return {
      bundle: null, etag: null, variant: null, fetchedAt: null, buildId: null, matchedBuildId: null,
      source: typeof value.source === 'string' ? value.source : null,
      probeState,
    };
  }
  if (Array.isArray(value.firewall) || Array.isArray(value.whitelists)) {
    // legacy cache file: no source identity, so it matches no configured source
    return { bundle: value, etag: null, variant: null, fetchedAt: null, buildId: null, matchedBuildId: null, source: null };
  }
  return null;
}

// `{ delivered, at }`, as `keepProbeState` writes it: the switch, or a list of probe rules. Anything else is
// no probe state. The probe rules in it are validated again where they are read, as every cached rule is.
function probeStateOf(value) {
  if (!value || typeof value !== 'object') return null;
  const delivered = value.delivered;
  if (!delivered || typeof delivered !== 'object' || Array.isArray(delivered)) return null;
  if (delivered.probes_off !== true && !Array.isArray(delivered.probes)) return null;
  return { delivered, at: epochMs(value.at) };
}

function epochMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}
