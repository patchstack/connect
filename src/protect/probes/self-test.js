// The probe self-test: whether the dormant probes in this process can fire.
//
// The canary (`@patchstack/connect/probe-canary`, `src/protect/probe-canary.cjs`) is instrumented wherever dependencies are, and nothing else of
// Connect is. Called once with a known value while an observer sits on its entry probe, it gives one of:
//   - `working`: the canary carries a probe and the observer saw the call;
//   - `partial` (recorded by the guard, never returned here): working, but the guard's load-time hooks
//     counted packages that loaded before them and carry no probes;
//   - `not_instrumented`: the canary as loaded carries no probe, so neither, most likely, does the rest of
//     the app's dependency code on this path (no `probes instrument`, no build plugin, no load-time hooks);
//   - `hooks_missing`: the canary carries a probe, but its probe global was never defined (the registry
//     could not install in this global scope) or the observer did not see the call: probes cannot fire.
// The observer is in place only for that call and answers nothing, so the call returns what it would.
// The canary has no probe rule of its own, and the result is kept for the process.
import canaryModule from '@patchstack/connect/probe-canary';
import { probesSwitchedOff } from './core.js';
import { currentRegistry } from './stub.js';

const RESULT = Symbol.for('@patchstack/connect.probeSelfTest');
const TOKEN = 'patchstack-probe-self-test';
// The entry probe of an instrumented function reads its flag as `typeof $ps<key><k>=="function"`, which a
// bundler may space out or a minifier turn round.
const ENTRY_FLAG = /typeof\s+(\$ps[A-Za-z0-9_$]+)\s*===?\s*["']function["']|["']function["']\s*===?\s*typeof\s+(\$ps[A-Za-z0-9_$]+)/;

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
