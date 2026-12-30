// Runs a function in the async context this module loaded in, where the runtime can capture one.
//
// The guard's own calls to its service (detections, rule refreshes) can start from inside a framework's
// render, and inherit that render's context. Next.js hands a fetch made inside a prerender (a cached page it
// regenerates) a promise that never settles. Run from the context of the module's load instead, they are
// outside any one render. Node has the capture where a framework put `AsyncLocalStorage` on the global, as
// Next.js does; elsewhere the function runs in the caller's context.
const AT_LOAD = capture();

function capture() {
  try {
    const snapshot = globalThis.AsyncLocalStorage?.snapshot?.();
    if (typeof snapshot === 'function') return snapshot;
  } catch {
    // Runs in the caller's context.
  }
  return null;
}

/** `fn()`, in the context this module loaded in where there is one. */
export function outsideRender(fn) {
  return AT_LOAD ? AT_LOAD(fn) : fn();
}
