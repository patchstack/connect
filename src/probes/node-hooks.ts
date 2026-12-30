// Dormant probes on Node without a build step: `module.registerHooks` transforms each dependency file as
// Node loads it, for `require` and `import` alike.
//
// The hooks run in the loading thread, before any code of the module runs, so a module's probe globals are
// defined and its names registered before anything can call into it. Plans are cached on disk
// (`plan-cache.ts`), so a restart parses only files that changed.
import { readFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import * as workerThreads from 'node:worker_threads';
import { installProbeRuntime } from '../protect/probes/runtime.js';
import { probesSwitchedOffByEnvironment } from '../protect/probes/switch.js';
import { packageFileOf } from './build.js';
import { fileFilter, patchSiteFilter } from './include.js';
import { cachedPlan, loadTimeCacheDir, openPlanCache } from './plan-cache.js';
import { returnProbesFor } from './advisory-packages.js';
import { NO_COMPILER, isInstrumented, registrationFlags, renderPlan } from './transform.js';

export interface ProbeHookOptions {
  /** Also compile return-value probes in — for every package, or only the listed ones. */
  returnProbes?: boolean | string[];
  /** Directory for the plan cache; `false` turns the cache off. Default `node_modules/.cache/patchstack-probes`. */
  cacheDir?: string | false;
  /**
   * What to instrument: package names, file patterns (`next/dist/server/**`), profiles (`profile:nextjs`),
   * `'*'`; see `include.ts`. Default: every dependency but framework internals.
   */
  include?: string[] | '*';
  /** Package names or file patterns never to instrument, in addition to Connect itself and its compiler. */
  exclude?: string[];
  /** Also instrument trivial functions (see `ProbeTransformOptions.trivialFunctions`). */
  trivialFunctions?: boolean;
  /**
   * Which instrumented files get patch sites (probes that take a patch rule's new parameter values and
   * early returns): every file (`true`), none (`false`), or the package names, file patterns and profiles
   * listed. Default `DEFAULT_PATCH_SITES` (in `include.ts`): the packages with advisories and the frameworks' profiles. The
   * rest get block-only sites, which are smaller and run block and report rules.
   */
  patchSites?: boolean | string[];
  /**
   * Install on Node versions before 24. Node 22's module hooks fail one mixed CommonJS/ESM loading
   * pattern (an ES module requiring CommonJS that in turn requires an ES module), so the default is to
   * skip them there and use a build plugin instead.
   */
  allowBeforeNode24?: boolean;
  /** Emit source maps inline so `--enable-source-maps` reports original columns. */
  sourceMaps?: boolean;
  /** Before Node 24: the off-thread loader module for ES modules. Default: the one shipped beside this file. */
  loader?: string;
}

export interface ProbeHookResult {
  installed: boolean;
  /** The path taken: `hooks` (Node 24 and later) or `compile` (earlier versions). */
  mode?: 'hooks' | 'compile';
  reason?: string;
}

const filters = new WeakMap<ProbeHookOptions, (name: string, rel: string) => boolean>();

let installed: false | 'hooks' | 'compile' = false;

/**
 * Which load-time path this Node version takes: `hooks` (`module.registerHooks`, Node 24 and later),
 * `compile` (CommonJS through the module loader's compile step, ES modules through an off-thread
 * `module.register` loader: Node 22 and 23), or none.
 *
 * Node 22 has `registerHooks`, but while any load hook is registered there, a CommonJS module that
 * requires an ES module fails inside Node (`cjsCache.get(...)` is undefined), whatever the hook returns.
 * So the default there is the `compile` path, which leaves CommonJS loading to Node's own loader.
 * `allowBeforeNode24` takes the `hooks` path anyway.
 */
export function probeHookSupport(options: Pick<ProbeHookOptions, 'allowBeforeNode24'> = {}): ProbeHookResult {
  const major = Number(process.versions.node.split('.')[0]);
  const hasHooks = typeof (nodeModule as { registerHooks?: unknown }).registerHooks === 'function';
  if (hasHooks && (major >= 24 || options.allowBeforeNode24 === true)) return { installed: true, mode: 'hooks' };
  const hasRegister = typeof (nodeModule as { register?: unknown }).register === 'function';
  const compile = (nodeModule as unknown as { Module?: { prototype?: { _compile?: unknown } } }).Module?.prototype?._compile;
  if (hasRegister && typeof compile === 'function') return { installed: true, mode: 'compile' };
  return {
    installed: false,
    reason: 'this Node version has neither module.registerHooks nor module.register; use a build plugin or `patchstack-connect probes instrument`',
  };
}

/** `register` gives the registry the file's probe names; call it only for code that will run. */
type Transform = (file: string, source: string, name: string) => { code: string; esm: boolean; register: () => void } | null;
type Registry = NonNullable<ReturnType<typeof installProbeRuntime>>;

/**
 * The transform both paths share. With a registry, names go to it in this process and the code carries
 * none; without one (the off-thread loader, whose globals are not the application's), each file carries
 * the registry stub and its names.
 */
function createTransform(options: ProbeHookOptions, ps: Registry | null): Transform {
  const cacheDir = options.cacheDir === false ? null : (options.cacheDir ?? loadTimeCacheDir());
  const cache = openPlanCache(cacheDir);
  const returnFor = (name: string) => returnProbesFor(name, options.returnProbes);
  // Load-time hooks serve a Node process and never a bundle: every instrumented file gets patch sites
  // unless the options say otherwise.
  const patches = patchSiteFilter(options.patchSites ?? true);
  let compilerMissing = false;
  return (file, source, name) => {
    // A file `probes instrument` changed on disk carries its probes already, and is read without the compiler.
    if (isInstrumented(source)) return null;
    const located = packageFileOf(file);
    const { plan, missing } = cachedPlan(cache, file, source, {
      returnProbes: returnFor(name),
      trivialFunctions: options.trivialFunctions === true,
      patchSites: located !== null && patches(located.name, located.rel),
    });
    if (missing && !compilerMissing) {
      console.error(`[patchstack] ${NO_COMPILER}`);
      compilerMissing = true;
    }
    if (!plan) return null;
    const found = plan;
    const register = ps
      ? () => ps.r(found.key, found.probes.length, found.prefix, registrationFlags(found), found.probes.map((p) => p.name), found.probes.map((p) => p.fingerprint).join(''))
      : () => {};
    const out = ps
      ? renderPlan(source, plan, { prelude: 'none', sourceMap: options.sourceMaps === true, sourceName: file })
      : renderPlan(source, plan, { prelude: 'inline', names: 'inline', sourceMap: options.sourceMaps === true, sourceName: file });
    if (!out.map) return { code: out.code, esm: plan.esm, register };
    const map = Buffer.from(JSON.stringify(out.map)).toString('base64');
    return { code: `${out.code}\n//# sourceMappingURL=data:application/json;base64,${map}`, esm: plan.esm, register };
  };
}

/** The dependency files the hooks in this thread were handed, instrumented or not. */
const seen = new Set<string>();

/** Whether the load-time hooks in this thread were handed `file` (an absolute path) as it loaded. */
export function seenByProbeHooks(file: string): boolean {
  return seen.has(file);
}

/** The dependency files the hooks in this thread were handed. */
export function seenFiles(): ReadonlySet<string> {
  return seen;
}

/** Every dependency file the load hook in this thread saw load, instrumented or not (ES modules too). */
const loaded = new Set<string>();

export function loadedFiles(): ReadonlySet<string> {
  return loaded;
}

/** Packages the hooks instrument whatever the include says: those the probe rules the guard holds target. */
const rulePackages = new Set<string>();

/** Instrument these packages too, as they load from now on. */
export function addProbePackages(names: Iterable<string>): void {
  const added: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || name === '' || name.startsWith('.') || rulePackages.has(name)) continue;
    rulePackages.add(name);
    added.push(name);
  }
  // Before Node 24, ES modules load in the off-thread loader: it gets them too.
  if (added.length > 0) loaderPort?.postMessage(added);
}

/** Before Node 24: the port to the off-thread loader, in the thread that registered it. */
let loaderPort: import('node:worker_threads').MessagePort | null = null;

/** The dependency a file belongs to, when this run instruments it. */
export function wantedName(file: string, options: ProbeHookOptions): string | null {
  const included = includedName(file, options);
  if (included !== null || rulePackages.size === 0) return included;
  // A package a probe rule targets, unless excluded: Connect itself, its compiler, and the app's exclude.
  const found = packageFileOf(file);
  if (found === null || !rulePackages.has(found.name)) return null;
  let allowed = notExcluded.get(options);
  if (!allowed) notExcluded.set(options, (allowed = fileFilter('*', options.exclude)));
  return allowed(found.name, found.rel) ? found.name : null;
}

const notExcluded = new WeakMap<ProbeHookOptions, (name: string, rel: string) => boolean>();

/** The dependency a file belongs to, when the include and exclude of `options` select it. */
export function includedName(file: string, options: ProbeHookOptions): string | null {
  const found = packageFileOf(file);
  if (found === null || found.name.startsWith('.')) return null;
  let selects = filters.get(options);
  if (!selects) filters.set(options, (selects = fileFilter(options.include, options.exclude)));
  return selects(found.name, found.rel) ? found.name : null;
}

/** Install the load-time transform. Safe to call more than once; only the first call installs. */
export function installProbeHooks(options: ProbeHookOptions = {}): ProbeHookResult {
  if (installed) return { installed: true, mode: installed };
  if (disabledByEnvironment()) return { installed: false, reason: 'PATCHSTACK_PROBES is off' };
  // The off-thread loader imports this module too; it must not install anything there. A worker thread
  // the application starts runs the preload again (it inherits `--import` and NODE_OPTIONS) and gets the
  // in-thread hooks of its own, where Node says which threads are its own (`isInternalThread`).
  const worker = !workerThreads.isMainThread;
  if (worker && (workerThreads as { isInternalThread?: boolean }).isInternalThread !== false) {
    return { installed: false, reason: 'not the main thread' };
  }
  const support = probeHookSupport(options);
  if (!support.installed) return support;
  if (worker && support.mode !== 'hooks') return { installed: false, reason: 'a worker thread before Node 24' };

  const ps = installProbeRuntime();
  if (!ps) return { installed: false, reason: 'the global scope does not accept the probe registry' };
  if (support.mode === 'compile') {
    installCompilePath(options, ps);
    installed = 'compile';
    return support;
  }
  const transform = createTransform(options, ps);

  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      try {
        if (!url.startsWith('file:') || !url.includes('/node_modules/')) return result;
        const format = result.format;
        if (format != null && format !== 'commonjs' && format !== 'module') return result;
        if (format == null && !/\.(c|m)?js$/.test(new URL(url).pathname)) return result;
        const file = fileURLToPath(url);
        loaded.add(file);
        const name = wantedName(file, options);
        if (name === null) return result;
        seen.add(file);
        let source = result.source;
        if (source == null) source = readFileSync(file, 'utf8');
        const text = typeof source === 'string' ? source : Buffer.from(source as Uint8Array).toString('utf8');
        const out = transform(file, text, name);
        if (out === null) return result;
        // `require()` of a `.js` file reports no format here and lets the CommonJS loader decide later; once
        // the source is replaced it must be named. A file with ES module syntax is a module (Node's own
        // syntax detection would say the same); anything else is CommonJS.
        const resolved = format ?? (url.endsWith('.cjs') ? 'commonjs' : url.endsWith('.mjs') || out.esm ? 'module' : 'commonjs');
        out.register();
        return { ...result, format: resolved, source: out.code, shortCircuit: true };
      } catch {
        return result; // fail open: a file the transform cannot handle loads as it is
      }
    },
  });
  // A CommonJS file an ES module entry imports statically is read before the guard runs and compiled after
  // it: the load hook never sees it, the compile step does.
  patchCompile(options, transform, true);
  installed = 'hooks';
  return support;
}

/**
 * Before Node 24: CommonJS files are transformed as Node's own loader compiles them, in this thread, with
 * their names registered here; ES modules through an off-thread loader (this same module, registered with
 * `module.register`), each carrying the registry stub and its names, since that thread's globals are not
 * the application's.
 */
function installCompilePath(options: ProbeHookOptions, ps: Registry): void {
  patchCompile(options, createTransform(options, ps), false);
  try {
    const { returnProbes, cacheDir, include, exclude, trivialFunctions, sourceMaps, patchSites } = options;
    const loader = options.loader ?? new URL('./probes-loader.js', import.meta.url).href;
    // The rule packages known now, and through the port those of rules that arrive later.
    const { port1, port2 } = new workerThreads.MessageChannel();
    port1.unref();
    (nodeModule as unknown as { register: (specifier: string, options: { parentURL: string; data: unknown; transferList: unknown[] }) => void }).register(loader, {
      parentURL: import.meta.url,
      data: { options: { returnProbes, cacheDir, include, exclude, trivialFunctions, sourceMaps, patchSites }, rulePackages: [...rulePackages], port: port2 },
      transferList: [port2],
    });
    loaderPort = port1;
  } catch {
    // No off-thread loader: CommonJS still gets probes; ES modules load as they are.
  }
}

/**
 * Transform CommonJS dependency files as Node's own loader compiles them. With `afterHooks`, only those
 * the load hook was not handed.
 */
function patchCompile(options: ProbeHookOptions, transform: Transform, afterHooks: boolean): void {
  type Compile = (this: unknown, content: string, filename: string, ...rest: unknown[]) => unknown;
  const Module = (nodeModule as unknown as { Module: { prototype: { _compile: Compile } } }).Module;
  const original = Module.prototype._compile;
  Module.prototype._compile = function patchstackProbesCompile(this: unknown, content: string, filename: string, ...rest: unknown[]) {
    let code = content;
    try {
      if (typeof content === 'string' && typeof filename === 'string' && !(afterHooks && seen.has(filename)) && /[\\/]node_modules[\\/]/.test(filename) && /\.(c|m)?js$/.test(filename)) {
        const name = wantedName(filename, options);
        if (name !== null) seen.add(filename);
        const out = name === null ? null : transform(filename, content, name);
        // `require()` of an ES module passes its source here with the format `module` (Node 22.12
        // and later), and Node compiles what it is given as a module. A file with ES module syntax and no
        // such format is Node's to deal with, as it is.
        if (out && (!out.esm || rest[0] === 'module')) {
          out.register();
          code = out.code;
        }
      }
    } catch {
      code = content; // fail open
    }
    return original.call(this, code, filename, ...rest);
  };
}

// ---- the off-thread loader (`module.register`), before Node 24 ----

let loaderTransform: Transform | null = null;
let loaderOptions: ProbeHookOptions = {};

/** Loader thread: receives the options `installCompilePath` registered with. */
export function initialize(data: { options?: ProbeHookOptions; rulePackages?: string[]; port?: import('node:worker_threads').MessagePort } | undefined): void {
  loaderOptions = data?.options ?? {};
  if (Array.isArray(data?.rulePackages)) addProbePackages(data.rulePackages);
  data?.port?.on('message', (names: unknown) => {
    if (Array.isArray(names)) addProbePackages(names as string[]);
  });
  data?.port?.unref();
  loaderTransform = createTransform(loaderOptions, null);
}

/** Loader thread: ES modules in dependencies, transformed to carry their own stub and names. */
export async function load(
  url: string,
  context: unknown,
  nextLoad: (url: string, context: unknown) => Promise<{ format?: string | null; source?: unknown }>,
): Promise<{ format?: string | null; source?: unknown; shortCircuit?: boolean }> {
  const result = await nextLoad(url, context);
  try {
    if (!loaderTransform || result.format !== 'module' || !url.startsWith('file:') || !url.includes('/node_modules/')) return result;
    const file = fileURLToPath(url);
    const name = wantedName(file, loaderOptions);
    if (name === null || result.source == null) return result;
    const text = typeof result.source === 'string' ? result.source : Buffer.from(result.source as Uint8Array).toString('utf8');
    const out = loaderTransform(file, text, name);
    return out ? { ...result, source: out.code, shortCircuit: true } : result;
  } catch {
    return result;
  }
}

function disabledByEnvironment(): boolean {
  return probesSwitchedOffByEnvironment();
}
