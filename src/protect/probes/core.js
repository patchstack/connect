// The parts of the dormant-probe runtime the protect runtime reads on every load: what a blocking probe
// throws, whether instrumented code has loaded, and whether probes are switched off. Everything else — the
// checks, the patches, the rule validator — is in `runtime.js`, which `load.js` loads only when instrumented
// code or probe rules call for it. No imports beyond the registry stub and the switch: this module is part of
// every protect bundle, on edge runtimes too.
import { currentRegistry } from './stub.js';
import { probesSwitchedOffByEnvironment } from './switch.js';

export const PROBE_BLOCKED_CODE = 'PATCHSTACK_PROBE_BLOCKED';

/** File name of the probe map a build writes next to its output. */
export const PROBE_MAP_FILE = 'patchstack-probes.json';

/**
 * What a blocking probe throws. Express, Koa, Fastify and most frameworks turn `status`/`statusCode` into
 * the response status, so a blocked call becomes a 403 rather than a 500. Inside an async function it is a
 * rejection; inside a generator it is thrown from the first `next()`.
 *
 * Its message, its stack and every enumerable field are safe to show a client: frameworks that honour
 * `expose` send them, and development error pages print the stack. So the stack holds the message only,
 * with no frames: a frame would name the dependency and the absolute path it was installed at. The rule
 * and the probe are kept in non-enumerable fields, for the application's own logs.
 */
export class ProbeBlockedError extends Error {
  constructor(ruleId, probe) {
    super('Blocked by Patchstack');
    this.name = 'ProbeBlockedError';
    Object.defineProperty(this, 'stack', { value: 'ProbeBlockedError: Blocked by Patchstack', writable: true, configurable: true, enumerable: false });
    this.code = PROBE_BLOCKED_CODE;
    this.status = 403;
    this.statusCode = 403;
    this.expose = true;
    Object.defineProperty(this, 'ruleId', { value: ruleId, enumerable: false, configurable: true });
    Object.defineProperty(this, 'probe', { value: probe, enumerable: false, configurable: true });
  }
}

/** Whether `PATCHSTACK_PROBES` switches probes off in this process. */
export function probesSwitchedOff() {
  return probesSwitchedOffByEnvironment();
}

/**
 * Whether instrumented code has registered in this global scope, switched off or not: a build plugin, the
 * load-time hooks or files instrumented on disk registered at least one module. Reads the registry without
 * creating it.
 */
export function instrumentedCodeRegistered() {
  try {
    const p = currentRegistry();
    return Boolean(p && Array.isArray(p.m) && p.m.some((entry) => Array.isArray(entry) && entry[3] !== -1 && !isProbeCanary(entry[2])));
  } catch {
    return false;
  }
}

/**
 * Whether the probe self-test's canary has registered with a probe: the app instruments its dependencies
 * (a build plugin, the load-time hooks, `probes instrument`), whether or not any of them has loaded yet.
 * Reads the registry without creating it.
 */
export function probeCanaryRegistered() {
  try {
    const p = currentRegistry();
    return Boolean(p && Array.isArray(p.m) && p.m.some((entry) => Array.isArray(entry) && entry[3] !== -1 && isProbeCanary(entry[2])));
  } catch {
    return false;
  }
}

/**
 * Whether a registration's prefix (`name@version:file:`) is the probe self-test's canary: Connect's own
 * file, which counts as no instrumented module and takes no probe rule.
 */
export function isProbeCanary(prefix) {
  return typeof prefix === 'string' && prefix.startsWith('@patchstack/connect@') && prefix.endsWith(':dist/probe-canary.cjs:');
}

/**
 * Whether instrumented code has loaded in this global scope and probes are not switched off. Reads the
 * registry without creating it.
 */
export function instrumentedCodePresent() {
  try {
    return !probesSwitchedOff() && instrumentedCodeRegistered();
  } catch {
    return false;
  }
}

// Node's own type test, where the platform has it: a Proxy is never read through a built-in getter or
// tested for a brand, since the getter or the test could reach its traps.
const IS_PROXY = (() => {
  try {
    const test = globalThis.process?.getBuiltinModule?.('node:util')?.types?.isProxy;
    return typeof test === 'function' ? test : null;
  } catch {
    return null;
  }
})();

/** Whether `v` is a Proxy, where the platform can tell; false where it cannot. */
export const isProxyValue = (v) => IS_PROXY !== null && IS_PROXY(v);

/** Whether this platform can tell a Proxy: where it cannot, `isProxyValue` is always false. */
export const proxiesTold = IS_PROXY !== null;
