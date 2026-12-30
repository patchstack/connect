// Each fetch guard the egress guard installed, and the fetch it wrapped. Never on the wrapper: a property
// would hand the fetch beneath to any code that can read the global fetch. Shared by every copy of this
// package in the process under a global symbol, as the guard's registry is (which already lets code in the
// process release the guard): a second bundle (a route bundle beside the instrumentation one) installs no
// fetch guard of its own over the first one's, and its service calls must still go beneath that guard.
// A module of its own so the guard's other entries (the build-time advisory lookup) share the one map.
const SHARED = Symbol.for('patchstack.connect.unscreened-fetch');
const UNSCREENED = sharedMap();
// The global fetch when this copy loaded, where no guard was over it yet. A guard that keeps its map to
// itself (one from an earlier release of this package) is in no map this copy can read; this copy's calls
// then go through the fetch it found at load.
const AT_LOAD = typeof globalThis.fetch === 'function' && !globalThis.fetch.__patchstackGuarded ? globalThis.fetch : null;

function sharedMap() {
  const existing = globalThis[SHARED];
  if (existing instanceof WeakMap) return existing;
  const created = new WeakMap();
  try {
    Object.defineProperty(globalThis, SHARED, { value: created, configurable: true, writable: false, enumerable: false });
  } catch {
    // A global that takes no property: this copy keeps its own map.
  }
  return created;
}

/** Records that `guarded` wraps `beneath`. */
export function noteUnscreened(guarded, beneath) {
  UNSCREENED.set(guarded, beneath);
}

/**
 * The fetch beneath every fetch guard over `fetch`, or `fetch` itself where none is. Only for the guard's
 * own calls to the service it is configured with; not part of any public entry.
 */
export function unscreenedFetch(fetch) {
  let beneath = fetch;
  while (UNSCREENED.has(beneath)) beneath = UNSCREENED.get(beneath);
  return beneath;
}

// The statuses fetch follows a Location from.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The call to `beneath` with its redirect handed back, and refused: never followed. */
async function withoutRedirects(beneath, input, init) {
  // `manual` rather than `error`: the guard asks for every hop it screens this way, and some edge
  // runtimes take only `follow` or `manual`.
  const response = await Reflect.apply(beneath, globalThis, [input, { ...init, redirect: 'manual' }]);
  const redirected =
    response?.type === 'opaqueredirect' ||
    (REDIRECT_STATUSES.has(response?.status) && response.headers?.get?.('location') != null);
  if (!redirected) return response;
  try {
    await response.body?.cancel();
  } catch {
    /* the answer is refused either way */
  }
  throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
}

/**
 * The fetch the guard's own service calls go through: the global fetch at the time of the call, from
 * beneath any egress guard over it. Beneath a guard a redirect is refused rather than followed
 * unscreened, as the preloaded entry's transport does. Where no guard is installed, the global fetch
 * exactly as before.
 */
export function serviceFetch(input, init) {
  const current = globalThis.fetch;
  let beneath = unscreenedFetch(current);
  if (beneath === current && current?.__patchstackGuarded && AT_LOAD !== null) beneath = AT_LOAD;
  if (beneath === current) return Reflect.apply(current, globalThis, [input, init]);
  return withoutRedirects(beneath, input, init);
}
