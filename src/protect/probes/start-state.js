// Who runs the probe rules in this process, shared by every copy of this package on the global scope: the
// guards that have loaded, are being built or are ready, and the probe rules that started themselves without
// one (`self-start.js`). A guard always takes over.
const STATE = Symbol.for('@patchstack/connect.probeStart');

/** Set on the options of the protection `self-start.js` builds, which is no guard. Internal, so a symbol. */
export const SELF_STARTED = Symbol.for('@patchstack/connect.selfStarted');

/**
 * `{ loaded, building, ready, stop, waiting }`: whether a generated guard's module has loaded, how many protections
 * are being built, whether one was, and what ends the probe rules that started themselves (null where none
 * did); `waiting` ends a starter's wait for a guard. `pending`, there while a guard is being built, resolves once
 * it is: a function's first request waits for it (`next-entry.ts`). A state of its own where the global scope
 * takes no new property.
 */
export function startState() {
  const g = globalThis;
  if (Object.hasOwn(g, STATE)) return g[STATE];
  const state = { loaded: false, building: 0, ready: false, stop: null, waiting: null };
  try {
    Object.defineProperty(g, STATE, { value: state, configurable: true });
  } catch {
    // Frozen: instrumented code could not register there either.
  }
  return state;
}

/** End the probe rules that started themselves, where they did: a guard runs them from here. */
export function endSelfStart() {
  const state = startState();
  const stop = state.stop;
  state.stop = null;
  if (typeof stop === 'function') stop();
}

/** Note a guard being built; call what this returns with whether it was. */
export function noteGuardBuild(options) {
  if (options?.[SELF_STARTED] === true) return () => {};
  const state = startState();
  state.building++;
  let settle;
  const pending = Promise.all([state.pending, new Promise((resolve) => {
    settle = resolve;
  })]);
  state.pending = pending;
  return (built) => {
    state.building--;
    settle();
    if (state.pending === pending) state.pending = null;
    if (!built) return;
    state.ready = true;
    endSelfStart();
  };
}

/** Whether this process is a hosted function: started for a request, frozen between them. */
export const inFunction = () => Boolean(globalThis.process?.env?.VERCEL || globalThis.process?.env?.AWS_LAMBDA_FUNCTION_NAME);

const FUNCTION_GUARDS = Symbol.for('@patchstack/connect.functionGuards');

/**
 * One guard for a Next.js function, whose `instrumentation` file and routes each load a copy of the same guard
 * module: the request would wait for two, one after the other. `build()` where there is none of these options
 * yet, in any copy of this package. Only options of plain data, as a generated guard's are, can be compared.
 */
export async function functionGuard(options, build) {
  const g = globalThis;
  if (!inFunction() || !g[Symbol.for('@patchstack/connect.nextRequests')] || options?.[SELF_STARTED] === true) return build();
  if (Object.entries(options).some(([name, value]) => typeof value === 'function' || (name !== 'rules' && value !== null && typeof value === 'object'))) return build();
  if (!Object.hasOwn(g, FUNCTION_GUARDS)) Object.defineProperty(g, FUNCTION_GUARDS, { value: new Map(), configurable: true });
  const guards = g[FUNCTION_GUARDS];
  const key = JSON.stringify(options);
  if (!guards.has(key)) {
    const forget = () => guards.delete(key);
    guards.set(key, build().then((protection) => {
      const { stop } = protection;
      protection.stop = () => {
        forget();
        return stop();
      };
      return protection;
    }, (error) => {
      forget();
      throw error;
    }));
  }
  return guards.get(key);
}
