// Raw Node.js / Connect adapter — for traditional Node servers where the request is a
// `http.IncomingMessage` and the body is NOT already parsed (plain `http`, Connect,
// Express without a body-parser, Fastify via its Node req). It buffers the body once,
// builds the engine's request shape, and blocks or calls `next()`.
//
// This complements the Express `createMiddleware` (which assumes `req.body`/`req.query`
// are already populated) and the Web-Fetch adapter (Workers/edge). Mount it FIRST, before
// any body-parser — it reads the stream, exposes the parsed body as `req.body`, and hands the same
// bytes on to a parser or handler that reads the request after it.
import { resolveClientIp } from '../client-ip.js';
import { RuleEngine } from './engine.js';
import { noPartsRecord, parseBody } from './fetch.js';
import { notify } from '../notify.js';
import { parseCookieHeader } from './cookies.js';
import { appendOwn, setOwn } from './own.js';
import { MULTIPART_PARTS, REQUEST_TARGET, requestField } from './normalizer.js';
import { decodeRequestBody, requestCodings } from './content-encoding.js';

/**
 * Read a Node request body, keeping at most `maxBytes` of it.
 *
 * `done` receives `(error)` or `(null, { text, bytes, overflow, size })`, where `text` is the retained
 * prefix — the part that is screened, as on the Fetch path — `bytes` is that prefix as received, and
 * `overflow` says the body was longer than it.
 *
 * A body within the cap is read to its end. A longer one is read up to the cap and no further: what was
 * read is put back at the front of the request, which is left to be read from the start by whatever reads
 * it next (a body parser, an upload handler), with the request's own backpressure, errors and aborts.
 * `size` is then the bytes read so far. A stream that cannot be put back (one switched to text by
 * `setEncoding`, or without `unshift`) is read to its end instead, bytes past the cap counted and dropped.
 *
 * The cap and `size` are in bytes. A stream something upstream switched to text (`setEncoding`) delivers
 * strings, which are measured and retained as the bytes they encode. A prefix that ends partway through a
 * UTF-8 character ends before that character instead. `done` is called once.
 *
 * `error` is the stream's own error. A chunk this reader cannot use is not one: the body is then read to
 * its end unscreened, and reported as `{ text: '', failed: true }` so the caller can fail open.
 */
export function readBodyPrefix(req, maxBytes, done) {
  const chunks = [];
  let retained = 0;
  let size = 0;
  let failed = false;
  let finished = false;
  const finish = (error, read) => {
    if (finished) return;
    finished = true;
    done(error, read);
  };
  const handBack = !req.readableEncoding && typeof req.unshift === 'function' && typeof req.pause === 'function';
  // Every chunk read, whole, while the body can still be handed back: the cap is crossed partway through one.
  const received = [];
  const result = () => {
    const prefix = Buffer.concat(chunks);
    const overflow = size > maxBytes;
    const text = (overflow ? prefix.subarray(0, completeUtf8Length(prefix)) : prefix).toString('utf8');
    return { text, bytes: prefix, overflow, size, failed: false };
  };
  const onData = (chunk) => {
    if (failed) return;
    try {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, req.readableEncoding || 'utf8') : chunk;
      if (!(bytes instanceof Uint8Array)) throw new TypeError('not a body chunk');
      size += bytes.length;
      if (handBack) received.push(bytes);
      const take = Math.min(bytes.length, maxBytes - retained);
      if (take > 0) {
        chunks.push(take === bytes.length ? bytes : bytes.subarray(0, take));
        retained += take;
      }
      if (handBack && size > maxBytes) {
        req.pause();
        req.removeListener('data', onData);
        req.removeListener('error', onError);
        req.removeListener('end', onEnd);
        req.unshift(Buffer.concat(received));
        received.length = 0;
        // Paused here, the request would stay paused for a parser that only listens for data.
        req.readableFlowing = null;
        finish(null, result());
      }
    } catch {
      failed = true;
      chunks.length = 0;
      received.length = 0;
    }
  };
  const onError = (error) => finish(error);
  const onEnd = () => {
    if (failed) {
      finish(null, { text: '', overflow: false, size, failed: true });
      return;
    }
    finish(null, result());
  };
  req.on('data', onData);
  req.on('error', onError);
  req.on('end', onEnd);
}

// The events and methods through which a stream's data is read, as opposed to the request's own events
// (`close`, `aborted`, `error`), which stay on the request.
const DATA_EVENTS = new Set(['data', 'end', 'readable', 'pause', 'resume']);
const LISTENER_METHODS = ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener', 'removeListener', 'off'];

/**
 * Hand a request body this guard read on to whatever reads the request next.
 *
 * The guard reads the request stream to screen it, and a stream is read once: a body parser after it
 * (body-parser, multer, busboy) or a handler that pipes the request found it at its end. body-parser 1.x
 * then refused the request ("stream is not readable"), and 2.x skipped it, leaving the guard's own parse in
 * place of the type the parser gives (a string from `text()`, a Buffer from `raw()`). So the request reads
 * as a stream again, of the same bytes: its data events, `pipe`, `read`, async iteration and `readable`
 * come from a stream holding what was read, and its other events are its own.
 *
 * `bytes` is the whole body as received, before any content decoding. Returns false, changing nothing,
 * where Node's stream module is not available.
 */
export function replayRequestBody(req, bytes) {
  const PassThrough = globalThis.process?.getBuiltinModule?.('node:stream')?.PassThrough;
  if (typeof PassThrough !== 'function') return false;
  const replay = new PassThrough();
  replay.end(bytes);
  const define = (name, value) => Object.defineProperty(req, name, { value, configurable: true, writable: true });
  for (const name of LISTENER_METHODS) {
    const own = req[name];
    define(name, function (event, listener) {
      if (!DATA_EVENTS.has(event)) return own.call(this, event, listener);
      replay[name](event, listener);
      return this;
    });
  }
  const ownRemoveAll = req.removeAllListeners;
  define('removeAllListeners', function (...event) {
    if (event.length === 0 || DATA_EVENTS.has(event[0])) replay.removeAllListeners(...event);
    if (event.length === 0 || !DATA_EVENTS.has(event[0])) ownRemoveAll.apply(this, event);
    return this;
  });
  for (const name of ['listeners', 'rawListeners', 'listenerCount']) {
    const own = req[name];
    define(name, function (event, ...rest) {
      return DATA_EVENTS.has(event) ? replay[name](event, ...rest) : own.call(this, event, ...rest);
    });
  }
  define('pipe', (destination, options) => replay.pipe(destination, options));
  define('unpipe', function (destination) {
    replay.unpipe(destination);
    return this;
  });
  define('read', (size) => replay.read(size));
  define('unshift', (chunk, encoding) => replay.unshift(chunk, encoding));
  define('isPaused', () => replay.isPaused());
  for (const name of ['pause', 'resume', 'setEncoding']) {
    define(name, function (...args) {
      replay[name](...args);
      return this;
    });
  }
  define(Symbol.asyncIterator, () => replay[Symbol.asyncIterator]());
  for (const name of ['readable', 'readableFlowing', 'readableLength', 'readableEncoding']) {
    Object.defineProperty(req, name, { get: () => replay[name], configurable: true });
  }
  return true;
}

/**
 * Read a Node request body as `readBodyPrefix` does, decoding any `Content-Encoding` it declares.
 *
 * `done` receives `(error)` or `(null, read)`, where `read` is `readBodyPrefix`'s result with the text
 * decoded, and `skip` naming the one limit the read reached, or null: `read-failed`, `body-cap` (counted
 * in decoded bytes), or a decoding outcome from `decodeRequestBody`. `encoding` lists the declared
 * codings, and `raw` is the retained prefix as received, before decoding. A body with no coding takes the
 * same synchronous path as before.
 */
export function readRequestBody(req, maxBytes, done) {
  readBodyPrefix(req, maxBytes, (error, read) => {
    if (error) return done(error);
    const codings = read.failed ? [] : requestCodings(req.headers?.['content-encoding']);
    if (codings.length === 0) {
      done(null, { ...read, raw: read.bytes, skip: read.failed ? 'read-failed' : read.overflow ? 'body-cap' : null, encoding: null });
      return;
    }
    decodeRequestBody(read.bytes, codings, { maxBytes, truncated: read.overflow }).then(
      (decoded) => {
        const bytes = Buffer.from(decoded.bytes.buffer, decoded.bytes.byteOffset, decoded.bytes.byteLength);
        const partial = decoded.skip !== null && decoded.skip !== 'encoded-body';
        const text = (partial ? bytes.subarray(0, completeUtf8Length(bytes)) : bytes).toString('utf8');
        done(null, { ...read, raw: read.bytes, text, bytes, skip: decoded.skip, encoding: codings.join(', ') });
      },
      // decodeRequestBody does not reject; this keeps a defect in it from leaving the request hanging.
      () => done(null, { ...read, raw: read.bytes, text: '', skip: 'decode-failed', encoding: codings.join(', ') }),
    );
  });
}

/**
 * The body text of a `readRequestBody` result to shape the request from: undefined when the read was cut
 * short with nothing to show for it, so an empty text is not taken for a body read in full and empty.
 */
export function bodyTextOf(read) {
  return read.text || read.skip === null ? read.text : undefined;
}

// The length of `bytes` without a UTF-8 sequence left incomplete at its end.
function completeUtf8Length(bytes) {
  let start = bytes.length - 1;
  // Back over at most three continuation bytes (10xxxxxx) to the byte that begins the last sequence.
  while (start >= 0 && bytes.length - start <= 3 && (bytes[start] & 0xc0) === 0x80) start--;
  if (start < 0) return bytes.length;
  const lead = bytes[start];
  const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return bytes.length - start < needed ? start : bytes.length;
}

// Build the engine's request shape from a Node IncomingMessage + its raw body text. A `rawBody` of
// undefined means the body was not read here (a host parser consumed the stream), so its multipart part
// headers are reported as unseen; a string, empty included, is the body as read.
export function fromNodeRequest(req, rawBody, options = {}) {
  const bodyRead = typeof rawBody === 'string';
  if (!bodyRead) rawBody = '';
  const method = (req.method || 'GET').toUpperCase();

  const headers = {};
  for (const [key, value] of Object.entries(req.headers || {})) {
    setOwn(headers, key.toLowerCase(), Array.isArray(value) ? value.join(', ') : value);
  }

  // An unusual Host header or req.url can make `new URL` throw; shaping must never crash the
  // request (fail-open), so fall back to a safe base.
  const host = headers.host || 'localhost';
  let url;
  try {
    url = new URL(req.url || '/', `http://${host}`);
  } catch {
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      url = new URL('http://localhost/');
    }
  }

  const query = {};
  for (const [key, value] of url.searchParams) {
    appendOwn(query, key, value);
  }

  const contentType = headers['content-type'] || '';
  let body = {};
  let files;
  let parts;
  if (rawBody) {
    // Same permissive content-type handling as the fetch adapter (+json / text/plain / no-CT bodies
    // still populate post.<field>; multipart exposes field + file metadata) on a raw-Node server too.
    const parsed = parseBody(rawBody, contentType);
    body = parsed.body;
    files = parsed.files;
    parts = parsed.parts;
  } else if (bodyRead) {
    // Read and empty (a GET, or a POST with no body): there are no parts to read.
    parts = noPartsRecord(contentType);
  }

  const uri = url.pathname + url.search;
  // Resolved once, from the socket peer the transport observed. `req.ip` is deliberately not consulted:
  // under Express's `trust proxy` it is itself header-derived by a policy this guard has not verified.
  const client = resolveClientIp({
    peer: req.socket?.remoteAddress,
    headers,
    trustedProxy: options.trustedProxy,
  });

  return {
    [REQUEST_TARGET]: requestField(req, 'originalUrl') ?? requestField(req, 'url'),
    // Each multipart part's headers as sent, read on first use.
    ...(parts === undefined ? {} : { [MULTIPART_PARTS]: parts }),
    // The header list as received: names in their sent case and order, duplicates kept apart.
    ...(Array.isArray(requestField(req, 'rawHeaders')) ? { rawHeaders: requestField(req, 'rawHeaders') } : {}),
    method,
    url: uri,
    originalUrl: uri,
    query,
    body,
    files,
    headers,
    ip: client.ip ?? '',
    _clientIp: client,
    cookies: parseCookieHeader(headers.cookie),
    // Verbatim body text: preserves literal keys (e.g. `__proto__`) that JSON.stringify drops.
    _rawBody: rawBody
  };
}


function defaultBlock(res, result) {
  res.statusCode = 403;
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      error: 'Blocked by Patchstack WAF',
      message: result.message,
      timestamp: new Date().toISOString()
    })
  );
}

/**
 * Connect/Express-style middleware `(req, res, next)` that buffers the body itself.
 * Accepts a `RuleEngine` instance or a `{ firewall, whitelists, whitelist_keys }` bundle.
 * Fails open: an engine error never blocks the request. A body longer than `maxBodyBytes` has its first
 * `maxBodyBytes` screened, is reported to `onSkip` as `body-cap`, and is not exposed as `req.body`. A body
 * under a `Content-Encoding` is decoded first, `maxBodyBytes` counting decoded bytes; one that does not
 * decode in full is reported the same way under the reason `readRequestBody` gives.
 * Options: `{ maxBodyBytes = 1MiB, onBlock, onError, onSkip, response }`.
 */
export function createNodeMiddleware(rulesData, options = {}) {
  const engine =
    rulesData && typeof rulesData.evaluate === 'function' ? rulesData : new RuleEngine(rulesData);
  const maxBytes = options.maxBodyBytes ?? 1024 * 1024;

  return function guard(req, res, next) {
    readRequestBody(req, maxBytes, (error, read) => {
      if (error) return next(error);

      let result;
      let shaped;
      try {
        // The caller's policy reaches the shaping, or this adapter would always report the socket peer
        // even where its caller declared a trusted front end.
        shaped = fromNodeRequest(req, bodyTextOf(read), { trustedProxy: options.trustedProxy }); // never crash
        if (read.skip) notify(options.onSkip, { phase: 'request', reason: read.skip }, 'onSkip');
        result = engine.evaluate(shaped);
      } catch (err) {
        notify(options.onError, err, 'onError');
        return next(); // fail open
      }

      if (result.blocked) {
        // Contained, as on the fetch path: a throw here would replace the block response with the
        // callback's exception.
        notify(options.onBlock, {
          rule: result.rule,
          message: result.message,
          request: { method: shaped.method, url: shaped.url, ip: shaped.ip }
        }, 'onBlock');
        // A body over the cap was left unread past it; it is read off and dropped, so the connection
        // is not held by a request nobody will read.
        if (read.overflow) req.resume();
        return (options.response || defaultBlock)(res, result);
      }

      // Expose the parsed body downstream so a body-parser isn't also required — unless the body was
      // longer than the cap, when what was parsed is only its beginning and is not handed on as the body.
      if (read.skip === null) req.body = shaped.body;
      // A parser or handler after this middleware reads the same bytes from the request.
      if (!read.overflow && !read.failed) replayRequestBody(req, read.raw);
      next();
    });
  };
}
