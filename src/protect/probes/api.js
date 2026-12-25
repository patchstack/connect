// The probe runtime's own functions as `@patchstack/connect/protect` exports them, without loading the
// runtime into every guard (see `load.js`). Each uses the runtime where it is loaded or can be loaded
// without waiting. Where it cannot be yet (an edge runtime before the import has landed), the calls that
// change the probes are applied in order once it has loaded, and the ones that read answer as with no
// runtime: no status, no probes, and a request run as it is.

import { afterProbeRuntimeLoads, probeRuntime } from './load.js';

const unavailable = () => ({ active: [], pending: [], rejected: [], unsupported: [] });

/** The installed runtime (the registry object), or null where it is not available yet. */
export function installProbeRuntime() {
  return probeRuntime();
}

function change(apply, empty) {
  const ps = probeRuntime();
  if (ps) return apply(ps);
  afterProbeRuntimeLoads(() => {
    const loaded = probeRuntime({ load: false });
    if (loaded) apply(loaded);
  });
  return empty;
}

/** Replace the active probe rules. Rules whose package has not loaded yet stay pending until it does. */
export function activateProbeRules(rules, options) {
  return change((ps) => ps.activate(rules, options), unavailable());
}

/** Switch every probe off. */
export function deactivateProbeRules(options) {
  return change((ps) => ps.deactivate(options), unavailable());
}

/** Counts, active rules and hit statistics. */
export function probeStatus() {
  return probeRuntime()?.status() ?? null;
}

/**
 * Where violations are reported (`report(event)`), where evaluation errors go (`onError`), whether blocking
 * is held back so every rule only reports (`forceMonitor`), whether a block may happen outside a request
 * (`blockOutsideRequests`), and a build's probe map (`manifest`).
 */
export function configureProbes(options) {
  change((ps) => ps.configure(options), undefined);
}

/**
 * Run `fn` as part of a request, so a blocking probe rule may throw inside it. Loads nothing: where no
 * runtime is installed, no probe rule is active, and `fn` runs as it is.
 */
export function runInProbeRequest(request, fn, ...args) {
  const ps = probeRuntime({ load: false });
  return ps ? ps.runInRequest(request, fn, ...args) : fn(...args);
}

/** Probe IDs containing `text`, or carrying `text` as their fingerprint. For finding a rule's target. */
export function findProbes(text, limit) {
  return probeRuntime()?.find(text, limit) ?? [];
}
