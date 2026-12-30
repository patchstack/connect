// The load-time hooks a generated Node guard installs as it loads (`startGuardProbeRules`, which requires
// the `probes-guard.cjs` build of this file from beside the protect build), for the dependencies the server
// loads after the guard.
//
// They are for a server whose install or build script did not run (`npm ci --ignore-scripts`, `--omit=dev`
// in a Docker stage, a platform's own build or install command): they go in only where the app set probes
// up (the `probes instrument` step `protect` writes, `"probes": { "enabled": true }` in .patchstackrc.json,
// or `PATCHSTACK_PROBES=1`) and the installed dependencies carry none (the canary `probes instrument`
// always instruments carries none). Not where the app opted out (`PATCHSTACK_PROBES=0`, or the
// `"enabled": false` that `protect --no-probes` and `--remove-probes` record), and not where the probe state
// the guard holds switches probes off. What they instrument is the packages with advisories and the
// profiles of the frameworks among the dependencies (`hooksInclude`): the step's `--include`, or what
// `protect` writes for a Node server, without its `*`. Every other dependency would be parsed on every
// cold start of a read-only deploy, seconds and hundreds of MB for a few dozen dependencies.
// `PATCHSTACK_PROBES_INCLUDE` / `_EXCLUDE` or `.patchstackrc.json` override it, `*` included. Plans are
// cached in node_modules/.cache, or in the system's temporary folder where that is read-only, so a
// restart on the same machine plans nothing again.
//
// Only what loads after the guard gets probes this way: in a CommonJS entry that is every later `require`;
// in an ES module entry, the packages its sibling imports load lazily or require from CommonJS (Node links
// an entry's static imports before the guard runs). Once the entry has run, the packages that loaded
// before the hooks and carry no probes are counted (`preloaded=N` in the probe coverage) and named in one
// line of the log, and the probe self-test says `partial`. Never throws: a server starts whatever happens here.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addProbePackages, includedName, installProbeHooks, loadedFiles, seenByProbeHooks, seenFiles, type ProbeHookOptions, type ProbeHookResult } from './node-hooks.js';
import { packageFileOf } from './build.js';
import { includedPackageNames } from './include.js';
import { loadTimeCacheDir } from './plan-cache.js';
import { writeWhole } from './write-whole.js';
import { probeSettings } from './settings.js';
import { switchSetting } from '../protect/probes/switch.js';
import { isInstrumented } from './transform.js';
import { NAMES_INSTRUMENT, STEP_SCRIPTS } from './workspace.js';

const CANARY = Symbol.for('@patchstack/connect.probeCanary');
const PRELOADED = Symbol.for('@patchstack/connect.probesPreloaded');
const HOOKED = Symbol.for('@patchstack/connect.probeHooksInstalled');
const COUNT = Symbol.for('@patchstack/connect.countProbesPreloaded');
const RULE_PACKAGES = Symbol.for('@patchstack/connect.probeRulePackages');
const UNPROBED = Symbol.for('@patchstack/connect.unprobedRulePackages');
/** Set by `node --import @patchstack/connect/probes/register`, whose hooks already instrument what loads. */
const PRELOAD = Symbol.for('@patchstack/connect.probePreloadHooks');

function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as unknown;
    return data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The `--include` of the `probes instrument` step in the app's scripts: `'*'` for none given, null where there is no step. */
export function instrumentStepInclude(dir: string): string[] | null {
  const scripts = readManifest(dir)?.scripts;
  if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
  for (const name of STEP_SCRIPTS) {
    const value = (scripts as Record<string, unknown>)[name];
    if (typeof value !== 'string') continue;
    for (const part of value.split('&&')) {
      if (!NAMES_INSTRUMENT.test(part)) continue;
      const include = /--include[= ]\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(part);
      const list = include ? (include[1] ?? include[2] ?? include[3] ?? '').split(',').map((entry) => entry.trim()).filter(Boolean) : [];
      return list.length > 0 ? list : ['*'];
    }
  }
  return null;
}

/** The framework profile each dependency stands for, as `protect` writes them for a Node server. */
const PROFILES: readonly [string, string][] = [
  ['express', 'profile:express'], ['@nestjs/platform-express', 'profile:express'], ['fastify', 'profile:fastify'],
  ['@nestjs/platform-fastify', 'profile:fastify'], ['hono', 'profile:hono'], ['h3', 'profile:nitro'],
];
const REALTIME = ['ws', 'socket.io', 'engine.io', '@fastify/websocket', 'express-ws'];

/** What `protect` would write for a Node server in `dir`, from the production dependencies of its package.json. */
export function defaultInclude(dir: string): string[] {
  const manifest = readManifest(dir);
  const deps = new Set(['dependencies', 'optionalDependencies'].flatMap((field) => {
    const value = manifest?.[field];
    return value !== null && typeof value === 'object' ? Object.keys(value as object) : [];
  }));
  const profiles = PROFILES.filter(([name]) => deps.has(name)).map(([, profile]) => profile);
  return [...new Set(['*', 'profile:advisories', ...profiles, ...(REALTIME.some((name) => deps.has(name)) ? ['profile:realtime'] : [])])];
}

/**
 * What the hooks instrument where the app set no include of its own: the step's (or `protect`'s) list with
 * `*` replaced by the packages with advisories. Planning a file parses it, and `*` would parse every
 * dependency the server loads.
 */
export function hooksInclude(list: string[]): string[] {
  return list.includes('*') ? [...new Set(list.map((entry) => (entry === '*' ? 'profile:advisories' : entry)))] : list;
}

/** Install the hooks for the app in `dir`; what happened, or null where they do not apply (Bun, Deno). */
export function installGuardProbeHooks(dir: string = process.cwd()): ProbeHookResult | null {
  // Node's module hooks only: Bun and Deno load modules their own way.
  if (process.versions.bun !== undefined || process.versions.deno !== undefined) return null;
  // The preload's hooks are in: a second set would not see what loaded through the first, and count it as
  // loaded without probes.
  if ((globalThis as Record<symbol, unknown>)[PRELOAD] === true) return null;
  const settings = probeSettings(process.env, dir);
  // `protect --no-probes` or `--remove-probes` recorded the opt-out.
  if (!settings.enabled) return null;
  // Only where the app set probes up: the step `protect` writes, `"probes": { "enabled": true }` in
  // .patchstackrc.json, or `PATCHSTACK_PROBES=1`.
  const step = instrumentStepInclude(dir);
  if (step === null && !settings.optedIn && !switchSetting('PATCHSTACK_PROBES', process.env.PATCHSTACK_PROBES, false)) return null;
  // And only where the step did not run: dependencies it instrumented on disk carry their probes already.
  if (installedInstrumented()) return null;
  const options: ProbeHookOptions = {
    include: settings.include ?? hooksInclude(step ?? defaultInclude(dir)),
    exclude: settings.exclude,
    returnProbes: settings.returnProbes,
    patchSites: settings.patchSites,
  };
  // The packages the probe rules of earlier starts targeted, from the start.
  for (const name of readRulePackages(dir)) rulePackages.add(name);
  addProbePackages(rulePackages);
  const result = installProbeHooks(options);
  if (!result.installed) return result;
  Object.defineProperty(globalThis, RULE_PACKAGES, { value: (names: unknown) => noteRulePackages(names, dir), configurable: true });
  // Dependencies are instrumented as they load: nothing on disk goes stale for the staleness check.
  Object.defineProperty(globalThis, HOOKED, { value: true, configurable: true });
  freshCanary();
  // Counted once, by the self-test as the guard builds its protection or here after the entry ran,
  // whichever comes first: the self-test says `partial` where any package has no probes this way.
  let preloaded: number | null = null;
  const count = (): number => (preloaded ??= reportPreloaded(options));
  Object.defineProperty(globalThis, COUNT, { value: count, configurable: true });
  const later = setImmediate(count);
  later.unref?.();
  return result;
}

/**
 * For `node --import @patchstack/connect/probes/register`, once its hooks are in: the guard installs none
 * of its own, and the packages probe rules target go to these hooks, from this start and kept for the next.
 */
export function notePreloadHooks(dir: string = process.cwd()): void {
  try {
    Object.defineProperty(globalThis, PRELOAD, { value: true, configurable: true });
    Object.defineProperty(globalThis, HOOKED, { value: true, configurable: true });
    for (const name of readRulePackages(dir)) rulePackages.add(name);
    addProbePackages(rulePackages);
    Object.defineProperty(globalThis, RULE_PACKAGES, { value: (names: unknown) => noteRulePackages(names, dir), configurable: true });
  } catch {
    // The hooks run with what they were given.
  }
}

/** The canary beside this build (`dist/probe-canary.cjs`). */
const canaryFile = () => fileURLToPath(new URL('./probe-canary.cjs', import.meta.url));

/** Whether `probes instrument` ran on the installed dependencies: the canary it always instruments carries probes. */
function installedInstrumented(): boolean {
  try {
    return isInstrumented(readFileSync(canaryFile(), 'utf8'));
  } catch {
    return false;
  }
}

/**
 * The self-test's canary, loaded again through the hooks where the copy Connect loaded with its guard
 * carries no probe (no `probes instrument` ran): the self-test then calls this one.
 */
function freshCanary(): void {
  try {
    const file = canaryFile();
    if (!existsSync(file) || isInstrumented(readFileSync(file, 'utf8'))) return;
    const load = createRequire(file);
    delete load.cache[file];
    const fn = (load(file) as { patchstackProbeCanary?: unknown }).patchstackProbeCanary;
    if (typeof fn === 'function') Object.defineProperty(globalThis, CANARY, { value: fn, configurable: true });
  } catch {
    // The self-test calls the canary Connect loaded.
  }
}

/** The entry file as Node resolved it: `node .` and `node server` name a folder or leave the extension out. */
function entryFile(): string | null {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return null;
  try {
    return createRequire(join(process.cwd(), 'noop.js')).resolve(entry);
  } catch {
    return entry;
  }
}

/** At most this many of the app's own files are read for the packages the entry imports. */
const ENTRY_FILES = 200;

/**
 * The packages the entry file (an ES module) imports by a static `import` or `export … from`, directly or
 * through the app's own files it imports the same way (Node links all of them before the guard runs),
 * type-only imports left out. Each with the folder its specifier resolves from.
 */
function entryImports(): { name: string; from: string }[] {
  const entry = entryFile();
  if (entry === null || !/\.(?:m?js|m?ts)$/.test(entry)) return [];
  const found = new Map<string, string>();
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    let source: string;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const name of importedPackages(source)) if (!found.has(name)) found.set(name, dirname(file));
    for (const spec of importedFiles(source)) {
      const next = ownFile(dirname(file), spec);
      if (next === null || seen.has(next) || seen.size >= ENTRY_FILES) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return [...found].map(([name, from]) => ({ name, from }));
}

/** The specifiers `source` imports or re-exports statically, type-only imports left out. */
function staticSpecifiers(source: string): string[] {
  const out: string[] = [];
  const pattern = /^\s*(?:import\s+(?!type[\s{*])(?:[^'";]*?\sfrom\s*)?|export\s+(?!type[\s{*])[^'";]*?\sfrom\s*)["']([^"']+)["']/gm;
  for (const found of source.matchAll(pattern)) out.push(found[1]!);
  return out;
}

/** The packages `source` imports by a static `import` or `export … from`, type-only imports left out. */
export function importedPackages(source: string): string[] {
  const names = new Set<string>();
  for (const spec of staticSpecifiers(source)) {
    if (/^(?:[./#]|node:)/.test(spec)) continue;
    const parts = spec.split('/');
    names.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!);
  }
  return [...names];
}

/** The relative specifiers `source` imports by a static `import` or `export … from`. */
export function importedFiles(source: string): string[] {
  return staticSpecifiers(source).filter((spec) => spec.startsWith('./') || spec.startsWith('../'));
}

/**
 * The app's own ES module file `spec` names from `dir`, outside node_modules: as written, or as a TypeScript
 * runner finds it (`.ts` for `.js`, or the extension left out).
 */
function ownFile(dir: string, spec: string): string | null {
  const path = join(dir, spec.split(/[?#]/)[0]!);
  const candidates = [path, path.replace(/\.(m?)js$/, '.$1ts'), ...['.ts', '.js', '/index.ts', '/index.js'].map((end) => path + end)];
  for (const file of candidates) {
    if (/[\\/]node_modules[\\/]/.test(file) || !/\.(?:m?js|m?ts)$/.test(file)) continue;
    if (existsSync(file)) return file;
  }
  return null;
}

/** The folder of the dependency `file` belongs to, with the package's name. */
function packageRoot(file: string): { name: string; root: string } | null {
  const found = packageFileOf(file);
  if (found === null) return null;
  const path = file.replace(/\\/g, '/');
  return { name: found.name, root: path.slice(0, path.length - found.rel.length) };
}

/** The folder `name` resolves to from `dir`, as Node looks it up, or null. */
function packageDir(dir: string, name: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    const candidate = join(at, 'node_modules', name);
    if (existsSync(candidate)) {
      try {
        return realpathSync(candidate);
      } catch {
        return null;
      }
    }
    if (dirname(at) === at) return null;
  }
}

/**
 * The packages `wanted` selects that loaded without probes, by folder (a nested copy of the same name is
 * another package): files in the CommonJS cache from a folder the hooks were handed no file of, and the
 * packages the entry imports statically, directly or through the app's own files, that `wanted` selects by
 * their main file or `named` names. Their names.
 */
function unprobedPackages(wanted: (file: string) => string | null, named?: ReadonlySet<string>): string[] {
  const covered = new Set<string>();
  for (const file of seenFiles()) {
    const found = packageRoot(file);
    if (found) covered.add(found.root);
  }
  const missed = new Map<string, string>();
  const cache = createRequire(join(process.cwd(), 'noop.js')).cache;
  // A CommonJS module an ES module entry imports is in the cache before it runs, and gets probes when it
  // does: its package is not counted until then.
  for (const [file, module] of Object.entries(cache)) {
    const found = module?.loaded === true ? null : packageRoot(file);
    if (found) covered.add(found.root);
  }
  // The CommonJS cache, and every file the load hook saw (ES modules among them).
  for (const file of new Set([...Object.keys(cache), ...loadedFiles()])) {
    if (!/[\\/]node_modules[\\/]/.test(file) || !/\.(?:c|m)?js$/.test(file) || seenByProbeHooks(file)) continue;
    const found = packageRoot(file);
    if (found && !covered.has(found.root) && wanted(file) !== null) missed.set(found.root, found.name);
  }
  for (const { name, from } of entryImports()) {
    const dir = packageDir(from, name);
    if (dir === null) continue;
    const root = `${dir.replace(/\\/g, '/')}/`;
    // Selected by its main file, or by name: a pattern such as a profile's `hono/dist/**` names no main file.
    if (!covered.has(root) && (wanted(join(dir, 'index.js')) !== null || named?.has(name) === true)) missed.set(root, name);
  }
  return [...new Set(missed.values())].sort();
}

/**
 * The packages loaded before the hooks went in that carry no probes, less every package folder the hooks
 * instrumented a file of. Counted for the probe coverage, and named once in the log.
 */
function reportPreloaded(options: ProbeHookOptions): number {
  try {
    const include = Array.isArray(options.include) ? options.include : [];
    const missed = unprobedPackages((file) => includedName(file, options), new Set(includedPackageNames(include)));
    Object.defineProperty(globalThis, PRELOADED, { value: missed.length, configurable: true });
    if (missed.length === 0) return 0;
    const shown = missed.slice(0, 8).join(', ') + (missed.length > 8 ? ', …' : '');
    console.warn(
      `[patchstack] probes: ${missed.length} package${missed.length === 1 ? '' : 's'} loaded before the guard (${shown}) ${missed.length === 1 ? 'has' : 'have'} no probes; ` +
        'put the guard first in the entry, run `npx @patchstack/connect probes instrument` after install, or start with `node --import @patchstack/connect/probes/register`',
    );
    return missed.length;
  } catch {
    return 0; // nothing counted
  }
}

/** Where the packages the probe rules target are kept between starts, beside the plan cache. */
const rulePackagesFile = (dir: string): string | null => {
  const cache = loadTimeCacheDir(dir);
  return cache === null ? null : join(cache, 'rule-packages.json');
};

function readRulePackages(dir: string): string[] {
  const file = rulePackagesFile(dir);
  if (file === null) return [];
  try {
    const list = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(list) ? list.filter((name): name is string => typeof name === 'string').slice(0, 1000) : [];
  } catch {
    return [];
  }
}

/** The packages probe rules targeted, this start's and those kept from earlier ones. */
const rulePackages = new Set<string>();
const saidUnprobed = new Set<string>();

/**
 * The packages the probe rules the guard holds or fetched target (`probe.package`): instrumented from now
 * on, kept for the next start, and those already loaded without probes counted (`unprobed_rule_pkgs=N` in
 * the probe coverage) and named once in the log. The count; the guard's self-test says `partial` above 0.
 */
function noteRulePackages(names: unknown, dir: string): number {
  try {
    const list = Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string' && name !== '') : [];
    const fresh = list.filter((name) => !rulePackages.has(name));
    if (fresh.length > 0) {
      for (const name of fresh) rulePackages.add(name);
      addProbePackages(fresh);
      // Written only when the set grew, merged with what is on disk (other processes, other apps sharing
      // the temporary folder), through a temporary file and a rename, so a reader never sees half of it.
      // Nothing is ever taken out: a package no rule targets any more stays instrumented.
      const file = rulePackagesFile(dir);
      try {
        if (file !== null) writeWhole(file, JSON.stringify([...new Set([...readRulePackages(dir), ...rulePackages])].sort()));
      } catch {
        // kept for this process only
      }
    }
    const targeted = new Set(list);
    const missed = unprobedPackages((file) => {
      const found = packageFileOf(file);
      return found !== null && targeted.has(found.name) ? found.name : null;
    });
    Object.defineProperty(globalThis, UNPROBED, { value: missed.length, configurable: true });
    const news = missed.filter((name) => !saidUnprobed.has(name));
    if (news.length > 0) {
      for (const name of news) saidUnprobed.add(name);
      console.warn(
        `[patchstack] probes: probe rules target ${news.length} package${news.length === 1 ? '' : 's'} loaded without probes (${news.slice(0, 8).join(', ')}${news.length > 8 ? ', …' : ''}); ` +
          'from the next start they get probes where they load after the guard; for one loaded before it (a static import of an ES module entry), run `npx @patchstack/connect probes instrument` after install',
      );
    }
    return missed.length;
  } catch {
    return 0;
  }
}
