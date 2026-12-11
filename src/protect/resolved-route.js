async function invokePolicy(callback, access, failure) {
  try {
    return await callback(access);
  } catch (cause) {
    if (cause instanceof Error) throw cause;
    // Some routers treat non-Error rejections as control flow that skips a handler or router.
    throw new Error(failure, { cause });
  }
}

/** Bind a trusted operation ID and an authorization policy to the handler that performs the work. */
export function createResolvedRouteGuard(options) {
  const { authorize, onDenied } = options ?? {};
  if (typeof authorize !== 'function' || typeof onDenied !== 'function') {
    throw new TypeError('authorize and onDenied must be functions');
  }

  return function protectRoute(routeId, handler) {
    if (typeof routeId !== 'string' || routeId.trim().length === 0) {
      throw new TypeError('routeId must be a non-empty string');
    }
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    // Express selects error middleware by declaring four parameters, which a wrapper cannot keep.
    if (handler.length >= 4) throw new TypeError('error-handling middleware cannot be wrapped');

    return async function guardedRoute(...args) {
      const access = Object.freeze({ routeId, args: Object.freeze(args) });
      const allowed = await invokePolicy(authorize, access, 'Route authorization failed');
      if (allowed === true) return Reflect.apply(handler, this, args);
      return invokePolicy(onDenied, access, 'Route denial handling failed');
    };
  };
}
