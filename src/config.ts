import { readFile, chmod, lstat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PatchstackError, type Config, type Environment, type EnvironmentSource } from './types.js';
import { DEFAULT_ENDPOINT, DEFAULT_TIMEOUT_MS } from './client.js';
import { detectHostedBuilder, inferEnvironment } from './environment.js';
import { inHostedBuilder } from './go-live.js';
import { detectSiteUrl, normaliseSiteUrl } from './site-url.js';
import { detectSiteName, normaliseSiteName } from './site-name.js';
import { isCanonicalUuid, safeRemoteUrl } from './endpoint-policy.js';
import { ignoreUnsupportedSync } from './safe-file.js';

const CONFIG_FILENAME = '.patchstackrc.json';

/**
 * Where the CREDENTIAL lives, separately from the public config.
 *
 * The site UUID is public by design — it ships in the widget tag in served HTML — so its file is meant to
 * be committed, and setup says so. The API key is not: it authenticates ingest and block-log reporting for
 * the site. One file for both meant the instruction to commit the config was an instruction to commit a
 * secret, and this package's own ignore file protects nothing in somebody else's repository.
 *
 * Two files, one of which setup adds to the project's ignore list. A credential still read from the
 * committed file keeps working — several already exist — with a warning, because breaking those installs
 * would be a worse outcome than the warning.
 */
const SECRET_FILENAME = '.patchstackrc.local.json';


interface ConfigFile {
  siteUuid?: string;
  /** WP-format `{secret}-{oauth.id}` for connector /api/logs/log. Server-only. */
  apiKey?: string;
  /**
   * Credential for the authenticated Patchstack for JavaScript endpoints (ADR-0018). Same format as
   * `apiKey` and today the same value, but kept as its own field so the Patchstack for JavaScript
   * and block-log paths can diverge without disturbing each other. Server-only.
   */
  pulseAuth?: string;
  endpoint?: string;
  timeoutMs?: number;
  environment?: string;
  widget?: boolean;
  /**
   * Where this app is published. Committed with the UUID rather than kept secret — it is the address
   * the site already serves to everyone. Set it for platforms whose build environment does not say
   * which deployment is the production one.
   */
  url?: string;
  /**
   * What this app is called in the dashboard. Set it when the project's own files do not say — a
   * `package.json` still named after its template, an HTML shell whose title is filled in by script.
   */
  name?: string;
  /**
   * The link that connects this site to a Patchstack account, written when the site is created so it
   * survives a terminal nobody read. Dropped once the site is claimed, when the link has done its job.
   */
  claimUrl?: string;
  /**
   * True once `scan`, `status` or `claim` has seen the site attached to an account. Lets `guide`, which
   * sends nothing over the network, stop asking for a claim that already happened.
   */
  claimed?: boolean;
}

export interface ResolveConfigOptions {
  cwd: string;
  cliSiteUuid?: string;
  cliEndpoint?: string;
  /**
   * The claim token from the dashboard's install prompt (`--claim-token`). Outranks
   * PATCHSTACK_CLAIM_TOKEN, and neither is ever written to a file.
   */
  cliClaimToken?: string;
  /**
   * When true, resolveConfig throws CONFIG_MISSING if no site UUID is configured.
   * Defaults to false: callers that can run without a UUID (the first `scan` after
   * `npm install`) just get `siteUuid: null` back and learn the UUID from the
   * server response.
   */
  requireSiteUuid?: boolean;
  /**
   * Resolve the site's public address and name into `siteUrl` and `siteName`.
   *
   * Off by default, and left off by every command that does not push a manifest. Resolving them reads
   * the project's `index.html` and `package.json` and the host's production-URL variables, and the
   * manifest push is the only thing that reports the result — so `status`, `guide`, `login`,
   * `uninstall`, `mark-build` and the map upload have no reason to look, and do not. Both fields come
   * back `null` when it is off.
   */
  detectSiteIdentity?: boolean;
}

interface SiteIdentity {
  url: string | null;
  name: string | null;
}

/**
 * The address and name to report: what the configuration states, or what the project and its build
 * environment say when it states nothing.
 *
 * A configured value that cannot be used is an error rather than a reason to look elsewhere. The setting
 * exists so that the person naming their own site outranks any inference, and falling through to an
 * inferred address would report a different site than the one they wrote — quietly, and permanently,
 * since the address is adopted once and then belongs to the site.
 */
async function resolveSiteIdentity(
  cwd: string,
  fromEnv: ConfigFile,
  fromFile: ConfigFile,
): Promise<SiteIdentity> {
  const configuredUrl = stated(fromEnv.url) ?? stated(fromFile.url);
  const configuredName = stated(fromEnv.name) ?? stated(fromFile.name);

  let url: string | null;
  if (configuredUrl === null) {
    url = detectSiteUrl(process.env)?.url ?? null;
  } else {
    url = normaliseSiteUrl(configuredUrl);
    if (url === null) {
      throw new PatchstackError(
        `Site URL "${configuredUrl}" is not an address the public can reach this site at. ` +
          'Set "url" in .patchstackrc.json (or PATCHSTACK_SITE_URL) to the http(s) address visitors ' +
          'use — a hostname, not an IP address — or remove it to let the build environment answer.',
        'CONFIG_INVALID',
      );
    }
  }

  // `normaliseSiteName` only rejects a blank string, which `stated` has already ruled out, so a
  // configured name always wins outright and there is no invalid case to refuse here.
  const name =
    configuredName === null
      ? ((await detectSiteName(cwd))?.name ?? null)
      : normaliseSiteName(configuredName);

  return { url, name };
}

/** A setting someone actually wrote. Blank counts as unset, which is how a CI variable is cleared. */
function stated(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}

export async function resolveConfig(options: ResolveConfigOptions): Promise<Config> {
  const fromFile = await readConfigFile(options.cwd);
  const fromSecretFile = await readSecretFile(options.cwd);
  const fromEnv = readEnv();

  const siteUuid =
    options.cliSiteUuid ??
    fromEnv.siteUuid ??
    fromFile.siteUuid ??
    null;

  const endpointRaw =
    options.cliEndpoint ??
    fromEnv.endpoint ??
    fromFile.endpoint ??
    DEFAULT_ENDPOINT;
  const endpointTrusted =
    endpointRaw === DEFAULT_ENDPOINT || options.cliEndpoint !== undefined || fromEnv.endpoint !== undefined ||
    fromFile.endpoint === undefined;
  const endpoint = safeRemoteUrl(endpointRaw);
  if (endpoint === null) {
    throw new PatchstackError(
      'Patchstack endpoints must be valid HTTPS URLs, except for localhost development endpoints.',
      'CONFIG_INVALID',
    );
  }

  const timeoutMs = fromEnv.timeoutMs ?? fromFile.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const environmentRaw = fromEnv.environment ?? fromFile.environment;
  if (environmentRaw !== undefined && !isEnvironment(environmentRaw)) {
    throw new PatchstackError(
      `Environment must be "production", "sandbox" or "local"; got "${environmentRaw}".`,
      'CONFIG_INVALID',
    );
  }
  // Stated wins. Otherwise the process says where it is running: the build platform's own tier or
  // branch name decides between `production` and `sandbox`, a developer's machine reads `local`.
  //
  // The project itself gets the last word, after every platform has declined. A hosted builder sets
  // no variable we can read, and on those platforms a build only ever happens when the owner
  // publishes — so a Lovable app would otherwise report its live site as a working tree.
  //
  // One exception to "stated wins": a non-production label in the committed file does not outrank a
  // build its platform identifies as production. The file travels with the source to every
  // environment, so `"environment": "sandbox"` written there for a workspace would otherwise ship the
  // live site without its marker, showing visitors the owner's panel. A label meant for one process
  // belongs in that process's PATCHSTACK_ENVIRONMENT, which still wins outright.
  const hostedBuilder = detectHostedBuilder(options.cwd);
  const inferred =
    fromEnv.environment === undefined
      ? inferEnvironment(process.env, hostedBuilder)
      : null;
  const fileLabelOverruled =
    fromEnv.environment === undefined &&
    environmentRaw !== undefined &&
    environmentRaw !== 'production' &&
    inferred!.environment === 'production';
  const labelled = fileLabelOverruled ? undefined : environmentRaw;
  const environment: Environment = labelled ?? inferred!.environment;
  const environmentEvidence: string[] = labelled === undefined ? inferred!.evidence : [];
  // Stated is `override` whichever file or variable stated it: both are the owner's word, and the
  // report has no use for which one they reached for.
  const environmentSource: EnvironmentSource | null =
    labelled !== undefined ? 'override' : inferred!.source;
  const ignoredFileEnvironment: Environment | null = fileLabelOverruled ? environmentRaw : null;

  if (siteUuid !== null && siteUuid.length > 0 && !isCanonicalUuid(siteUuid)) {
    throw new PatchstackError(
      `Site UUID "${siteUuid}" does not look like a valid UUID.`,
      'CONFIG_INVALID',
    );
  }

  if (options.requireSiteUuid && (siteUuid === null || siteUuid.length === 0)) {
    throw new PatchstackError(
      'No site UUID configured. Run `patchstack-connect scan` to provision one, or set PATCHSTACK_SITE_UUID.',
      'CONFIG_MISSING',
    );
  }

  // The credential file first, then the committed config. Both are read: a credential written by an
  // earlier version lives in the committed file, and dropping support for it would break those installs
  // rather than move them.
  const apiKeyRaw = fromEnv.apiKey ?? fromSecretFile.apiKey ?? fromFile.apiKey ?? null;
  // Falls back to apiKey so sites provisioned before ADR-0018 authenticate
  // without re-provisioning: today both hold the same credential.
  const pulseAuthRaw = fromEnv.pulseAuth ?? fromSecretFile.pulseAuth ?? fromFile.pulseAuth ?? apiKeyRaw;

  const identity =
    options.detectSiteIdentity === true
      ? await resolveSiteIdentity(options.cwd, fromEnv, fromFile)
      : { url: null, name: null };

  // The token names an account, not this project, so the files that describe the project are never a
  // source for it — only the command line and the environment of the process that runs it.
  const claimToken = stated(options.cliClaimToken) ?? stated(process.env.PATCHSTACK_CLAIM_TOKEN);

  return {
    siteUuid: siteUuid === null || siteUuid.length === 0 ? null : siteUuid,
    apiKey: apiKeyRaw === null || apiKeyRaw.length === 0 ? null : apiKeyRaw,
    pulseAuth: pulseAuthRaw === null || pulseAuthRaw.length === 0 ? null : pulseAuthRaw,
    siteUrl: identity.url,
    siteName: identity.name,
    endpoint,
    endpointTrusted,
    timeoutMs,
    environment,
    environmentEvidence,
    environmentSource,
    ignoredFileEnvironment,
    widget: fromFile.widget !== false,
    claimed: fromFile.claimed === true,
    claimToken,
    hostedBuilder,
    inHostedBuilder: inHostedBuilder(options.cwd),
  };
}

export async function writeConfigFile(cwd: string, config: ConfigFile): Promise<string> {
  const target = path.join(cwd, CONFIG_FILENAME);
  const content = JSON.stringify(config, null, 2) + '\n';
  await writeAtomicFile(target, content, 0o644);
  return target;
}

/** The credential file's name, for callers that tell a person where their credential went. */
export const SECRET_CONFIG_FILENAME = SECRET_FILENAME;

/**
 * What happened to the credential file, so a caller can say only what is true.
 *
 * `ignored` is the OUTCOME of the ignore entry, verified by reading the file back — not the fact that a
 * write was attempted. Telling somebody their credential is ignored when it is not is worse than telling
 * them nothing: they stop looking, and a credential committed once is in the history whether or not the
 * file is removed afterwards.
 */
export interface SecretFileResult {
  /** Absolute path of the credential file. */
  path: string;
  /** True only when `.gitignore` was read back and really covers it. */
  ignored: boolean;
  /** Why not, when it is not — for the caller to print instead of a false assurance. */
  reason?: string;
  /** The same outcome for `.vercelignore`, which is what a Vercel CLI upload reads instead. */
  vercelIgnore: { ignored: boolean; reason?: string };
}

/**
 * Write the credential file, and make sure the project ignores it.
 *
 * The ignore entry is added here rather than left to the user, because the failure it prevents is silent
 * and permanent. The file is created owner-only: it holds a credential, and the default mode on a shared
 * machine is readable by everybody.
 *
 * `.vercelignore` gets the entry in every project, not only one known to deploy to Vercel. A project
 * needs no `vercel.json`, and `.vercel/` is created by the first `vercel` run, which is the upload this
 * entry has to be in place for.
 */
export async function writeSecretFile(cwd: string, secrets: SecretFile): Promise<SecretFileResult> {
  const target = path.join(cwd, SECRET_FILENAME);
  await writeAtomicFile(target, JSON.stringify(secrets, null, 2) + '\n', 0o600);
  // Explicit chmod as well as the create mode: an existing file keeps its old permissions, and a rotation
  // writes over one that may predate this.
  try {
    await chmod(target, 0o600);
  } catch {
    // Windows and some mounted filesystems have no POSIX mode. Not a reason to fail the write.
  }

  const ignore = await ensureIgnored(cwd, SECRET_FILENAME);
  const vercelIgnore = await ensureVercelIgnored(cwd);

  return { path: target, ...ignore, vercelIgnore };
}

async function writeAtomicFile(target: string, content: string, mode: number): Promise<void> {
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, 'wx', mode);
    await handle.writeFile(content, 'utf8');
    try {
      await handle.sync();
    } catch (error) {
      ignoreUnsupportedSync(error);
    }
    await handle.close();
    handle = undefined;
    try {
      await rename(temporary, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || (code !== 'EEXIST' && code !== 'EPERM')) throw error;
      // Windows cannot atomically replace an existing path. Unlink removes a link itself rather than
      // following it, then the owner-only temporary becomes the destination.
      try {
        await unlink(target);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
      }
      await rename(temporary, target);
    }
  } catch (error) {
    try {
      await handle?.close();
    } catch {
      /* best-effort cleanup */
    }
    try {
      await unlink(temporary);
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

/**
 * Add a line to the project's `.gitignore` (or another ignore file in the same syntax) if it is not
 * already covered, and report whether it now is.
 *
 * Deliberately conservative about the file: it appends one entry and never rewrites or reorders what is
 * there. A missing file is created, because a project without one is exactly the project that would
 * commit (or upload) this.
 *
 * Not conservative about the ANSWER. Every failure — unreadable file, unwritable file, an entry that is
 * there but negated further down — comes back as `ignored: false` with a reason, because the caller's next
 * line is either an assurance or a warning and it has to be the right one.
 */
export async function ensureIgnored(
  cwd: string,
  entry: string,
  label = 'Patchstack credential — never commit this',
  file = '.gitignore',
): Promise<{ ignored: boolean; reason?: string }> {
  const target = path.join(cwd, file);
  let existing = '';
  try {
    existing = await readFile(target, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      return { ignored: false, reason: `${file} could not be read (${code ?? 'unknown error'})` };
    }
  }

  if (ignoresEntry(existing, entry)) return { ignored: true };

  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
  const block = `${separator}\n# ${label}\n${entry}\n`;
  try {
    await writeAtomicFile(target, existing + block, 0o644);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    return { ignored: false, reason: `${file} could not be written (${code ?? 'unknown error'})` };
  }

  // Read back rather than assume. The write can succeed and still not produce coverage — a symlink into a
  // read-only location, a filesystem that silently truncates — and this is the only claim being made.
  try {
    const written = await readFile(target, 'utf8');
    if (ignoresEntry(written, entry)) return { ignored: true };

    return { ignored: false, reason: `${file} does not cover the file after writing it` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    return { ignored: false, reason: `${file} could not be read back (${code ?? 'unknown error'})` };
  }
}

/**
 * Keep the credential file out of a `vercel` CLI deploy.
 *
 * The Vercel CLI uploads the project folder and reads `.vercelignore`, not `.gitignore`, and its built-in
 * ignore list does not cover this file — so without the entry, `vercel --prod` ships the API key with the
 * deployment's source.
 */
export async function ensureVercelIgnored(cwd: string): Promise<{ ignored: boolean; reason?: string }> {
  return ensureIgnored(cwd, SECRET_FILENAME, 'Patchstack credential — never upload this', '.vercelignore');
}

/**
 * Whether the project currently ignores the credential file.
 *
 * A fresh verified read, for callers that are about to tell somebody their credential is safe but did not
 * write it themselves — the login flow rotates the credential several layers below the line that prints.
 */
export async function secretFileIgnored(cwd: string): Promise<{ ignored: boolean; reason?: string }> {
  return ignoreFileCovers(cwd, '.gitignore');
}

/** The same fresh read for `.vercelignore`, which is what a Vercel CLI upload reads instead. */
export async function secretFileVercelIgnored(cwd: string): Promise<{ ignored: boolean; reason?: string }> {
  return ignoreFileCovers(cwd, '.vercelignore');
}

async function ignoreFileCovers(cwd: string, file: string): Promise<{ ignored: boolean; reason?: string }> {
  try {
    const contents = await readFile(path.join(cwd, file), 'utf8');
    if (ignoresEntry(contents, SECRET_FILENAME)) return { ignored: true };

    return { ignored: false, reason: `${file} does not cover ${SECRET_FILENAME}` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    return {
      ignored: false,
      reason: code === 'ENOENT' ? `this project has no ${file}` : `${file} could not be read (${code ?? 'unknown error'})`,
    };
  }
}

/**
 * Does this `.gitignore` text actually ignore `entry`?
 *
 * Last match wins, as git resolves it: a `!entry` line below a matching pattern un-ignores the file, so a
 * scan that stops at the first positive line reports coverage a `git status` would contradict. Only exact
 * entries are recognised — a glob that happens to cover the file is not claimed, because claiming it wrong
 * is the failure this function exists to prevent.
 */
function ignoresEntry(contents: string, entry: string): boolean {
  let ignored = false;
  for (const raw of contents.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const pattern = negated ? line.slice(1).trim() : line;
    if (pattern === entry || pattern === `/${entry}`) ignored = !negated;
  }

  return ignored;
}

/**
 * Merge a new siteUuid into the existing `.patchstackrc.json` (or create it).
 * Preserves any `endpoint` / `timeoutMs` / `apiKey` the user already wrote.
 */
export async function persistSiteUuid(cwd: string, siteUuid: string, claimUrl?: string | null): Promise<string> {
  const existing = await readConfigFile(cwd);
  return writeConfigFile(cwd, {
    ...existing,
    siteUuid,
    ...(typeof claimUrl === 'string' && claimUrl !== '' ? { claimUrl } : {}),
  });
}

/**
 * Record whether the site has an owner, as last seen from Patchstack.
 *
 * A claimed site loses its `claimUrl`; an unclaimed one gets it back when the caller supplies it. The
 * file is left untouched when it already says the same thing, so a re-run does not rewrite a committed
 * file for nothing. Returns whether it wrote.
 */
export async function persistClaimState(
  cwd: string,
  claimed: boolean,
  claimUrl?: string | null,
): Promise<boolean> {
  const existing = await readConfigFile(cwd);
  if (typeof existing.siteUuid !== 'string' || existing.siteUuid === '') return false;

  const next: ConfigFile = { ...existing };
  if (claimed) {
    next.claimed = true;
    delete next.claimUrl;
  } else {
    delete next.claimed;
    if (typeof claimUrl === 'string' && claimUrl !== '') next.claimUrl = claimUrl;
  }

  if (JSON.stringify(next) === JSON.stringify(existing)) return false;
  await writeConfigFile(cwd, next);
  return true;
}

/**
 * Record whether this project wants the Patchstack widget. Written to the committed config so the build
 * hooks, which add the widget on every scan unless told otherwise, follow the same choice everywhere.
 */
export async function hasWidgetChoice(cwd: string): Promise<boolean> {
  return typeof (await readConfigFile(cwd)).widget === 'boolean';
}

export async function persistWidgetChoice(cwd: string, widget: boolean): Promise<string> {
  const existing = await readConfigFile(cwd);
  return writeConfigFile(cwd, { ...existing, widget });
}

/**
 * Persist a request timeout that a report has been seen to need.
 *
 * Written to the committed config, deliberately: the build that runs in CI reads the same file, and a
 * timeout proven on a developer's machine is the one thing that keeps a slow first report from failing
 * open there — where a hooked scan continues the build and the site quietly stops reporting.
 */
export async function persistTimeout(cwd: string, timeoutMs: number): Promise<string> {
  const existing = await readConfigFile(cwd);
  return writeConfigFile(cwd, { ...existing, timeoutMs });
}

/**
 * Persist the WP-format api_key issued at provision. Authenticates both the Patchstack for JavaScript endpoints and connector
 * log reporting. Never embed it in the public Patchstack Connector.
 *
 * Written to the credential file, which setup adds to the project's ignore list — the public config is
 * meant to be committed, so a credential in it is a credential in the repository.
 *
 * Any copy in the committed config is REMOVED at the same time. Leaving it would mean the value that just
 * got moved is still in the file everyone commits, which is the state this split exists to end. `pulseAuth`
 * goes with it: that field resolves ahead of `apiKey`, so a stale copy would keep authenticating with a
 * credential the server has replaced.
 */
export async function persistApiKey(cwd: string, apiKey: string): Promise<SecretFileResult> {
  const { apiKey: movedKey, pulseAuth: movedPulse, ...publicConfig } = await readConfigFile(cwd);
  const existingSecrets = await readSecretFile(cwd);

  const target = await writeSecretFile(cwd, { ...existingSecrets, apiKey, pulseAuth: undefined });

  // Only rewritten when it actually held a credential, so a normal provision does not touch it.
  if (movedKey !== undefined || movedPulse !== undefined) {
    await writeConfigFile(cwd, publicConfig);
  }

  return target;
}

/**
 * Persist a separate credential for Patchstack for JavaScript.
 *
 * Only needed when Patchstack for JavaScript ingest and block-log reporting must use *different*
 * credentials; they share one today, so `persistApiKey` covers both. Retained
 * for callers that separate them.
 */
export async function persistPulseAuth(cwd: string, pulseAuth: string): Promise<SecretFileResult> {
  const existing = await readSecretFile(cwd);

  return writeSecretFile(cwd, { ...existing, pulseAuth });
}

/**
 * Whether the committed config still holds a credential, so a caller can say so.
 *
 * Reported rather than fixed silently: the file is in the project's history if it was ever committed, and
 * rotating the credential is the only thing that actually resolves that. Moving it and saying nothing would
 * leave someone believing they were fine.
 */
export async function credentialInCommittedConfig(cwd: string): Promise<boolean> {
  const config = await readConfigFile(cwd);

  return config.apiKey !== undefined || config.pulseAuth !== undefined;
}

/** The credential file. Same shape as the config's credential fields, and nothing else. */
interface SecretFile {
  apiKey?: string;
  pulseAuth?: string;
}

async function readSecretFile(cwd: string): Promise<SecretFile> {
  const file = await readJsonFile(cwd, SECRET_FILENAME);

  return { apiKey: file.apiKey, pulseAuth: file.pulseAuth };
}

async function readConfigFile(cwd: string): Promise<ConfigFile> {
  return readJsonFile(cwd, CONFIG_FILENAME);
}

async function readJsonFile(cwd: string, filename: string): Promise<ConfigFile> {
  const target = path.join(cwd, filename);
  let raw: string;
  try {
    if ((await lstat(target)).isSymbolicLink()) {
      throw new PatchstackError(
        `Could not read ${target}: configuration files must not be symbolic links.`,
        'CONFIG_INVALID',
      );
    }
    raw = await readFile(target, 'utf8');
  } catch (err) {
    if (err instanceof PatchstackError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw new PatchstackError(
      `Could not read ${target}: ${(err as Error).message}`,
      'CONFIG_INVALID',
      err,
    );
  }

  try {
    return JSON.parse(raw) as ConfigFile;
  } catch (err) {
    throw new PatchstackError(
      `Config file ${target} contains invalid JSON.`,
      'CONFIG_INVALID',
      err,
    );
  }
}

function readEnv(): ConfigFile {
  const timeoutRaw = process.env.PATCHSTACK_TIMEOUT_MS;
  let timeoutMs: number | undefined;
  if (timeoutRaw !== undefined && timeoutRaw.length > 0) {
    const parsed = Number(timeoutRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new PatchstackError(
        `PATCHSTACK_TIMEOUT_MS must be a positive number; got "${timeoutRaw}".`,
        'CONFIG_INVALID',
      );
    }
    timeoutMs = parsed;
  }
  const environmentRaw = process.env.PATCHSTACK_ENVIRONMENT;
  return {
    siteUuid: process.env.PATCHSTACK_SITE_UUID ?? undefined,
    url: process.env.PATCHSTACK_SITE_URL ?? undefined,
    name: process.env.PATCHSTACK_SITE_NAME ?? undefined,
    apiKey: process.env.PATCHSTACK_API_KEY ?? undefined,
    pulseAuth: process.env.PATCHSTACK_PULSE_AUTH ?? undefined,
    endpoint: process.env.PATCHSTACK_ENDPOINT ?? undefined,
    timeoutMs,
    environment:
      environmentRaw !== undefined && environmentRaw.length > 0 ? environmentRaw : undefined,
  };
}

function isEnvironment(value: string): value is Environment {
  return value === 'production' || value === 'sandbox' || value === 'local';
}
