// Requests that reach a Next.js entry without passing Node's HTTP server events.
//
// A hosted function (Vercel's, Netlify's, an AWS adapter) loads a route's compiled entry and calls its
// `handler(req, res)` itself, so the server seam sees no `request` event. The build adds a snippet to each
// entry (`src/probes/next-entry.ts`) that keeps the request and its response in an AsyncLocalStorage for
// what the handler runs. It loads nothing of Connect: the runtime reads that store where a rule matches and
// no probe request is open, and makes one from it then, so a rule that arrives while the request already
// runs (the first request of a function loads the guard) can stop it too.
import { refuseResponse } from './refuse.js';

const ENTRY_REQUESTS = Symbol.for('@patchstack/connect.nextRequests');

/** What the entries of this process keep: `{ requests, byRequest, hold }`, or null where none is loaded. */
export function entryRequests() {
  const found = globalThis[ENTRY_REQUESTS];
  return found && typeof found.requests?.getStore === 'function' ? found : null;
}

/**
 * Call `fn(request, context)` before each entry's handler from now on; the handler waits for a promise it
 * returns. One at a time: the last one set. An entry loaded later finds it. Returns what takes it back.
 */
export function holdEntryRequests(fn) {
  let kept = entryRequests();
  if (kept === null) {
    const { AsyncLocalStorage } = globalThis.process?.getBuiltinModule?.('node:async_hooks') ?? {};
    if (typeof AsyncLocalStorage !== 'function') return () => {};
    // As the snippet makes it (`NEXT_ENTRY_SOURCE`).
    kept = { requests: new AsyncLocalStorage(), byRequest: new WeakMap(), hold: null };
    Object.defineProperty(globalThis, ENTRY_REQUESTS, { value: kept, configurable: true });
  }
  kept.hold = fn;
  return () => {
    if (kept.hold === fn) kept.hold = null;
  };
}

/** The entry request running now, or the one `request` belongs to: `{ request, response, entry }`, or null. */
export function entryRequest(request) {
  const kept = entryRequests();
  return (request === undefined ? kept?.requests.getStore() : kept?.byRequest?.get(request)) ?? null;
}

function pathOf(url) {
  if (typeof url !== 'string') return null;
  const at = url.search(/[?#]/);
  return (at === -1 ? url : url.slice(0, at)).slice(0, 512);
}

/**
 * A Node request as `runInRequest` takes it, for a seam whose caller awaits the handler. `refuse` answers a
 * block on `target`: the response, or an upgrade's socket.
 */
export function nodeRequest(req, target, refuse = refuseResponse) {
  // For `$request.host`, read only when a check asks: the runtime takes the forwarded host only from a
  // peer the application trusts as its proxy.
  const host = () => {
    const headers = req.headers;
    const forwarded = headers?.['x-forwarded-host'];
    return {
      host: typeof headers?.host === 'string' ? headers.host : undefined,
      forwardedHost: typeof forwarded === 'string' ? forwarded : undefined,
      peer: typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : undefined,
    };
  };
  return {
    method: typeof req.method === 'string' ? req.method : null,
    path: pathOf(req.url),
    host,
    inputs: (coordinate) => queryInputs(req.url, coordinate),
    response: target,
    awaited: true,
    onBlock: () => refuse(target),
  };
}

/**
 * The values of a request's query string at a `fromRequest` coordinate (`query`, `get.<name>`), for a
 * request the seam sees before any framework parsed it; null for the body and anything else, which the
 * seam cannot read without consuming it.
 */
function queryInputs(url, coordinate) {
  if (typeof url !== 'string' || typeof coordinate !== 'string') return null;
  const at = url.indexOf('?');
  if (coordinate !== 'query' && !coordinate.startsWith('get.')) return null;
  if (at === -1) return [];
  let params;
  try {
    params = new URLSearchParams(url.slice(at + 1, at + 1 + 65536));
  } catch {
    return null;
  }
  // As many as a `fromRequest` check reads; past that it reads the check as inconclusive.
  if (coordinate === 'query') return [...params.values()].slice(0, 8192);
  const name = coordinate.slice(4);
  return name === '*' ? [...params.values()].slice(0, 8192) : params.getAll(name).slice(0, 8192);
}
