// The request seam for a Next.js Node server (`next start`, or a standalone build's `server.js`).
//
// Next.js handles each request in promise continuations and catches what its handlers throw, rendering
// its own 500 page or closing an upgrade socket. So a probe block inside Next.js needs the request to be
// known as a probe request whose handler awaits what it starts (`awaited`), and needs the block itself to
// become the answer: the request is answered 403 the moment a probe blocks, and what Next.js writes
// afterwards is discarded.
//
// The seam wraps the `request` and `upgrade` events of Node's HTTP and HTTPS servers, the only hook
// point every Next.js version and both server entry points share. It must be installed before the
// server receives requests, and the load-time hooks before Next.js loads its server modules, so both go
// in a preload: `node --import @patchstack/connect/probes/next`, or `NODE_OPTIONS` for `next start`.
import * as http from 'node:http';
import * as https from 'node:https';
import { PROBE_BLOCKED_CODE, runInProbeRequest } from '../protect/probes/runtime.js';

const MESSAGE = 'This request has been blocked by Patchstack.';
const BODY = JSON.stringify({ error: MESSAGE, message: MESSAGE });

interface Answerable {
  headersSent?: boolean;
  writableEnded?: boolean;
  statusCode?: number;
  setHeader?(name: string, value: string | number): unknown;
  end(chunk?: unknown): unknown;
  destroy?(): unknown;
  [key: string]: unknown;
}

const answered = new WeakSet<object>();
const seen = new WeakSet<object>();
let installed = false;

/** Answer a blocked request with 403 and discard what the server writes to it afterwards. */
export function refuseRequest(response: Answerable): void {
  if (answered.has(response)) return;
  answered.add(response);
  try {
    if (response.headersSent) {
      // The status has gone out; the only way to stop the rest is to cut the response off.
      response.destroy?.();
      return;
    }
    if (!response.writableEnded) {
      // Nothing the server set before the block goes out with the 403: no cookies, and no caching
      // headers that would let a cache serve the 403 to other clients.
      const names = typeof response.getHeaderNames === 'function' ? (response.getHeaderNames as () => string[])() : [];
      for (const name of names) (response.removeHeader as (name: string) => void)?.(name);
      response.statusCode = 403;
      response.setHeader?.('cache-control', 'no-store');
      response.setHeader?.('content-type', 'application/json');
      response.setHeader?.('content-length', Buffer.byteLength(BODY));
      response.end(BODY);
    }
    const self = function (this: unknown) {
      return this;
    };
    for (const name of ['writeHead', 'setHeader', 'removeHeader', 'appendHeader', 'flushHeaders', 'writeContinue', 'writeEarlyHints']) {
      if (typeof response[name] === 'function') response[name] = self;
    }
    // Callbacks still run, so code that waits for a write or the end goes on.
    const done = (args: unknown[]) => {
      const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
      if (callback) queueMicrotask(callback);
    };
    response.write = (...args: unknown[]) => {
      done(args);
      return true;
    };
    response.end = function (this: unknown, ...args: unknown[]) {
      done(args);
      return this;
    };
  } catch {
    // A response that cannot be written to is left as it is.
  }
}

/** Answer a blocked upgrade on its socket with 403, and close it. */
export function refuseUpgrade(socket: Answerable): void {
  if (answered.has(socket)) return;
  answered.add(socket);
  try {
    if (typeof socket.on === 'function') (socket.on as (event: string, fn: () => void) => void)('error', () => {});
    if (!socket.writableEnded) {
      socket.end(
        `HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(BODY)}\r\n\r\n${BODY}`,
      );
    }
    socket.write = (...args: unknown[]) => {
      const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
      if (callback) queueMicrotask(callback);
      return true;
    };
  } catch {
    // A socket that cannot be written to is left as it is.
  }
}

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
