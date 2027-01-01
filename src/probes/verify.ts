// `probes verify [dir]`: reads a built artefact and says whether the dormant probes and the guard's
// fallback rules made it in. `dir` is whatever ships: a project after its build (`.next`, `.vercel/output`,
// `.netlify/functions`, `dist` and `node_modules` under it), one of those folders on its own, or the
// application folder of a container image. It reads files and changes none.
//
// Probes: every JavaScript file carrying the probe registration (`isInstrumented`) names its package in the
// registration's ID prefix (`name@version:path:`), so the instrumented packages are read from the files
// themselves, bundled or not. The self-test's canary is one of them wherever the probes reached the output.
//
// Fallback rules: a guard reads them from a file beside it (`./rules.json`, `./patchstack.rules.json`), or a
// bundler inlined them. A guard whose rules file is not beside it, or whose bundle made `import.meta.url`
// empty, starts with no local rules.
import * as fs from 'node:fs';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { isBuiltin } from 'node:module';
import * as path from 'node:path';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isInstrumented } from './transform.js';
import { ALWAYS_EXCLUDED, FRAMEWORK_PACKAGES, includedPackageNames, PROBE_CANARY } from './include.js';
import { ownInstrumentStep } from './workspace.js';
import { BUNDLER_RUNTIME, dependencyImports, entryFiles, LONG_LINE, narrowedBuild, narrowStep, notedPackages } from '../protect/probes/entry-files.js';
import { DISK_STARTER, STARTER_FILE } from '../protect/probes/stub.js';
import { needsKey, startedApps } from './starter.js';
import { resolveEntry } from '../protect/install/runtime/entry.js';
import { CF_CONFIG, wranglerConfig } from '../protect/install/wrangler-build.js';

export interface ProbeVerifyReport {
  dir: string;
  /**
   * The file the start script runs (`node <file>`), where it is a bundle of dependencies outside
   * node_modules: the server runs that, so probes in node_modules do not reach the packages inside it.
   * `unseen`: the entry's files carry no probes and import none of the app's dependencies, so nothing tells.
   */
  entryBundle?: { file: string; packages: string[]; instrumented: boolean; unreadable?: true; unseen?: true; chunk?: true };
  /** `dir` is not a folder that exists. */
  missing?: true;
  /** Files read (JavaScript only). */
  files: number;
  /** Instrumented packages, Connect's canary left out, with the number of instrumented files of each. */
  packages: Map<string, number>;
  /** `instrumented`, `not_instrumented` (the canary is in the output without probes), or `absent`. */
  canary: 'instrumented' | 'not_instrumented' | 'absent';
  /** Packages the app's `probes instrument --include` names that it depends on, with no probes in the output. */
  includedMissing: string[];
  /** One entry per guard found: where, and whether its fallback rules load. */
  rules: Array<{ file: string; ok: boolean; how: string }>;
  /** The walk stopped at its limit; the counts cover what was read. */
  truncated: boolean;
  /**
   * The start script loads the load-time hooks (`--import @patchstack/connect/probes/register`, as under
   * Yarn Plug'n'Play), or an unbundled guard here imports the protect build, which installs them as it loads
   * (`probes-guard.cjs` ships beside it), and the project turns them on (a `probes instrument` step, or
   * `probes.enabled` in .patchstackrc.json) and not off: the dependencies get
   * their probes as the server loads them, so files without probes on disk are expected.
   */
  loadTimeHooks: boolean;
  /** Zip archives found (zipped functions), and whether their entries could be read. */
  zips: Array<{ file: string; read: boolean }>;
  /** Generated guards (`patchstack/guard.*` importing the protect build) that no file or package script here imports. */
  unimportedGuards: string[];
  /** The starter is here (`starter.ts`): the probe rules start with the server where no guard runs. */
  startsItself: boolean;
  /** The packages the starters found are set up for; null where one does not say. */
  startsFor: string[] | null;
  /** Those of them with a site but neither probe rules nor the credential for them: only a key where the server runs brings any. */
  startsKeyless: string[];
  /**
   * No dependency code here: no probes, no node_modules, no bundler notes (a `tsc` output, a server build
   * that leaves its dependencies external). The app runs them from a node_modules this folder does not hold.
   */
  dependenciesElsewhere: boolean;
  /**
   * The start command runs Bun or Deno, or the app is a Cloudflare Worker (a wrangler config), where
   * Node's load-time hooks do not run: probes must be on disk, or added by a build plugin.
   */
  runtime: 'bun' | 'deno' | 'workers' | null;
  /**
   * The Angular project in `dir` whose `ng build` makes a server (the `ssr` build option): it bundles the
   * server's dependencies into its own output, which `probes instrument` does not reach and no Connect
   * build plugin can be added to, so probe rules do not apply to that server.
   */
  angularServer?: string;
  /**
   * Where `dir` is a Next.js app's node_modules: the app's `.next` server build carries no probes, the
   * canary's included. The server runs that build, and the packages bundled into it, not node_modules.
   */
  nextBuildWithoutProbes?: true;
}

const JS_FILE = /\.(?:[cm]?js)$/;
/** Outside node_modules, TypeScript sources are read too: a guard run under a loader (`tsx`) is one. */
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const IN_NODE_MODULES = /(?:^|[\\/])node_modules[\\/]/;
/** Said where no guard runs, but the probes start their own rules. */
const STARTS_ITSELF = 'the probes start themselves with a Node HTTP server (in hosted functions, only with Next.js 15.4 or later): probe rules active there, request rules not';
/** The same, for the packages the starter is set up for: it stays off for any other. `startsKeyless` have a site alone. */
const startsItself = ({ startsFor, startsKeyless }: Pick<ProbeVerifyReport, 'startsFor' | 'startsKeyless'>): string => {
  if (startsFor === null) return STARTS_ITSELF;
  if (startsFor.length === 0) return 'no site or probe rules are recorded for the probes to start themselves with: neither probe rules nor request rules are active';
  const list = (names: string[]) => names.map((name) => (name === '.' ? 'the project itself' : `"${name}"`)).join(', ');
  const ready = startsFor.filter((name) => !startsKeyless.includes(name));
  const keyless = `no probe rules and no rules credential are recorded for ${list(startsKeyless)}: probe rules are active there only with PATCHSTACK_API_KEY set where the server runs`;
  if (ready.length === 0) return `${keyless}, and request rules are not`;
  return `${STARTS_ITSELF}; set up for ${list(ready)}, and off in any other package${startsKeyless.length > 0 ? `; ${keyless}` : ''}`;
};
/** Where no guard runs on a runtime the starter does nothing in: the guard is the only way to any rule. */
export const startsNowhere = (runtime: 'bun' | 'deno' | 'workers'): string =>
  `${runtime === 'workers' ? 'on Cloudflare Workers' : runtime === 'bun' ? 'under Bun' : 'under Deno'} the probes do not start themselves: neither probe rules nor request rules are active`;
/** The starter `probes instrument` and the build plugins write. */
const STARTER = new RegExp(`(?:^|/)(?:${DISK_STARTER}|${STARTER_FILE})$`.replace(/\./g, '\\.'));
/** A guard `protect` generates, by its path. */
const GUARD_FILE = /(?:^|\/)patchstack\/guard(?:\.server)?\.[cm]?[jt]sx?$/;
/** A module specifier naming such a guard (`./patchstack/guard`, `@/integrations/patchstack/guard.js`). */
const GUARD_SPECIFIER = /["'`](?:[^"'`\s]*\/)?patchstack\/guard(?:\.server)?(?:\.[cm]?[jt]sx?)?["'`]/;
const SKIP_DIRS = new Set(['.git', '.cache']);
const MAX_FILES = 200_000;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_BYTES = 512 * 1024 * 1024;
/** The most text inflated out of one archive. */
const MAX_ZIP_INFLATED = 256 * 1024 * 1024;
/** The ID prefix argument of a probe registration: `__patchstack_probes.r("<key>", <count>, "<prefix>"`. */
const REGISTRATION = /__patchstack_probes\.r\(\s*(["'`])[^"'`]*\1\s*,\s*\d+\s*,\s*(["'`])([^"'`]+)\2/g;
/** A guard reading its fallback rules from a file beside it. */
const RULES_READ = /(?:require\(\s*|new URL\(\s*|\bfrom\s*)(["'])\.\/((?:patchstack\.)?rules\.json)\1(\s*,\s*([\w$.]+))?/g;
/** The starter rule IDs every fallback rules file holds, whatever else it holds: proof they were inlined. */
const INLINED_RULES = /ps-fallback-[a-z0-9-]+/;
const CANARY_FUNCTION = 'function patchstackProbeCanary(';
/** The load-time hooks' build, beside Connect's protect build. */
const HOOKS_FILE = 'node_modules/@patchstack/connect/dist/probes-guard.cjs';
/** A generated Node guard: it starts the probe rules, which installs the hooks. */
const GUARD_HOOKS = /\bstartGuardProbeRules\b/;
/** Imported from the installed package, not inlined by a bundler (a bundle starts without the hooks). */
const CONNECT_IMPORT = /(?:from\s*|require\(\s*)["']@patchstack\/connect\/protect["']/;

/**
 * Whether the guard's hooks run for the app in `dir`: they need a `probes instrument` step in its
 * package.json or `"probes": { "enabled": true }` in .patchstackrc.json (`PATCHSTACK_PROBES=1`, the third
 * way, is the deployment's environment, which this cannot see), and `"enabled": false` turns them off.
 */
function hooksEnabled(dir: string): boolean {
  let enabled: unknown;
  try {
    enabled = (JSON.parse(readFileSync(join(dir, '.patchstackrc.json'), 'utf8')) as { probes?: { enabled?: unknown } }).probes?.enabled;
  } catch {
    enabled = undefined;
  }
  if (enabled === false) return false;
  return enabled === true || ownInstrumentStep(dir) !== null;
}

function packageOfPrefix(prefix: string): { name: string; rel: string } | null {
  const match = /^((?:@[^/@]+\/)?[^@/][^@]*)@[^:]*:(.*?):?$/.exec(prefix);
  return match ? { name: match[1]!, rel: match[2]! } : null;
}

/** Whether a path is inside Connect's own package, whose templates and CLI hold guard code that never runs. */
function insideConnect(path: string): boolean {
  return /(?:^|\/)node_modules\/@patchstack\/connect\//.test(path.split('\\').join('/'));
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function packageScripts(dir: string): Record<string, unknown> {
  try {
    return (JSON.parse(readText(join(dir, 'package.json')) ?? '{}') as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    return {};
  }
}

/** Whether the start script loads the load-time hooks itself (`node --import @patchstack/connect/probes/register`). */
function startsWithHooks(dir: string): boolean {
  const start = packageScripts(dir).start;
  return typeof start === 'string' && start.includes('@patchstack/connect/probes/register');
}

/**
 * The runtime the app's start command names where it is not Node: `bun <file>`, `bun run <file>`,
 * `bun --bun …`, or `deno …` (a package.json `start` or `serve` script, or the `start` task of deno.json).
 * Bun installing the dependencies while `node` starts the app is Node.
 */
export function startRuntime(dir: string): 'bun' | 'deno' | 'workers' | null {
  const scripts = packageScripts(dir);
  const start = [scripts.start, scripts.serve].find((s): s is string => typeof s === 'string' && s.trim() !== '');
  const deno = ['deno.json', 'deno.jsonc'].map((name) => readText(join(dir, name))).find((text) => text !== null);
  const command = start ?? /"start"\s*:\s*"([^"]*)"/.exec(deno ?? '')?.[1] ?? '';
  if (/^\s*deno\s/.test(command)) return 'deno';
  if (/^\s*bunx?\s+--bun\b/.test(command) || /^\s*bun\s+(?:run\s+)?(?:-\S+\s+)*\S+\.[cm]?[jt]sx?(?:\s|$)/.test(command)) return 'bun';
  if (wranglerConfig(dir) !== null || existsSync(join(dir, CF_CONFIG))) return 'workers';
  return null;
}

function rulesTextLoads(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * The entries of a zip archive, by path, as text: stored and deflated entries, read from the central
 * directory, names with `/` between folders. Stops after `maxScripts` JavaScript entries. Null where the
 * file is not a zip this reads (Zip64, encrypted, damaged), is too large, or inflates to more than `maxInflated` bytes (256 MB).
 */
export function readZip(path: string, maxScripts = Infinity, maxInflated = MAX_ZIP_INFLATED): Map<string, string> | null {
  let buf: Buffer;
  try {
    if (statSync(path).size > MAX_ZIP_BYTES) return null;
    buf = readFileSync(path);
  } catch {
    return null;
  }
  // The end-of-central-directory record: within the last 64 KiB (its comment) and 22 bytes.
  let eocd = -1;
  for (let at = buf.length - 22; at >= Math.max(0, buf.length - 22 - 0xffff); at--) {
    if (buf.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd === -1) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, string>();
  let scripts = 0;
  let total = 0;
  try {
    for (let i = 0; i < count; i++) {
      if (buf.readUInt32LE(at) !== 0x02014b50) return null;
      const flags = buf.readUInt16LE(at + 8);
      const method = buf.readUInt16LE(at + 10);
      const compressed = buf.readUInt32LE(at + 20);
      const size = buf.readUInt32LE(at + 24);
      const nameLength = buf.readUInt16LE(at + 28);
      const extraLength = buf.readUInt16LE(at + 30);
      const commentLength = buf.readUInt16LE(at + 32);
      const local = buf.readUInt32LE(at + 42);
      // Zips made on Windows can separate folders with `\\`.
      const name = buf.toString('utf8', at + 46, at + 46 + nameLength).replace(/\\/g, '/');
      at += 46 + nameLength + extraLength + commentLength;
      if (compressed === 0xffffffff || local === 0xffffffff) return null;
      if (name.endsWith('/') || (flags & 1) !== 0 || size > MAX_BYTES) continue;
      if (!JS_FILE.test(name) && !/(?:^|\/)(?:patchstack\.)?rules\.json$/.test(name)) continue;
      if (buf.readUInt32LE(local) !== 0x04034b50) return null;
      const data = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(data, data + compressed);
      const bytes = method === 0 ? raw : method === 8 ? inflateRawSync(raw, { maxOutputLength: MAX_BYTES }) : null;
      if (bytes === null) continue;
      // All of it is held at once: past the cap, the archive is reported as not read.
      total += bytes.length;
      if (total > maxInflated) return null;
      out.set(name, bytes.toString('utf8'));
      // No more is inflated than the walk would read: it stops at its file limit.
      if (JS_FILE.test(name) && ++scripts >= maxScripts) break;
    }
  } catch {
    return null;
  }
  return out;
}

/** A bundler's note of the dependency each part of a bundle came from (esbuild's comments, webpack's module ids). */
const BUNDLED_FROM = /(?:^\s*\/\/ |["'`]\.\/)node_modules\/(?!\.)((?:@[^/\s"'`]+\/)?[^/\s"'`]+)\//gm;
const BUNDLED_NOTE = new RegExp(BUNDLED_FROM.source, 'm');

/** Signs of a bundle whose bundler left no notes of what is in it: bundler runtimes, minified lines. */
const UNNOTED_BUNDLE = new RegExp(`${BUNDLER_RUNTIME.source}|${LONG_LINE.source}`, 'm');
/** Size from which a file the entry loads is taken for a bundle, where it is minified or in a build's output. */
const CHUNK_SIZE = 128 * 1024;
const BUILD_OUTPUT = /^(?:dist|build|out|output|\.output)\//;

/**
 * The file the start script runs: `resolveEntry`'s, or, where it refuses the script, the file of a `node <file>`
 * behind environment assignments or `cross-env` (`NODE_ENV=production node dist/server.cjs`). Only read here.
 */
function startFile(dir: string): string | null {
  const entry = resolveEntry(dir);
  if (entry.kind === 'entry') return entry.file;
  const scripts = packageScripts(dir);
  const start = [scripts.start, scripts.serve].find((s): s is string => typeof s === 'string' && s.trim() !== '');
  const file = /^\s*(?:cross-env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+node\s+(?:-\S+\s+)*([^\s&|;]+\.[cm]?js)(?:\s|$)/.exec(start ?? '')?.[1];
  return file === undefined ? null : join(dir, file);
}

/** NODE_ENV as the start script sets it, else as it is here: in production, where the build is checked. */
function startNodeEnv(dir: string): string | undefined {
  const { start, serve } = packageScripts(dir);
  return /(?:^|\s)NODE_ENV=["']?(\w+)/.exec(String(start ?? serve ?? ''))?.[1] ?? process.env.NODE_ENV;
}

/**
 * The file the start script runs as a program of its own (`./server`), where that is a file in `dir` with no
 * JavaScript or TypeScript extension: an executable a bundler compiled (`bun build --compile`). Null otherwise.
 */
function compiledStart(dir: string): string | null {
  const scripts = packageScripts(dir);
  const start = [scripts.start, scripts.serve].find((s): s is string => typeof s === 'string' && s.trim() !== '');
  const command = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(\S+)/.exec(start ?? '')?.[1];
  if (command === undefined || !command.includes('/') || /\.(?:[cm]?[jt]sx?|json|sh)$/.test(command)) return null;
  try {
    const rel = relative(dir, join(dir, command)).split('\\').join('/');
    return !rel.startsWith('..') && statSync(join(dir, command)).isFile() ? rel : null;
  } catch {
    return null;
  }
}

/**
 * The start script's entry, or a file it loads (`entryFiles`), where it is a bundle outside node_modules: one whose bundler's notes name the
 * dependencies in it, one that inlines the guard or the canary, or one with no notes to read
 * (`unreadable`, as minified or webpack production output is), or one that may be one (`unseen`). Null for any other entry.
 */
export function entryBundle(dir: string): ProbeVerifyReport['entryBundle'] | null {
  try {
    const executable = compiledStart(dir);
    // A compiled executable (`bun build --compile`) carries the app and its dependencies inside: nothing
    // here can read whether they have probes.
    if (executable !== null) return { file: executable, packages: [], instrumented: false, unreadable: true };
    const file = startFile(dir);
    if (file === null) return null;
    const rel = relative(dir, file).split('\\').join('/');
    if (rel.startsWith('..') || rel.split('/').includes('node_modules') || statSync(file).size > MAX_BYTES) return null;
    // Only packages `probes instrument` would give probes count: never Connect or the compiler, and
    // framework internals only where the app's include names them.
    const named = new Set(includedPackageNames(includeEntries(dir)));
    const packages = new Set<string>();
    let registered = false;
    // The first file that names packages it bundles, that inlines the guard, or that has no notes to read.
    let noted: string | null = null;
    let inlined: string | null = null;
    // One that inlines the guard but imports Connect: a bundler that leaves packages external (tsup's default)
    // where the app's dependencies are imported too.
    let guardOnly: string | null = null;
    let unnoted: string | null = null;
    // A large file the entry loads, which may be the app's own (a data table, a generated client): only
    // where no file here imports one of the app's dependencies, which a bundle would hold.
    let large: string | null = null;
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    const imports = dependencyImports(path, isBuiltin, dir, manifest);
    const narrow = narrowStep(manifest);
    // The first file with dependency code and no probes of its own: another file's say nothing about it.
    let bare: { file: string; packages: string[] } | null = null;
    for (const part of entryFiles(fs, path, file, startNodeEnv(dir))) {
      // The server Next.js writes for standalone output holds the app's config on one long line, and loads the
      // build and node_modules beside it.
      if (part.entry && part.text.includes('__NEXT_PRIVATE_STANDALONE_CONFIG')) return null;
      const at = relative(dir, part.file).split('\\').join('/');
      // A quoted `./node_modules/…` is webpack's module id only in webpack's output: an app serves such paths too.
      const webpack = part.text.includes('__webpack_');
      const found = [...part.text.matchAll(BUNDLED_FROM)].filter((m) => webpack || !/^["'`]/.test(m[0])).map((m) => m[1]!)
        .filter((name) => !ALWAYS_EXCLUDED.includes(name) && (!FRAMEWORK_PACKAGES.includes(name) || named.has(name)));
      for (const name of found) packages.add(name);
      if (found.length > 0) noted ??= at;
      // A guard or canary inlined in it: the bundle carries its dependencies too.
      if (part.text.includes(CANARY_FUNCTION) || (INLINED_RULES.test(part.text) && !CONNECT_IMPORT.test(part.text))) inlined ??= at;
      else if (INLINED_RULES.test(part.text)) guardOnly ??= at;
      if ((part.entry ? UNNOTED_BUNDLE : BUNDLER_RUNTIME).test(part.text)) unnoted ??= at;
      else if (!part.entry && part.size >= CHUNK_SIZE && (LONG_LINE.test(part.text) || BUILD_OUTPUT.test(at))) large ??= at;
      imports.add(part);
      const own = [...part.text.matchAll(REGISTRATION)].some((m) => packageOfPrefix(m[3]!)?.name !== PROBE_CANARY.name);
      registered ||= own;
      const noProbes: string[] = own || narrow || bare !== null ? [] : notedPackages(part.text);
      if (noProbes.length > 0 && !narrowedBuild(fs, path, part.file)) bare = { file: at, packages: noProbes.sort() };
    }
    if (registered && bare !== null) return { ...bare, instrumented: false, ...(bare.file === rel ? {} : { chunk: true as const }) };
    if (!imports.external()) inlined ??= guardOnly;
    const bundle = noted ?? inlined ?? unnoted ?? (imports.external() ? null : large);
    if (bundle === null) return !registered && imports.unseen() ? { file: rel, packages: [], instrumented: false, unreadable: true, unseen: true } : null;
    return {
      file: bundle, packages: [...packages].sort(), instrumented: registered,
      ...(noted === null && inlined === null && !registered ? { unreadable: true as const } : {}),
      ...(bundle === rel ? {} : { chunk: true as const }),
    };
  } catch {
    return null;
  }
}

/** What the reports say of an entry whose files show nothing of the app's dependencies. */
export const UNSEEN = "carry no probes and import none of the app's dependencies, so this cannot tell whether what the server runs has probes";

/** How the reports name it. */
export const entryBundleName = (bundle: { file: string; chunk?: true }): string =>
  bundle.chunk === true ? `${bundle.file}, which the start script's entry loads,` : `the start script's entry ${bundle.file}`;

/** The package names the app's `probes instrument --include` names, among those it depends on directly. */
/** The entries of the app's `probes instrument --include`; none where it has no step or names none. */
function includeEntries(dir: string): string[] {
  const step = ownInstrumentStep(dir);
  if (step === null) return [];
  const include = /--include[= ]\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(step);
  return include ? (include[1] ?? include[2] ?? include[3] ?? '').split(',').map((s) => s.trim()).filter(Boolean) : [];
}

function includedDependencies(dir: string): string[] {
  if (ownInstrumentStep(dir) === null) return [];
  const entries = includeEntries(dir);
  let deps: Record<string, unknown> = {};
  try {
    deps = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown> }).dependencies ?? {};
  } catch {
    return [];
  }
  return includedPackageNames(entries).filter((name) => Object.hasOwn(deps, name));
}

/** The first Angular project in `dir` whose build makes a server: `ssr` set, and an output mode other than static. */
export function angularServerBuild(dir: string): string | null {
  try {
    const config = JSON.parse(readFileSync(join(dir, 'angular.json'), 'utf8')) as { projects?: Record<string, { architect?: { build?: { options?: { ssr?: unknown; outputMode?: unknown } } } }> };
    for (const [name, project] of Object.entries(config.projects ?? {})) {
      const options = project?.architect?.build?.options;
      if (options?.ssr && options.outputMode !== 'static') return name;
    }
  } catch { /* no readable angular.json */ }
  return null;
}

/** What `probes verify` and `protect --check` say about an Angular server build. */
export const angularServerGap = (name: string): string =>
  `\`ng build\` bundles the server of the Angular project ${name} and its dependencies into its own output, which \`probes instrument\` does not reach and no Connect build plugin can be added to: probe rules do not apply to that server. The request guard still screens its requests`;

/** `maxFiles`: where the walk stops (`truncated`). */
export function verifyProbes(dir: string, maxFiles = MAX_FILES): ProbeVerifyReport {
  const report: ProbeVerifyReport = { dir, files: 0, packages: new Map(), canary: 'absent', includedMissing: [], rules: [], truncated: false, loadTimeHooks: false, zips: [], unimportedGuards: [], startsItself: false, startsFor: [], startsKeyless: [], dependenciesElsewhere: false, runtime: startRuntime(dir) };
  let canaryInstrumented = false;
  let canarySeen = false;
  // A copy of the canary in built output (a server bundle that inlines Connect) is the one that server calls.
  let builtCanary = false;
  let builtCanaryInstrumented = false;
  // The installed copy (`node_modules` at the top of the folder), and whether built output beside it carries
  // probes: where it does, the app runs that output, and the installed canary is not the one it calls.
  let canaryInstalled = false;
  let builtInstrumented = false;
  let guardWithHooks = false;
  let hooksShipped = false;
  const guards: string[] = [];
  // A package script that loads the guard (`node -r ./patchstack/guard.cjs …`) imports it too.
  // A package script, Dockerfile, Procfile or .env file that loads the guard (`node -r ./patchstack/guard.cjs …`,
  // `NODE_OPTIONS=--import ./patchstack/guard.mjs`) imports it too.
  const launchers = [
    ...Object.values(packageScripts(dir)).filter((script): script is string => typeof script === 'string'),
    ...(() => {
      try {
        return readdirSync(dir).filter((name) => /^(?:Dockerfile|Procfile|\.env)/.test(name) || name.endsWith('.Dockerfile')).map((name) => readText(join(dir, name)) ?? '');
      } catch {
        return [];
      }
    })(),
  ];
  let guardImported = launchers.some((text) => text.split(/[\s"'=,[\]]+/).some((word) => GUARD_SPECIFIER.test(`"${word}"`)));
  let dependencyCode = false;
  const root = resolve(dir);
  try {
    if (!statSync(dir).isDirectory()) report.missing = true;
  } catch {
    report.missing = true;
  }

  /** The checks on one JavaScript file; `sibling` gives the text of a file beside it, or null. */
  const examine = (rel: string, source: string, sibling: (name: string) => string | null): void => {
    report.files++;
    // Its code is Connect's own, inlined.
    if (STARTER.test(rel)) {
      report.startsItself = true;
      const apps = startedApps(source);
      report.startsFor = apps === null || report.startsFor === null ? null : [...new Set([...report.startsFor, ...apps.map((app) => app.name ?? app.dir)])];
      report.startsKeyless = [...new Set([...report.startsKeyless, ...(apps ?? []).filter(needsKey).map((app) => app.name ?? app.dir)])];
      return;
    }
    if (rel.endsWith(HOOKS_FILE)) hooksShipped = true;
    // Dependency code: a node_modules, or a bundle whose bundler noted the packages in it.
    if (!dependencyCode && (IN_NODE_MODULES.test(rel) || BUNDLED_NOTE.test(source))) dependencyCode = true;
    const installed = rel.startsWith('node_modules/');
    if (source.includes(CANARY_FUNCTION) || basename(rel) === basename(PROBE_CANARY.rel)) {
      if (installed) canaryInstalled = true;
      else canarySeen = true;
    }
    const built = !IN_NODE_MODULES.test(rel);
    if (built && source.includes(CANARY_FUNCTION)) builtCanary = true;
    if (isInstrumented(source)) {
      const seen = new Set<string>();
      for (const match of source.matchAll(REGISTRATION)) {
        const pkg = packageOfPrefix(match[3]!);
        if (!pkg) continue;
        if (pkg.name === PROBE_CANARY.name) {
          if (pkg.rel === PROBE_CANARY.rel) {
            canaryInstrumented = true;
            if (built) builtCanaryInstrumented = true;
          }
          continue;
        }
        // A bundle registers many files of one package: count files, not bundles.
        const key = `${pkg.name}\u0000${pkg.rel}`;
        if (!installed) builtInstrumented = true;
        if (seen.has(key)) continue;
        seen.add(key);
        report.packages.set(pkg.name, (report.packages.get(pkg.name) ?? 0) + 1);
      }
    }
    if (insideConnect(join(root, rel))) return;
    if (!rel.includes('!/') && !IN_NODE_MODULES.test(rel)) {
      if (GUARD_FILE.test(rel) && CONNECT_IMPORT.test(source)) guards.push(rel);
      else if (GUARD_SPECIFIER.test(source)) guardImported = true;
    }
    // An unbundled guard that imports the protect build installs the load-time hooks as it loads.
    if (GUARD_HOOKS.test(source) && CONNECT_IMPORT.test(source)) guardWithHooks = true;
    // One verdict per file: a guard tries more than one way (a file beside it, then `require`, which a
    // bundler inlines), and its rules load where any of them does.
    if (INLINED_RULES.test(source)) {
      report.rules.push({ file: rel, ok: true, how: 'inlined in the file' });
      return;
    }
    let failed: string | null = null;
    let loaded: string | null = null;
    for (const match of source.matchAll(RULES_READ)) {
      const name = match[2]!;
      const base = match[4];
      const text = sibling(name);
      if (base !== undefined && base !== 'import.meta.url') {
        // esbuild's CommonJS output replaces `import.meta` with an empty object: the URL cannot be formed.
        failed ??= `reads ./${name} through ${base}, which a CommonJS bundle leaves empty`;
      } else if (text !== null && rulesTextLoads(text)) {
        loaded ??= `./${name} beside it`;
      } else {
        failed ??= `./${name} is not beside it${text !== null ? ' as valid JSON' : ''}`;
      }
    }
    if (loaded !== null) report.rules.push({ file: rel, ok: true, how: loaded });
    else if (failed !== null) report.rules.push({ file: rel, ok: false, how: failed });
  };

  /** A zipped function (Netlify, Lambda): its JavaScript entries, read in memory. */
  const examineZip = (full: string, rel: string): void => {
    const entries = readZip(full, maxFiles - report.files);
    if (entries === null) {
      report.zips.push({ file: rel, read: false });
      return;
    }
    report.zips.push({ file: rel, read: true });
    for (const [name, text] of entries) {
      if (report.files >= maxFiles) {
        report.truncated = true;
        return;
      }
      if (!JS_FILE.test(name)) continue;
      const folder = name.includes('/') ? name.slice(0, name.lastIndexOf('/') + 1) : '';
      examine(`${rel}!/${name}`, text, (beside) => entries.get(folder + beside) ?? null);
    }
  };

  const visit = (abs: string): void => {
    if (report.truncated) return;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (report.files >= maxFiles) {
        report.truncated = true;
        return;
      }
      const full = join(abs, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(dir, full).split('\\').join('/');
      if (entry.name.endsWith('.zip') && !rel.includes('node_modules/')) {
        examineZip(full, rel);
        continue;
      }
      if (!JS_FILE.test(entry.name) && (!SOURCE_FILE.test(entry.name) || DECLARATION_FILE.test(entry.name) || IN_NODE_MODULES.test(full))) continue;
      let source: string;
      try {
        if (statSync(full).size > MAX_BYTES) continue;
        source = readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      examine(rel, source, (name) => {
        try {
          return readFileSync(join(dirname(full), name), 'utf8');
        } catch {
          return null;
        }
      });
    }
  };
  visit(dir);
  report.canary = builtCanary && !builtCanaryInstrumented
    ? 'not_instrumented'
    : canaryInstrumented ? 'instrumented' : canaryInstalled && !builtInstrumented ? 'not_instrumented' : 'absent';
  // Node's module hooks: Bun and Deno run none.
  // Not for a server bundle that inlines Connect: its guard carries no hooks, and the code inlined with it
  // loads from the bundle, never through them.
  report.loadTimeHooks = report.runtime === null && !(builtCanary && !builtCanaryInstrumented) && ((guardWithHooks && hooksShipped && hooksEnabled(dir)) || startsWithHooks(dir));
  // A walk stopped at its limit may not have reached the importing file.
  report.unimportedGuards = guardImported || report.truncated ? [] : guards;
  // A zip that could not be read may hold some.
  report.dependenciesElsewhere = !dependencyCode && report.packages.size === 0 && report.canary !== 'not_instrumented' && report.zips.every((zip) => zip.read);
  report.includedMissing = includedDependencies(dir).filter((name) => !report.packages.has(name));
  const bundle = entryBundle(dir);
  if (bundle !== null) report.entryBundle = bundle;
  const angular = angularServerBuild(dir);
  if (angular !== null) report.angularServer = angular;
  if (nextBuildWithoutProbes(dir, maxFiles)) report.nextBuildWithoutProbes = true;
  return report;
}

/**
 * Whether `dir` is the node_modules of a Next.js app whose `.next` server build carries no probes: neither
 * the canary nor any package. Read by the probes' own registrations, which minification keeps; the
 * canary's name it does not.
 */
function nextBuildWithoutProbes(dir: string, maxFiles: number): boolean {
  if (basename(resolve(dir)) !== 'node_modules') return false;
  const app = dirname(resolve(dir));
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return false;
  }
  const next = ['dependencies', 'devDependencies'].some((field) => {
    const deps = pkg[field];
    return deps !== null && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, 'next');
  });
  try {
    if (!next || !statSync(join(app, '.next', 'server')).isDirectory()) return false;
  } catch {
    return false;
  }
  const built = verifyProbes(join(app, '.next'), maxFiles);
  return built.canary !== 'instrumented' && built.packages.size === 0 && !built.truncated;
}

/**
 * Whether the artefact ships working probes and loadable fallback rules: `passed`, `failed`, or `unknown`
 * where nothing here shows either (no dependency code in the folder, a server bundle with no notes to read,
 * an archive it could not read). With `selfTest` (what the started app logged, `--runtime`), that decides
 * the probes: only `working` passes, whatever is on disk.
 */
export function probeVerifyOutcome(report: ProbeVerifyReport, selfTest?: string | null): 'passed' | 'failed' | 'unknown' {
  if (report.missing === true || (report.files === 0 && report.zips.length === 0) || report.angularServer !== undefined) return 'failed';
  if (report.nextBuildWithoutProbes === true && selfTest === undefined) return 'failed';
  // A bundled entry without probes fails whatever else passes: the canary the self-test calls can come
  // from node_modules while the server runs the bundle.
  const bundle = report.entryBundle;
  const rules = report.rules.every((r) => r.ok) && report.unimportedGuards.length === 0 && (bundle === undefined || bundle.instrumented || bundle.unreadable === true);
  if (!rules) return 'failed';
  const unread = bundle?.unreadable === true || report.zips.some((zip) => !zip.read);
  if (selfTest !== undefined) return selfTest !== 'working' ? 'failed' : unread ? 'unknown' : 'passed';
  const onDisk = report.packages.size > 0 && report.canary !== 'not_instrumented';
  if (onDisk || report.loadTimeHooks) return unread ? 'unknown' : 'passed';
  return report.dependenciesElsewhere ? 'unknown' : 'failed';
}

export function probeVerifyPassed(report: ProbeVerifyReport, selfTest?: string | null): boolean {
  return probeVerifyOutcome(report, selfTest) === 'passed';
}

export function probeVerifyVerdict(report: ProbeVerifyReport, selfTest?: string | null): string {
  const outcome = probeVerifyOutcome(report, selfTest);
  return outcome === 'passed' ? 'probes verified ✓' : outcome === 'failed' ? 'probes NOT verified ✗' : 'probes could not be established ? (see the ? lines above)';
}

/** The report's lines, without the verdict (`probeVerifyVerdict`); `selfTest` as for `probeVerifyPassed`. */
export function formatProbeVerify(report: ProbeVerifyReport, selfTest?: string | null): string[] {
  const zipped = report.zips.filter((zip) => zip.read).length;
  if (report.missing === true) return [`patchstack probes verify (${report.dir}): ✗ no such folder`];
  const lines = [`patchstack probes verify (${report.dir}): ${report.files} JavaScript file${report.files === 1 ? '' : 's'} read${zipped > 0 ? `, inside ${zipped} zip archive${zipped === 1 ? '' : 's'} too` : ''}${report.truncated ? ', stopped at the file limit' : ''}`];
  if (report.files === 0 && report.zips.length === 0) return [...lines, '  ✗ no JavaScript files here: run verify on the folder you deploy'];
  for (const zip of report.zips.filter((z) => !z.read)) lines.push(`  ? ${zip.file}: a zip archive this cannot read (Zip64, encrypted, damaged, or over 256 MB inflated); not checked`);
  const packages = [...report.packages.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const onDisk = packages.length > 0 && report.canary !== 'not_instrumented';
  if (selfTest === 'working' && !onDisk) {
    lines.push('  ! the files here carry no probes on disk; the started app\'s self-test says working, so they are added as it loads');
  } else if (report.loadTimeHooks && !onDisk && selfTest === undefined) {
    lines.push('  ! probes are added at load time by the guard (the files here carry none on disk); run `npx @patchstack/connect probes verify --runtime` to confirm');
  } else if (report.dependenciesElsewhere && selfTest === undefined) {
    lines.push('  ? no dependency code in this folder (no node_modules, no bundler notes): the app runs its dependencies from elsewhere; run verify where its node_modules is');
  } else if (packages.length > 0) {
    const shown = packages.slice(0, 20).map(([name, files]) => `${name} (${files})`).join(', ');
    lines.push(`  ✓ instrumented packages: ${packages.length} — ${shown}${packages.length > 20 ? ', …' : ''}`);
  } else {
    lines.push('  ✗ no instrumented dependency in this output — add a Connect build plugin, or run `npx @patchstack/connect probes instrument` after the final install');
  }
  if (report.runtime !== null && !onDisk && !report.dependenciesElsewhere) {
    lines.push(report.runtime === 'workers'
      ? '  ✗ the app runs on Cloudflare Workers, where the load-time hooks do not run: the probes must be in the build — add the Connect build plugin, or run `npx @patchstack/connect probes instrument` before wrangler bundles'
      : `  ✗ the start command runs ${report.runtime === 'bun' ? 'Bun' : 'Deno'}, where the load-time hooks do not run: the probes must be on disk — run \`npx @patchstack/connect probes instrument\` after the final install`);
  }
  if (report.angularServer !== undefined) lines.push(`  ✗ ${angularServerGap(report.angularServer)}`);
  if (report.nextBuildWithoutProbes === true && selfTest === undefined) {
    lines.push('  ✗ the app\'s .next server build carries no probes, the self-test canary\'s included: the Next.js server runs that build and the packages bundled into it, not this node_modules; run `npx @patchstack/connect protect` again, then build, and verify .next');
  }
  if (report.includedMissing.length > 0) {
    lines.push(`  ! named by the app's --include, with no probes here: ${report.includedMissing.join(', ')} (bundled away, or not instrumented)`);
  }
  lines.push(
    report.canary === 'instrumented'
      ? '  ✓ self-test canary instrumented'
      : report.canary === 'not_instrumented' && (report.loadTimeHooks || selfTest === 'working') && !onDisk
        ? '  ! self-test canary carries no probe on disk: the guard\'s load-time hooks add it as the server loads it'
        : report.canary === 'not_instrumented'
        ? '  ✗ self-test canary is in the output without probes: the probe step did not reach it'
        : '  ? self-test canary not in this output (no guard bundled here, or an older Connect)',
  );
  if (report.rules.length === 0) {
    lines.push(report.startsItself && report.runtime !== null
      ? `  ! no Patchstack guard found here: ${startsNowhere(report.runtime)}`
      : report.startsItself
      ? `  ! no Patchstack guard found here: ${startsItself(report)}`
      : '  ? no Patchstack guard found here: the fallback rules were not checked');
  } else {
    for (const rules of report.rules) lines.push(`  ${rules.ok ? '✓' : '✗'} fallback rules for ${rules.file}: ${rules.how}`);
  }
  for (const guard of report.unimportedGuards) {
    lines.push(`  ✗ ${guard} is not imported by any file here: the guard never runs — import it in the server entry (\`npx @patchstack/connect protect --check\` says where)${report.startsItself ? `; until then ${report.runtime === null ? startsItself(report) : startsNowhere(report.runtime)}` : ''}`);
  }
  const bundle = report.entryBundle;
  if (bundle !== undefined) {
    const shown = `${bundle.packages.slice(0, 8).join(', ')}${bundle.packages.length > 8 ? ', …' : ''}`;
    lines.push(bundle.unseen === true
      ? `  ? ${entryBundleName(bundle)} and the files it loads ${UNSEEN}: if a bundler put them there, build with a Connect build plugin, or run \`probes instrument\` before the bundler`
      : bundle.unreadable === true
      ? `  ? ${entryBundleName(bundle)} is a bundle with no notes of what it holds (minified or webpack production output, or a compiled executable) and no probes: the server runs that file, not node_modules; run \`probes verify --runtime\`, or build it with a Connect build plugin`
      : bundle.instrumented
        ? `  ✓ ${entryBundleName(bundle)} is a bundle, and carries probes${shown === '' ? '' : ` (${shown})`}`
        : `  ✗ ${entryBundleName(bundle)} bundles ${shown === '' ? 'the guard and its dependencies' : shown} without probes: the server runs that file, not node_modules — add a Connect build plugin to the bundler config`);
  }
  return lines;
}
