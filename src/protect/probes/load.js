// Loads the dormant-probe runtime (`runtime.js`: the checks, the patches, the rule validator) only where it
// is used: when instrumented code has loaded, when a guard links probes, or when probe rules arrive. A guard
// that has none of these never evaluates it, and a bundler that follows the dynamic import below keeps it in
// a chunk of its own.
//
// Where the build can load it without waiting, it does so when a caller needs it now (the probe rules a
// guard applies as its module loads): the CommonJS build carries it inline, and the ES module build on Node
// requires the file beside it. Elsewhere — an edge runtime, or a bundle that moved the file — it arrives
// with the dynamic import, and `afterProbeRuntimeLoads` runs what waited for it.
//
// A runtime evaluated by any copy of this package with the same probe contract (the load-time hooks, a build
// plugin's runtime, a second bundle) offers itself on the global scope (`PROVIDED_RUNTIME`), and a runtime
// installed by any copy is on the shared registry: either is used from there without loading anything.
/* global __PATCHSTACK_PROBES_LOAD__ */
import { currentRegistry, PROVIDED_RUNTIME } from './stub.js';

// `{ installProbeRuntime, validateProbeRules }` of the runtime this copy loaded.
let own = null;
// The probe rule validator alone, which a guard holding probe rules loads without the rest of the runtime.
let ownValidator = null;
let validatorLoading = null;
// The namespace of `full.js` once loaded, and the import in flight.
let full = null;
let loading = null;
const waiting = [];

/** The runtime this copy loaded, else one evaluated in this global scope; null where there is none. */
function provided() {
  if (own !== null) return own;
  try {
    const offered = globalThis[PROVIDED_RUNTIME];
    return offered && typeof offered.installProbeRuntime === 'function' && typeof offered.validateProbeRules === 'function' ? offered : null;
  } catch {
    return null;
  }
}

function adopt(namespace) {
  full = namespace;
  own = namespace;
  return namespace;
}

function flush() {
  for (const run of waiting.splice(0)) {
    try {
      run();
    } catch {
      // What waited never changes what the guard does.
    }
  }
}

/**
 * The full probe runtime module, loaded once. Rejects where it cannot be loaded; the next call tries again.
 */
export function loadProbeRuntime() {
  if (full !== null) return Promise.resolve(full);
  loading ??= import('./full.js').then(
    (namespace) => {
      adopt(namespace);
      flush();
      return namespace;
    },
    (error) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/** Load the runtime without waiting, where this build can; null where it cannot. */
function loadNow() {
  if (full !== null) return full;
  try {
    if (typeof __PATCHSTACK_PROBES_LOAD__ !== 'undefined' && __PATCHSTACK_PROBES_LOAD__ === 'require') {
      // eslint-disable-next-line no-undef
      return adopt(require('./full.js'));
    }
    if (typeof __PATCHSTACK_PROBES_LOAD__ !== 'undefined' && __PATCHSTACK_PROBES_LOAD__ === 'node') {
      const module = globalThis.process?.getBuiltinModule?.('node:module');
      if (module && typeof import.meta.url === 'string') return adopt(module.createRequire(import.meta.url)('./protect-probes.js'));
    }
  } catch {
    // Not beside this file (a bundle moved it), or an import of it is under way: it arrives asynchronously.
  }
  return null;
}

/**
 * The installed runtime (the registry object with the runtime on it), or null. With `load`, it is loaded
 * without waiting where the build can, and otherwise starts loading for the next caller; without, only a
 * runtime already loaded or installed is used.
 */
export function probeRuntime({ load = true } = {}) {
  const p = currentRegistry();
  if (p && p.full) return p;
  if (provided() === null && load) {
    if (loadNow() === null) loadProbeRuntime().catch(() => {});
  }
  const runtime = provided();
  if (runtime === null) return null;
  try {
    return runtime.installProbeRuntime();
  } catch {
    return null;
  }
}

/**
 * The probe rule validator alone (`validator.js`, without the rest of the runtime), loaded once. Rejects
 * where it cannot be loaded; the next call tries again.
 */
export function loadProbeRuleValidator() {
  const now = provided()?.validateProbeRules ?? ownValidator;
  if (now) return Promise.resolve(now);
  validatorLoading ??= import('./validator.js').then(
    (namespace) => (ownValidator = namespace.validateHeldProbeRules),
    (error) => {
      validatorLoading = null;
      throw error;
    },
  );
  return validatorLoading;
}

/** The probe rule validator, loading the runtime without waiting where the build can; null where it cannot. */
export function probeRuleValidator() {
  const now = provided()?.validateProbeRules ?? ownValidator;
  if (now) return now;
  loadNow();
  return provided()?.validateProbeRules ?? null;
}

/** Run `fn` once the runtime has loaded: now where it is, otherwise when the import lands. */
export function afterProbeRuntimeLoads(fn) {
  if (provided() !== null) {
    fn();
    return;
  }
  waiting.push(fn);
  loadProbeRuntime().catch(() => {
    // Nothing to run it with: what waited is dropped.
    waiting.length = 0;
  });
}
