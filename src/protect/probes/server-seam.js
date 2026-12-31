// The request seam for any Node HTTP server: Express, Koa, Fastify, NestJS, Hono's and h3's Node
// adapters, React Router's server, Next.js, and WebSocket servers that share one.
//
// It wraps the `request` and `upgrade` events of Node's HTTP and HTTPS servers, so everything a server
// does synchronously for a request — routing, header and query parsing, content-type lookup, an upgrade
// listener — and every promise continuation it starts runs as a probe request. A block there is answered
// with 403 at once, and what the server writes to that request afterwards is discarded; a block the
// server does not catch (Fastify's router, ws's `upgrade` listener) is caught here and never ends the
// process.
//
// Request bodies arrive later, in the request stream's `data` and `end` events, which run in the socket's
// context rather than the request's. The seam runs those events inside the request too, so a body parser
// (body-parser, busboy and multer) that a probe blocks also answers 403; a throw nothing in the listener
// catches is caught here, and that listener stops for this request.
//
// A body parser that the request is piped into (busboy, and through it multer and express-fileupload)
// emits its own events later, in callbacks it schedules itself (`finish` and `close` after the request's
// `end`). The seam binds such a stream to the request when the request is piped into it: its events run
// inside the request, as the request's own body events do, and a block in one of its listeners answers
// 403 and stops that listener for this request.
//
// It patches the servers' prototype `emit`, which a server created earlier also uses: it may be installed
// at any time, from a preload, from `instrumentation.ts`, or from application code. No static Node
// imports: this module is part of the protect runtime graph, which also runs on edge runtimes, and it is
// given Node's modules or takes them from `process.getBuiltinModule`.
import { installProbeRuntime, PROBE_BLOCKED_CODE } from './runtime.js';
import { refuseResponse, refuseUpgrade } from './refuse.js';
import { followRequest, stopFollowing } from './request-steps.js';

const MARK = Symbol.for('@patchstack/connect.probeServerSeam');
const BODY_EVENTS = new Set(['data', 'end', 'readable']);

const isBlock = (error) => error !== null && typeof error === 'object' && error.code === PROBE_BLOCKED_CODE;

function pathOf(url) {
  if (typeof url !== 'string') return null;
  const at = url.search(/[?#]/);
  return (at === -1 ? url : url.slice(0, at)).slice(0, 512);
}

/**
 * Node's `process`, read through `globalThis`: edge bundlers (Next.js middleware) warn on `process.<name>`
 * for names edge runtimes lack, and every use here is guarded by a check that the name is there.
 */
function nodeProcess() {
  return globalThis.process;
}

function builtin(name) {
  try {
    return typeof process !== 'undefined' && typeof nodeProcess().getBuiltinModule === 'function'
      ? nodeProcess().getBuiltinModule(name) ?? null
      : null;
  } catch {
    return null;
  }
}

/** One seam per global scope, whichever copy of this module installs it. */
function seamState() {
  const g = globalThis;
  if (!Object.prototype.hasOwnProperty.call(g, MARK)) {
    Object.defineProperty(g, MARK, { value: { frames: new WeakMap(), seen: new WeakSet(), wrapped: new WeakSet(), bodies: new WeakMap() }, configurable: true });
  }
  // A seam an earlier copy of this module set up may lack what later copies keep.
  if (!(g[MARK].bodies instanceof WeakMap)) g[MARK].bodies = new WeakMap();
  return g[MARK];
}

function wrapServer(proto, seam) {
  if (!proto || typeof proto.emit !== 'function' || seam.wrapped.has(proto)) return;
  const own = proto.emit;
  if (own[MARK]) return;
  // Arguments are passed on as they came: an event with fewer gets no added `undefined`s.
  const emit = function (type, ...args) {
    const [req, target] = args;
    if ((type !== 'request' && type !== 'upgrade') || !req || typeof req !== 'object' || !target || typeof target !== 'object') {
      return own.call(this, type, ...args);
    }
    // A server whose prototype chain holds two wrapped `emit`s (a subclass of a wrapped server) runs one
    // probe request per request.
    if (seam.seen.has(req)) return own.call(this, type, ...args);
    seam.seen.add(req);
    const ps = installProbeRuntime();
    if (!ps) return own.call(this, type, ...args);
    const refuse = type === 'upgrade' ? refuseUpgrade : refuseResponse;
    // For `$request.host`, read only when a check asks: the runtime takes the forwarded host only from a
    // peer the application trusts as its proxy.
    const hostOf = () => {
      const headers = req.headers;
      const forwarded = headers?.['x-forwarded-host'];
      return {
        host: typeof headers?.host === 'string' ? headers.host : undefined,
        forwardedHost: typeof forwarded === 'string' ? forwarded : undefined,
        peer: typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : undefined,
      };
    };
    const request = {
      method: typeof req.method === 'string' ? req.method : null,
      path: pathOf(req.url),
      host: hostOf,
      inputs: (coordinate) => queryInputs(req.url, coordinate),
      response: target,
      awaited: true,
      onBlock: () => refuse(target),
    };
    try {
      return ps.runInRequest(request, () => {
        const frame = typeof ps.requestFrame === 'function' ? ps.requestFrame() : null;
        if (frame === null) {
          stopFollowing();
          return own.call(this, type, ...args);
        }
        seam.frames.set(req, frame);
        followRequest(ps, req);
        const result = own.call(this, type, ...args);
        followRequest(ps, req);
        return result;
      });
    } catch (error) {
      if (!isBlock(error)) throw error;
      refuse(target);
      return true;
    }
  };
  Object.defineProperty(emit, MARK, { value: true });
  Object.defineProperty(proto, 'emit', { value: emit, writable: true, configurable: true });
  seam.wrapped.add(proto);
}

/** Run one event of a stream that belongs to a request's body inside that request. */
function resumed(frame, emitter, inherited, type, args) {
  const ps = installProbeRuntime();
  if (!ps || typeof ps.resumeRequest !== 'function') return inherited.call(emitter, type, ...args);
  try {
    return ps.resumeRequest(frame, () => inherited.call(emitter, type, ...args));
  } catch (error) {
    // The block has answered the request; the listener it stopped stops here, not the process.
    if (!isBlock(error)) throw error;
    return true;
  }
}

/**
 * Bind a stream the request is piped into to the request: each of its events runs inside it. The stream
 * gets its own `emit`, calling the one it had. A stream another request pipes into while it is bound (one
 * shared by requests) is unbound for good, as are the process's own streams: an event there belongs to no
 * single request. A stream that is not an emitter, is frozen, or has an `emit` of its own is left alone.
 */
function bindBodyStream(dest, frame, seam) {
  if (!dest || typeof dest !== 'object') return;
  if (seam.bodies.has(dest)) {
    if (seam.bodies.get(dest) !== frame) seam.bodies.set(dest, null);
    return;
  }
  const proc = globalThis.process;
  if (proc && (dest === proc.stdout || dest === proc.stderr)) return;
  const inherited = dest.emit;
  if (typeof inherited !== 'function' || !Object.isExtensible(dest) || Object.prototype.hasOwnProperty.call(dest, 'emit')) return;
  const emit = function (type, ...args) {
    const current = seam.bodies.get(this);
    if (!current || current.open !== true) {
      // Shared, or its request is over: run as it is, and hold nothing of the request.
      if (current) seam.bodies.set(this, null);
      return inherited.call(this, type, ...args);
    }
    return resumed(current, this, inherited, type, args);
  };
  Object.defineProperty(emit, MARK, { value: true });
  try {
    Object.defineProperty(dest, 'emit', { value: emit, writable: true, configurable: true, enumerable: false });
    seam.bodies.set(dest, frame);
  } catch {
    // A stream that takes no own property keeps its events outside the request.
  }
}

function wrapIncoming(proto, seam) {
  if (!proto) return;
  const inherited = proto.emit;
  if (!seam.wrapped.has(proto) && typeof inherited === 'function' && !inherited[MARK]) {
    const emit = function (type, ...args) {
      const frame = BODY_EVENTS.has(type) ? seam.frames.get(this) : undefined;
      if (frame === undefined) return inherited.call(this, type, ...args);
      return resumed(frame, this, inherited, type, args);
    };
    Object.defineProperty(emit, MARK, { value: true });
    Object.defineProperty(proto, 'emit', { value: emit, writable: true, configurable: true });
    seam.wrapped.add(proto);
  }
  // Apart from `emit`: a seam an earlier copy of this module installed wrapped `emit` and not `pipe`.
  const pipe = proto.pipe;
  if (typeof pipe === 'function' && !pipe[MARK]) {
    const bound = function (dest, ...rest) {
      const frame = seam.frames.get(this);
      if (frame !== undefined) bindBodyStream(dest, frame, seam);
      return pipe.call(this, dest, ...rest);
    };
    Object.defineProperty(bound, MARK, { value: true });
    Object.defineProperty(proto, 'pipe', { value: bound, writable: true, configurable: true });
  }
}

/**
 * Install the seam on Node's HTTP and HTTPS servers. Safe to call more than once and from several copies
 * of this module. False where there is no Node HTTP module (edge runtimes).
 */
export function installNodeServerSeam() {
  const http = builtin('node:http');
  const https = builtin('node:https');
  if (!http?.Server?.prototype) return false;
  const seam = seamState();
  wrapServer(http.Server.prototype, seam);
  if (https?.Server?.prototype) wrapServer(https.Server.prototype, seam);
  if (http.IncomingMessage?.prototype) wrapIncoming(http.IncomingMessage.prototype, seam);
  return true;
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
