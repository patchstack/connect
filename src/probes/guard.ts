// The load-time hooks a generated Node guard installs as it loads (`startGuardProbeRules`, which requires
// the `probes-guard.cjs` build of this file from beside the protect build), for the dependencies the server
// loads after the guard.
//
// A server started with plain `node server.js` gets its dependencies' probes here even where no install or
// build script ran (`npm ci --ignore-scripts`, a platform's own build or install command, a Docker stage
// that copies node_modules). What it instruments is what `protect` wrote into the app's scripts (the
// `probes instrument` step's `--include`, read from the package.json in the working directory), else what
// `protect` would write for a Node server: every production dependency, the packages with advisories and
// the profiles of the frameworks among the dependencies. `PATCHSTACK_PROBES=0` switches it off, as does
// the opt-out `protect --no-probes` and `--remove-probes` record in `.patchstackrc.json`, and
// `PATCHSTACK_PROBES_INCLUDE` / `_EXCLUDE` or `.patchstackrc.json` override the rest.
//
// Only what loads after the guard gets probes this way: in a CommonJS entry that is every later `require`;
// in an ES module entry, the packages its sibling imports load lazily or require from CommonJS (Node links
// an entry's static imports before the guard runs). Once the entry has run, the packages that loaded
// before the hooks and carry no probes are counted (`preloaded=N` in the probe coverage) and named in one
// line of the log. Files `probes instrument` already changed on disk are left as they are. Never throws: a
// server starts whatever happens here.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installProbeHooks, seenByProbeHooks, wantedName, type ProbeHookOptions, type ProbeHookResult } from './node-hooks.js';
import { probeSettings } from './settings.js';
import { isInstrumented } from './transform.js';
import { NAMES_INSTRUMENT, STEP_SCRIPTS } from './workspace.js';

const CANARY = Symbol.for('@patchstack/connect.probeCanary');
const PRELOADED = Symbol.for('@patchstack/connect.probesPreloaded');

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

/** Install the hooks for the app in `dir`; what happened, or null where they do not apply (Bun, Deno). */
export function installGuardProbeHooks(dir: string = process.cwd()): ProbeHookResult | null {
  // Node's module hooks only: Bun and Deno load modules their own way.
  if (process.versions.bun !== undefined || process.versions.deno !== undefined) return null;
  const settings = probeSettings(process.env, dir);
  // `protect --no-probes` or `--remove-probes` recorded the opt-out.
  if (!settings.enabled) return null;
  const options: ProbeHookOptions = {
    include: settings.include ?? instrumentStepInclude(dir) ?? defaultInclude(dir),
    exclude: settings.exclude,
    returnProbes: settings.returnProbes,
    patchSites: settings.patchSites,
  };
  const result = installProbeHooks(options);
  if (!result.installed) return result;
  freshCanary();
  const later = setImmediate(() => reportPreloaded(options));
  later.unref?.();
  return result;
}

/**
 * The self-test's canary, loaded again through the hooks where the copy Connect loaded with its guard
 * carries no probe (no `probes instrument` ran): the self-test then calls this one.
 */
function freshCanary(): void {
  try {
    const file = fileURLToPath(new URL('./probe-canary.cjs', import.meta.url));
    if (!existsSync(file) || isInstrumented(readFileSync(file, 'utf8'))) return;
    const load = createRequire(file);
    delete load.cache[file];
    const fn = (load(file) as { patchstackProbeCanary?: unknown }).patchstackProbeCanary;
    if (typeof fn === 'function') Object.defineProperty(globalThis, CANARY, { value: fn, configurable: true });
  } catch {
    // The self-test calls the canary Connect loaded.
  }
}

/** The package an instrumented module's probe prefix (`name@version:file:`) names. */
function prefixPackage(prefix: unknown): string | null {
  if (typeof prefix !== 'string') return null;
  const id = prefix.slice(0, prefix.indexOf(':'));
  const at = id.lastIndexOf('@');
  return at > 0 ? id.slice(0, at) : null;
}

/** The packages the entry file (an ES module) imports by a static `import`. */
function entryImports(): string[] {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || !/\.(?:m?js|m?ts)$/.test(entry)) return [];
  let source: string;
  try {
    source = readFileSync(entry, 'utf8');
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const found of source.matchAll(/^\s*import\s+(?:[^'";]*?\sfrom\s*)?["']([^"'./][^"']*)["']/gm)) {
    const spec = found[1]!;
    if (spec.startsWith('node:')) continue;
    const parts = spec.split('/');
    names.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!);
  }
  return [...names];
}

/**
 * The packages loaded before the hooks went in that carry no probes: files in the CommonJS cache the hooks
 * were never handed, and packages the entry imports statically, less every package with an instrumented
 * module in the registry. Counted for the probe coverage, and named once in the log.
 */
function reportPreloaded(options: ProbeHookOptions): void {
  try {
    const registry = (globalThis as { __patchstack_probes?: { m?: unknown[] } }).__patchstack_probes;
    const covered = new Set((registry?.m ?? []).map((entry) => prefixPackage(Array.isArray(entry) ? entry[2] : null)));
    const loaded = new Set<string>();
    const cache = createRequire(join(process.cwd(), 'noop.js')).cache;
    for (const file of Object.keys(cache)) {
      if (!/[\\/]node_modules[\\/]/.test(file) || !/\.(?:c|m)?js$/.test(file) || seenByProbeHooks(file)) continue;
      const name = wantedName(file, options);
      if (name !== null) loaded.add(name);
    }
    for (const name of entryImports()) {
      if (wantedName(join(dirname(process.argv[1]!), 'node_modules', name, 'index.js'), options) !== null) loaded.add(name);
    }
    const missed = [...loaded].filter((name) => !covered.has(name)).sort();
    Object.defineProperty(globalThis, PRELOADED, { value: missed.length, configurable: true });
    if (missed.length === 0) return;
    const shown = missed.slice(0, 8).join(', ') + (missed.length > 8 ? ', …' : '');
    console.warn(
      `[patchstack] probes: ${missed.length} package${missed.length === 1 ? '' : 's'} loaded before the guard (${shown}) ${missed.length === 1 ? 'has' : 'have'} no probes; ` +
        'run `npx @patchstack/connect probes instrument` after install, or start with `node --import @patchstack/connect/probes/register`',
    );
  } catch {
    // Nothing counted.
  }
}
