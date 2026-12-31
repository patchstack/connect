// Who runs the probe rules in this process, shared by every copy of this package on the global scope: the
// guards that have loaded, are being built or are ready, and the probe rules that started themselves without
// one (`self-start.js`). A guard always takes over.
const STATE = Symbol.for('@patchstack/connect.probeStart');

/** Set on the options of the protection `self-start.js` builds, which is no guard. Internal, so a symbol. */
export const SELF_STARTED = Symbol.for('@patchstack/connect.selfStarted');

/**
 * `{ loaded, building, ready, stop, waiting }`: whether a generated guard's module has loaded, how many protections
 * are being built, whether one was, and what ends the probe rules that started themselves (null where none
 * did); `waiting` ends a starter's wait for a guard. A state of its own where the global scope takes no new property.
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
  return (built) => {
    state.building--;
    if (!built) return;
    state.ready = true;
    endSelfStart();
  };
}
