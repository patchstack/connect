// The steps of a request that a framework runs from a callback: a route behind express.static (which looks
// for a file first), a session store or a database-backed login. The server's `request` event, or a guard's
// own middleware, has returned by then, and a throw in a callback usually reaches nobody. Express's and
// Fastify's own dispatch does catch what a handler throws, however it was reached. Those handlers run here
// as part of their request, as code whose caller catches: a probe block there throws to the framework, and
// the request is answered 403.
//
// The request is known by its Node request object, not by the async context, which a shared connection's
// callback does not carry.
//
// Only the handler call itself is marked, since only that sits in the framework's `try`: what the framework
// runs around it (its final handler, reply hooks) reports, as any other callback does. Nothing here is
// touched until a request runs with a rule that can block. No Node imports, as in `runtime.js`.

const MARK = Symbol.for('@patchstack/connect.probeRequestSteps');
const FASTIFY_HANDLER = 'tracing:fastify.request.handler:start';

/** One per global scope, whichever copy of this module follows a request: a handler is marked once. */
function steps() {
  const g = globalThis;
  if (!Object.prototype.hasOwnProperty.call(g, MARK)) {
    Object.defineProperty(g, MARK, { value: { ps: null, frames: new WeakMap(), done: new WeakSet(), putBack: null, fastify: null }, configurable: true });
  }
  return g[MARK];
}

/** `fn` as a step of the request `requestOf` finds in its arguments. Same name and arity: frameworks read both. */
function marked(state, fn, requestOf) {
  const step = function (...args) {
    state.putBack?.();
    const req = requestOf(args);
    const frame = req !== null && typeof req === 'object' ? state.frames.get(req) : undefined;
    if (frame === undefined || frame.open !== true) return Reflect.apply(fn, this, args);
    return state.ps.resumeRequest(frame, Reflect.apply, fn, this, args);
  };
  Object.defineProperty(step, 'name', { value: fn.name, configurable: true });
  Object.defineProperty(step, 'length', { value: fn.length, configurable: true });
  state.done.add(step);
  return step;
}

/**
 * Call `original` on the layer with `step` in place of its handler. The method reads the handler first and
 * calls it; the layer has its own back before the handler's code runs, so a handler that lists the routes,
 * or reaches this layer again, finds it as it was. It must be the layer itself, not a copy: tracers keep
 * their data by layer. And its own property, not a plain assignment where it has none:
 * express-async-errors puts a setter for `handle` on the prototype, which would wrap the step once more.
 */
function callWith(state, layer, step, original, args) {
  const own = Object.getOwnPropertyDescriptor(layer, 'handle');
  const plain = own?.writable === true;
  if (plain) layer.handle = step;
  else if (!Reflect.defineProperty(layer, 'handle', { value: step, writable: true, enumerable: own?.enumerable ?? true, configurable: true })) {
    // A frozen layer: its handler runs as it is, and a block in it reports.
    return Reflect.apply(original, layer, args);
  }
  let away = true;
  const putBack = () => {
    if (!away) return;
    away = false;
    if (state.putBack === putBack) state.putBack = null;
    if (plain) layer.handle = own.value;
    else if (own) Reflect.defineProperty(layer, 'handle', own);
    else delete layer.handle;
  };
  state.putBack = putBack;
  try {
    return Reflect.apply(original, layer, args);
  } finally {
    putBack();
  }
}

/** An Express 4 layer, whose caller never looks at a handler's promise. Express 5's method is `handleRequest`. */
const ignoresPromises = (layer) => typeof layer?.handle_request === 'function';

const firstArgument = (args) => args[0];
const secondArgument = (args) => args[1];

/** Express calls each middleware and route through its Layer, in a try/catch that hands the error to `next`. */
function followLayers(state, proto) {
  if (!proto || state.done.has(proto)) return;
  state.done.add(proto);
  // Express 4's names, then Express 5's (the `router` package).
  for (const name of ['handle_request', 'handle_error', 'handleRequest', 'handleError']) {
    const original = proto[name];
    if (typeof original !== 'function') continue;
    const forErrors = name === 'handle_error' || name === 'handleError';
    const requestOf = forErrors ? secondArgument : firstArgument;
    const marks = new WeakMap();
    proto[name] = function (...args) {
      const handler = this?.handle;
      const frame = state.frames.get(requestOf(args));
      // A handler of the other kind is passed over with a bare `next()`, outside the try.
      if (frame === undefined || typeof handler !== 'function' || (forErrors ? handler.length !== 4 : handler.length > 3)) {
        return Reflect.apply(original, this, args);
      }
      if (Array.isArray(handler.stack)) followRouter(state, handler);
      // Called by a step already, or by the server's own event: what catches there is on the stack.
      if (state.done.has(handler) || (frame.sync === true && state.ps.requestFrame() === frame)) return Reflect.apply(original, this, args);
      let step = marks.get(handler);
      if (step === undefined) marks.set(handler, (step = marked(state, handler, requestOf)));
      return callWith(state, this, step, original, args);
    };
  }
}

/** A router's layers, and its `router.param` callbacks, which it calls in a try/catch of their own. */
function followRouter(state, router) {
  if (!router || state.done.has(router) || !Array.isArray(router.stack) || router.stack.length === 0) return;
  state.done.add(router);
  followLayers(state, Object.getPrototypeOf(router.stack[0]));
  for (const callbacks of Object.values(router.params ?? {})) {
    if (!Array.isArray(callbacks)) continue;
    callbacks.forEach((fn, i) => {
      if (typeof fn === 'function' && !state.done.has(fn)) callbacks[i] = marked(state, fn, firstArgument);
    });
  }
}

/**
 * Fastify 5 says when it is about to call a route's handler, on the diagnostics channel it has for that, and
 * reads the handler after: the route's is marked then. Its hooks get no such notice, and nothing catches
 * what one throws.
 */
function followFastify(state) {
  if (state.fastify !== null) return;
  state.fastify = false;
  try {
    const channel = globalThis.process?.getBuiltinModule?.('node:diagnostics_channel')?.channel(FASTIFY_HANDLER);
    if (!channel) return;
    const onStart = (message) => {
      try {
        const request = message?.request;
        const key = Object.getOwnPropertySymbols(request).find((symbol) => symbol.description === 'fastify.context');
        const context = key === undefined ? null : request[key];
        if (typeof context?.handler !== 'function' || state.done.has(context.handler)) return;
        context.handler = marked(state, context.handler, (args) => args[0]?.raw);
      } catch {
        // A Fastify that keeps its routes elsewhere: a block in a callback there reports.
      }
    };
    channel.subscribe(onStart);
    state.fastify = () => channel.unsubscribe(onStart);
  } catch {
    // No diagnostics channel: as above.
  }
}

/**
 * Follow the probe request running now through the steps its framework runs later. `req` is Node's request.
 * Called where the request begins and again once the framework has seen it: Express sets `req.app` itself.
 */
export function followRequest(ps, req) {
  if (!req || typeof req !== 'object' || typeof ps?.requestFrame !== 'function' || typeof ps.resumeRequest !== 'function') return;
  const frame = ps.requestFrame();
  if (frame === null) return;
  const state = steps();
  state.ps = ps;
  state.frames.set(req, frame);
  try {
    followFastify(state);
    // Express 4's `app.router` throws; its router is `_router`, unset while the app has no routes.
    const app = req.app;
    if (!app) return;
    const router = app._router ?? app.router;
    followRouter(state, router);
    // Express 4 ignores what a handler's promise rejects with, whoever opened the request: a block after an
    // `await` throws only where its rejection can be kept from ending the process.
    if (ignoresPromises(router?.stack?.[0])) frame.contained = true;
  } catch {
    // Not an Express application, or one that keeps its router elsewhere.
  }
}

/** Run `fn` as a probe request, followed where it comes from Node's `req` (a guard's middleware). */
export function runFollowed(ps, request, fn, req) {
  return ps.runInRequest(request, () => {
    if (req && request.response) followRequest(ps, req);
    return fn();
  });
}

/** No rule can block any more: Fastify is left as it was. */
export function stopFollowing() {
  const state = globalThis[MARK];
  if (typeof state?.fastify !== 'function') return;
  state.fastify();
  state.fastify = null;
}
