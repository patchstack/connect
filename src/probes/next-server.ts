// The request seam for a Next.js Node server (`next start`, or a standalone build's `server.js`).
//
// Next.js handles each request in promise continuations and catches what its handlers throw, rendering
// its own 500 page or closing an upgrade socket. So a probe block inside Next.js needs the request to be
// known as a probe request whose handler awaits what it starts (`awaited`), and needs the block itself to
// become the answer: the request is answered 403 the moment a probe blocks, and what Next.js writes
// afterwards is discarded.
//
// The seam wraps the `request` and `upgrade` events of Node's HTTP and HTTPS servers, the only hook
// point every Next.js version and both server entry points share. It patches the servers' prototype
// `emit`, which a server created earlier also uses, so it can be installed from `instrumentation.ts`
// (`@patchstack/connect/probes/next-server`), after Next.js has opened its server, as well as from a
// preload (`@patchstack/connect/probes/next`).
import * as http from 'node:http';
import * as https from 'node:https';
import { PROBE_BLOCKED_CODE, runInProbeRequest } from '../protect/probes/runtime.js';
import { refuseResponse as refuseRequest, refuseUpgrade } from '../protect/probes/refuse.js';

export { refuseRequest, refuseUpgrade };

const seen = new WeakSet<object>();
let installed = false;

type Answerable = object;

function pathOf(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const at = url.search(/[?#]/);
  return at === -1 ? url : url.slice(0, at);
}

function wrap(proto: { emit: (...args: unknown[]) => boolean }): void {
  const own = proto.emit;
  if ((own as { patchstackProbes?: boolean }).patchstackProbes) return;
  const emit = function (this: unknown, type: unknown, req: unknown, target: unknown, ...rest: unknown[]): boolean {
    if ((type !== 'request' && type !== 'upgrade') || !req || typeof req !== 'object' || !target || typeof target !== 'object') {
      return own.call(this, type, req, target, ...rest);
    }
    // HTTPS servers share the HTTP server's prototype on some Node versions: one wrapper per request.
    if (seen.has(req)) return own.call(this, type, req, target, ...rest);
    seen.add(req);
    const refuse = type === 'upgrade' ? refuseUpgrade : refuseRequest;
    const answerable = target as Answerable;
    const incoming = req as { method?: unknown; url?: unknown };
    const request = {
      method: typeof incoming.method === 'string' ? incoming.method : null,
      path: pathOf(incoming.url),
      response: target,
      awaited: true,
      onBlock: () => refuse(answerable),
    };
    try {
      return runInProbeRequest(request, () => own.call(this, type, req, target, ...rest));
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== PROBE_BLOCKED_CODE) throw error;
      refuse(answerable);
      return true;
    }
  };
  Object.defineProperty(emit, 'patchstackProbes', { value: true });
  Object.defineProperty(proto, 'emit', { value: emit, writable: true, configurable: true });
}

/**
 * Install the seam on Node's HTTP and HTTPS servers. Safe to call more than once. Every request and
 * upgrade those servers receive afterwards runs as a probe request.
 */
export function installNextServerSeam(): boolean {
  if (installed) return true;
  installed = true;
  wrap(http.Server.prototype as unknown as { emit: (...args: unknown[]) => boolean });
  wrap(https.Server.prototype as unknown as { emit: (...args: unknown[]) => boolean });
  return true;
}
