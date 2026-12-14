import { notify } from './notify.js';

const BAD_REQUEST = '400 Bad Request';
const FORBIDDEN = '403 Forbidden';
const UNAVAILABLE = '503 Service Unavailable';

function limit(value, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(`${name} must be a positive integer no greater than ${maximum}`);
  }
}

function refuse(socket, status) {
  if (socket.destroyed) return;
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

export function createWebSocketAdmission({
  authorize,
  accept,
  maxConnections = 256,
  maxPendingAuthorizations = 32,
  authorizationTimeoutMs = 2_000,
  onError,
} = {}) {
  if (typeof authorize !== 'function' || typeof accept !== 'function') {
    throw new TypeError('WebSocket admission requires authorize and accept callbacks');
  }
  limit(maxConnections, 'maxConnections');
  limit(maxPendingAuthorizations, 'maxPendingAuthorizations');
  limit(authorizationTimeoutMs, 'authorizationTimeoutMs', 2_147_483_647);

  let connections = 0;
  let pending = 0;

  return function admitUpgrade(request, socket, head) {
    if (socket.destroyed) return;
    const onSocketError = () => socket.destroy();
    socket.on('error', onSocketError);
    socket.once('close', () => socket.off('error', onSocketError));

    if (request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
      refuse(socket, BAD_REQUEST);
      return;
    }
    if (connections >= maxConnections || pending >= maxPendingAuthorizations) {
      refuse(socket, UNAVAILABLE);
      return;
    }

    connections++;
    pending++;
    // An upgrade can carry initial data in head and more bytes can arrive during authorization.
    // The transport takes both only after the handoff installs its socket listeners.
    socket.pause();
    const controller = new AbortController();
    const { signal } = controller;
    let authorizing = true;
    // Keep an empty, paused stream readable so Node notices a peer closing before authorization.
    // read(0) advances EOF without taking bytes that belong to the transport.
    const onReadable = () => {
      if (socket.readableLength === 0) socket.read(0);
    };
    const onEnd = () => socket.destroy();
    socket.on('readable', onReadable);
    socket.once('end', onEnd);

    const timer = setTimeout(() => {
      controller.abort();
      refuse(socket, UNAVAILABLE);
    }, authorizationTimeoutMs);
    timer.unref?.();

    socket.once('close', () => {
      connections--;
      if (authorizing) {
        clearTimeout(timer);
        controller.abort();
      }
    });

    void finishAuthorization();

    async function finishAuthorization() {
      let allowed;
      try {
        allowed = await authorize(request, { signal });
      } catch (error) {
        if (!signal.aborted && !socket.destroyed) {
          notify(onError, error, 'onError');
          refuse(socket, UNAVAILABLE);
        }
        return;
      } finally {
        // Keep the reservation until the callback settles, even if it ignores cancellation.
        pending--;
        authorizing = false;
        clearTimeout(timer);
        socket.off('readable', onReadable);
        socket.off('end', onEnd);
      }

      if (signal.aborted || socket.destroyed) return;
      if (allowed !== true) {
        refuse(socket, FORBIDDEN);
        return;
      }

      try {
        const result = accept(request, socket, head);
        if (result && typeof result.then === 'function') {
          void Promise.resolve(result).catch(() => {});
          throw new TypeError('WebSocket admission accept must hand off the socket synchronously');
        }
        socket.off('error', onSocketError);
        socket.resume();
      } catch (error) {
        notify(onError, error, 'onError');
        socket.destroy();
      }
    }
  };
}
