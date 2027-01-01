// Answering a request a probe blocked, for servers that catch what their handlers throw (Next.js renders
// its own 500, Express 5 passes it to its error handler): the request is answered 403 the moment the
// probe blocks, and what the server writes to it afterwards is discarded. No Node built-ins: this module
// is part of the protect runtime graph, which also runs on edge runtimes.
const MESSAGE = 'This request has been blocked by Patchstack.';
const BODY = JSON.stringify({ error: MESSAGE, message: MESSAGE });
const BODY_LENGTH = new TextEncoder().encode(BODY).length;

const answered = new WeakSet();

const runCallback = (args) => {
  const callback = args.find((arg) => typeof arg === 'function');
  if (callback) queueMicrotask(callback);
};

/** Answer a blocked request with 403 and discard what the server writes to it afterwards. */
export function refuseResponse(response) {
  if (!response || typeof response !== 'object' || answered.has(response)) return;
  answered.add(response);
  try {
    if (response.headersSent) {
      // The status has gone out; the only way to stop the rest is to cut the response off.
      if (response.socket || response.stream) {
        response.destroy?.();
        return;
      }
      // A hosted function's own response class has no connection to cut, and its reader would wait for the
      // rest: it ends here.
      response.end?.();
    } else if (!response.writableEnded) {
      // Nothing the server set before the block goes out with the 403: no cookies, and no caching
      // headers that would let a cache serve the 403 to other clients.
      const names = typeof response.getHeaderNames === 'function' ? response.getHeaderNames() : [];
      for (const name of names) response.removeHeader?.(name);
      response.statusCode = 403;
      response.setHeader?.('cache-control', 'no-store');
      response.setHeader?.('content-type', 'application/json');
      response.setHeader?.('content-length', BODY_LENGTH);
      response.end(BODY);
    }
    const self = function () {
      return this;
    };
    for (const name of ['writeHead', 'setHeader', 'removeHeader', 'appendHeader', 'flushHeaders', 'writeContinue', 'writeEarlyHints']) {
      if (typeof response[name] === 'function') response[name] = self;
    }
    // A response of a hosted function reads its status when it is sent, after the server's own 500 page set one.
    const status = response.statusCode;
    Object.defineProperty(response, 'statusCode', { get: () => status, set() {}, enumerable: true, configurable: true });
    // Callbacks still run, so code that waits for a write or the end goes on.
    response.write = (...args) => {
      runCallback(args);
      return true;
    };
    response.end = function (...args) {
      runCallback(args);
      return this;
    };
  } catch {
    // A response that cannot be written to is left as it is.
  }
}

/** Answer a blocked upgrade on its socket with 403, and close it. */
export function refuseUpgrade(socket) {
  if (!socket || typeof socket !== 'object' || answered.has(socket)) return;
  answered.add(socket);
  try {
    if (typeof socket.on === 'function') socket.on('error', () => {});
    // Something already went out (a 101, then frames): an HTTP answer would corrupt the stream, so the
    // connection is closed instead.
    if ((Number(socket.bytesWritten) || 0) + (Number(socket.writableLength) || 0) > 0) {
      socket.destroy?.();
      return;
    }
    if (!socket.writableEnded) {
      socket.end(
        `HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncache-control: no-store\r\ncontent-type: application/json\r\ncontent-length: ${BODY_LENGTH}\r\n\r\n${BODY}`,
      );
    }
    socket.write = (...args) => {
      runCallback(args);
      return true;
    };
  } catch {
    // A socket that cannot be written to is left as it is.
  }
}
