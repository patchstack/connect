// `@patchstack/connect/probes/nitro-runtime`: the Nitro runtime plugin `patchstackProbesNitro()` adds to
// the server build. It runs every request Nitro's h3 app handles as a probe request, on every preset: the
// Node server, serverless functions and edge workers all call the app's `handler` for each request. h3
// awaits the handler and answers what it throws with the error's status, so a probe block becomes a 403.
//
// Edge-safe: it reaches only the probe runtime, which has no static Node imports.
import { runInProbeRequest } from '../protect/probes/runtime.js';
import { startState } from '../protect/probes/start-state.js';

/**
 * How many requests may be the one that builds the guard: its middleware does, on the first request that
 * reaches it, which this handler has begun by then. Bounded for an application without one.
 */
const EARLY_REQUESTS = 100;

const MARK = Symbol.for('@patchstack/connect.nitroProbeRequests');

interface H3EventLike {
  method?: unknown;
  path?: unknown;
  node?: { req?: { method?: unknown; url?: unknown } };
}

interface NitroAppLike {
  h3App?: { handler?: (event: H3EventLike) => unknown };
}

function pathOf(event: H3EventLike): string | null {
  const url = typeof event?.path === 'string' ? event.path : event?.node?.req?.url;
  if (typeof url !== 'string') return null;
  const at = url.search(/[?#]/);
  return (at === -1 ? url : url.slice(0, at)).slice(0, 512);
}

export default function patchstackProbeRequests(nitroApp: NitroAppLike): void {
  const app = nitroApp?.h3App;
  const handler = app?.handler;
  if (!app || typeof handler !== 'function' || (handler as unknown as Record<symbol, unknown>)[MARK]) return;
  let early = EARLY_REQUESTS;
  const wrapped = function (this: unknown, event: H3EventLike) {
    const method = typeof event?.method === 'string' ? event.method : event?.node?.req?.method;
    if (early > 0) early = startState().ready ? 0 : early - 1;
    return runInProbeRequest({ method: typeof method === 'string' ? method : null, path: pathOf(event), awaited: true, early: early > 0 }, () => handler.call(this, event));
  };
  Object.defineProperty(wrapped, MARK, { value: true });
  app.handler = wrapped;
}
