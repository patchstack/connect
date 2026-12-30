// The probe self-test: whether the dormant probes in this process can fire.
//
// The canary (`@patchstack/connect/probe-canary`, `src/protect/probe-canary.cjs`) is instrumented wherever dependencies are, and nothing else of
// Connect is. Called once with a known value while an observer sits on its entry probe, it gives one of:
//   - `working`: the canary carries a probe and the observer saw the call;
//   - `partial` (recorded by the guard, never returned here): working, but the guard's load-time hooks
//     counted packages that loaded before them and carry no probes, or the start entry is a bundle of
//     dependency code with no probe in it, or may be one (`uninstrumentedEntryBundle`);
//   - `not_instrumented`: the canary as loaded carries no probe, so neither, most likely, does the rest of
//     the app's dependency code on this path (no `probes instrument`, no build plugin, no load-time hooks);
//   - `hooks_missing`: the canary carries a probe, but its probe global was never defined (the registry
//     could not install in this global scope) or the observer did not see the call: probes cannot fire.
// The observer is in place only for that call and answers nothing, so the call returns what it would.
// The canary has no probe rule of its own, and the result is kept for the process.
import canaryModule from '@patchstack/connect/probe-canary';
import { probesSwitchedOff } from './core.js';
import { dependencyImports, entryFiles, narrowedBuild, narrowStep, notedPackages } from './entry-files.js';
import { currentRegistry } from './stub.js';

const RESULT = Symbol.for('@patchstack/connect.probeSelfTest');
const TOKEN = 'patchstack-probe-self-test';
// The entry probe of an instrumented function reads its flag as `typeof $ps<key><k>=="function"`, which a
// bundler may space out or a minifier turn round, and quote with backticks (webpack's and rolldown's).
const ENTRY_FLAG = /typeof\s+(\$ps[A-Za-z0-9_$]+)\s*===?\s*["'`]function["'`]|["'`]function["'`]\s*===?\s*typeof\s+(\$ps[A-Za-z0-9_$]+)/;

/**
 * The canary the self-test calls: the one this copy of Connect loaded, or the copy the guard's load-time
 * hooks loaded again through them where that one carries no probe (`src/probes/guard.ts`).
 */
export function canaryFunction() {
  const hooked = globalThis[Symbol.for('@patchstack/connect.probeCanary')];
  if (typeof hooked === 'function') return hooked;
  const fn = canaryModule?.patchstackProbeCanary ?? canaryModule?.default?.patchstackProbeCanary;
  return typeof fn === 'function' ? fn : null;
}

/**
 * Run the self-test on `fn` (the canary by default). Null where probes are switched off or there is no
 * canary to call. Never throws.
 */
export function probeSelfTest(fn = canaryFunction()) {
  if (probesSwitchedOff() || typeof fn !== 'function') return null;
  let source;
  try {
    source = Function.prototype.toString.call(fn);
  } catch {
    return null;
  }
  const found = ENTRY_FLAG.exec(source);
  const flag = found?.[1] ?? found?.[2];
  if (!flag) return 'not_instrumented';
  const g = globalThis;
  if (currentRegistry() === null || !Object.hasOwn(g, flag)) return 'hooks_missing';
  let fired = false;
  const seen = (first) => {
    if (first === TOKEN) fired = true;
    return undefined;
  };
  // Every shape a site calls its hook in: block-only `(this, ...args)` or `.a(this, arguments)`, patch
  // sites `.p(site, this, ...args)` or `.q(site, this, arguments)`, and a return probe's `.r`.
  const observer = function patchstackProbeObserver(_self, first) {
    return seen(first);
  };
  observer.a = (_self, args) => seen(args?.[0]);
  observer.p = (_site, _self, first) => seen(first);
  observer.q = (_site, _self, args) => seen(args?.[0]);
  observer.r = (value) => value;
  const before = g[flag];
  try {
    g[flag] = observer;
    fn(TOKEN);
  } catch {
    return 'hooks_missing';
  } finally {
    try {
      g[flag] = before;
    } catch {
      // A flag that took the observer takes its value back.
    }
  }
  return fired ? 'working' : 'hooks_missing';
}

/** Size from which a start entry outside node_modules is taken for a bundle of dependency code. */
const BUNDLE_SIZE = 128 * 1024;
/** esbuild's note on an inlined dependency file. */
const FILE_NOTES = /\/\/ node_modules\//;
/**
 * webpack's quoted `./node_modules/….js` module ids, read only in webpack's output: an app names such paths
 * too. A path into a tool's cache folder is no module id: Next.js writes its config, with Connect's
 * Turbopack stub alias in `node_modules/.cache`, into its standalone `server.js`.
 */
const MODULE_IDS = /["'(\s]\.\/node_modules\/(?!\.cache\/)[^"'\s]+\.[cm]?js["']/;
const bundleNotes = (text) => FILE_NOTES.test(text) || (text.includes('__webpack_') && MODULE_IDS.test(text));

/** Whether a dependency's code registered probes in this process: anything but the canary. */
function dependencyProbes() {
  return (currentRegistry()?.m ?? []).some((module) => !String(module?.[2]).startsWith('@patchstack/connect@'));
}

/** The nearest package.json above `from` that lists dependencies (a build output can hold one that does not), and its folder. */
function appManifest(fs, path, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (manifest?.dependencies || manifest?.devDependencies) return { root: dir, manifest };
    } catch {
      // None here, or not one to read.
    }
    if (dir === path.dirname(dir)) return { root: from, manifest: null };
  }
}

/**
 * The start entry (`node <file>`), or a file it loads (`entryFiles`), where that is a bundle of dependency
 * code with no probe: one whose bundler's notes place dependency code in it, whatever the others carry
 * (each can be a build of its own), or, where none of them carries a probe, a file outside node_modules with a bundler's notes on the
 * dependency files it inlines, or of at least `BUNDLE_SIZE` (only where no
 * dependency registered a probe either, for one the entry loads or an entry that is plainly source and
 * imports a dependency, as an app can have a large file of its own). The canary loads from
 * node_modules, so it can pass while the code that serves requests runs from such a bundle without probes.
 * The start entry too where nothing tells whether it is one (`unseen`): no file it runs carries a probe or
 * imports a dependency, and no dependency registered one.
 * `{ file, unseen }`, or null (on Node without `process.getBuiltinModule`, too). Reads each file once; never throws.
 */
export function uninstrumentedEntryBundle() {
  try {
    const proc = globalThis.process;
    const entry = proc?.argv?.[1];
    if (typeof entry !== 'string' || typeof proc?.getBuiltinModule !== 'function') return null;
    const fs = proc.getBuiltinModule('node:fs');
    const file = fs.realpathSync(entry);
    if (/[\\/]node_modules[\\/]/.test(file)) return null;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024 * 1024) return null;
    const path = proc.getBuiltinModule('node:path');
    const app = appManifest(fs, path, path.dirname(file));
    const imports = dependencyImports(path, proc.getBuiltinModule('node:module').isBuiltin, app.root, app.manifest);
    const narrow = narrowStep(app.manifest);
    let bundle = null;
    let probed = false;
    let bare = null;
    for (const part of entryFiles(fs, path, file, proc.env?.NODE_ENV)) {
      if (ENTRY_FLAG.test(part.text)) {
        probed = true;
        continue;
      }
      if (bare === null && !narrow && notedPackages(part.text).length > 0 && !narrowedBuild(fs, path, part.file)) bare = part.file;
      if (probed) continue;
      imports.add(part);
      if (bundle === null && (bundleNotes(part.text) || (part.size >= BUNDLE_SIZE && !(dependencyProbes() && (!part.entry || imports.written()))))) bundle = part.file;
    }
    if (probed || bare !== null) return bare === null ? null : { file: bare, unseen: false };
    if (bundle !== null) return { file: bundle, unseen: false };
    return /\.[cm]?js$/.test(file) && imports.unseen() && !dependencyProbes() ? { file, unseen: true } : null;
  } catch {
    return null;
  }
}

/** The self-test result this process recorded, or null before one ran. */
export function recordedSelfTest() {
  const found = globalThis[RESULT];
  return typeof found === 'string' ? found : null;
}

/** Record the result once for the process; true when this call recorded it. */
export function recordSelfTest(result) {
  if (result === null || recordedSelfTest() !== null) return false;
  try {
    Object.defineProperty(globalThis, RESULT, { value: result, configurable: true });
  } catch {
    return false;
  }
  return true;
}

/**
 * Where the self-test said `working` and the guard finds packages without probes afterwards (a probe rule
 * that arrived for a package already loaded): `partial` from now on, said once in the log.
 */
export function partialSelfTest(note) {
  if (recordedSelfTest() !== 'working') return false;
  try {
    Object.defineProperty(globalThis, RESULT, { value: 'partial', configurable: true });
  } catch {
    return false;
  }
  console.info(`[patchstack] probe self-test: partial (${note})`);
  return true;
}
