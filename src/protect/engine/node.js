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
import { decodeInCharset, declaredCharsets, isUtf8Charset } from './charset.js';

/**
 * Read a Node request body, keeping at most `maxBytes` of it.
 *
 * `done` receives `(error)` or `(null, { text, bytes, overflow, size })`, where `text` is the retained
 * prefix — the part that is screened, as on the Fetch path — `bytes` is that prefix as received, and
 * `overflow` says the body was longer than it.
 *
 * An HTTP request's body is handed back. It is read up to its end or up to the cap, whichever comes first,
 * and what was read is put back at the front of the request before the request ends: whatever reads it
 * next (a body parser, an upload handler, a handler piping it) reads the body from the start, with the
 * request's own backpressure, errors and aborts. Past the cap, `size` is the bytes read so far. The end of
 * the body is known from the request's `complete`, before its `end` event. Another stream, or one switched
 * to text by `setEncoding`, is read to its `end` instead, bytes past the cap counted and dropped.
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
  const handBack = typeof req.complete === 'boolean' && !req.readableEncoding && typeof req.read === 'function' && typeof req.unshift === 'function';
  // Every chunk read, whole, to put back: the cap is crossed partway through one.
  const received = [];
  const result = () => {
    const prefix = Buffer.concat(chunks);
    const overflow = size > maxBytes;
    const text = (overflow ? prefix.subarray(0, completeUtf8Length(prefix)) : prefix).toString('utf8');
    return { text, bytes: prefix, overflow, size, failed: false };
  };
  const take = (chunk) => {
    if (failed) return;
    try {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, req.readableEncoding || 'utf8') : chunk;
      if (!(bytes instanceof Uint8Array)) throw new TypeError('not a body chunk');
      size += bytes.length;
      if (handBack) received.push(bytes);
      const kept = Math.min(bytes.length, maxBytes - retained);
      if (kept > 0) {
        chunks.push(kept === bytes.length ? bytes : bytes.subarray(0, kept));
        retained += kept;
      }
    } catch {
      failed = true;
      chunks.length = 0;
      received.length = 0;
    }
  };
  const giveBack = () => {
    req.removeListener('readable', onReadable);
    req.removeListener('error', onError);
    req.removeListener('end', onEnd);
    const whole = Buffer.concat(received);
    received.length = 0;
    // Put back before the request's `end`: it ends once this has been read again.
    if (whole.length > 0) req.unshift(whole);
    finish(null, { ...result(), handedBack: true });
  };
  // Received in full with no byte in it. Its end has not been read, so the request is left as it is: a read
  // here would end it before the application reads it. `complete` is set once the HTTP parser has pushed the
  // whole body, so a body with bytes has them in the buffer, or already read, by then.
  const empty = () => size === 0 && req.complete && req.readableLength === 0 && !req.readableDidRead;
  function onReadable() {
    if (!failed && empty()) return giveBack();
    let chunk;
    while ((chunk = req.read()) !== null) {
      take(chunk);
      if (handBack && !failed && size > maxBytes) return giveBack();
    }
    if (handBack && !failed && req.complete) giveBack();
  }
  function onError(error) {
    finish(error);
  }
  function onEnd() {
    if (failed) {
      finish(null, { text: '', overflow: false, size, failed: true });
      return;
    }
    finish(null, result());
  }
  // Read in paused mode where the body is put back, so nothing is read past where it stops; otherwise as
  // the data comes.
  // The readable listener waits a tick: a `Content-Length: 0` request completes just after its handler
  // starts, and listening for `readable` on a request already complete and empty would read its end.
  if (handBack) {
    const listen = () => {
      if (finished) return;
      if (req.destroyed) return finish(req.errored ?? new Error('the request closed before its body was read'));
      if (empty()) return giveBack();
      req.on('readable', onReadable);
    };
    // Through globalThis: Next's edge build rejects a bundle that names `process.nextTick` directly.
    const proc = globalThis.process;
    if (typeof proc?.nextTick === 'function') proc.nextTick(listen);
    else queueMicrotask(listen);
  } else req.on('data', take);
  req.on('error', onError);
  req.on('end', onEnd);
}

/**
 * Read off, once the response is sent, a body handed back that nothing read.
 *
 * Node reads off what is left of a request when its response ends, but not of a request something has
 * read from, and the guard has. A body the application never reads would otherwise hold the request open,
 * and the connection with it, until the server's keep-alive timeout.
 */
export function drainAfterResponse(req, res) {
  if (typeof res?.once !== 'function' || typeof req.resume !== 'function') return;
  res.once('finish', () => {
    if (!req.readableEnded) req.resume();
  });
}

/**
 * Read a Node request body as `readBodyPrefix` does, decoding any `Content-Encoding` it declares, and
 * reading the text in the charset its Content-Type declares.
 *
 * `done` receives `(error)` or `(null, read)`, where `read` is `readBodyPrefix`'s result with the text
 * decoded, and `skip` naming the one limit the read reached, or null: `read-failed`, `body-cap` (counted
 * in decoded bytes), or a decoding outcome from `decodeRequestBody`. `encoding` lists the declared
 * codings. A body with no coding takes the same synchronous path as before. `readings` and
 * `unreadCharset` are `bodyReadings`'.
 */
export function readRequestBody(req, maxBytes, done) {
  const contentType = req.headers?.['content-type'];
  readBodyPrefix(req, maxBytes, (error, read) => {
    if (error) return done(error);
    const codings = read.failed ? [] : requestCodings(req.headers?.['content-encoding']);
    if (codings.length === 0) {
      const skip = read.failed ? 'read-failed' : read.overflow ? 'body-cap' : null;
      const readings = read.failed ? { readings: [], unreadCharset: null } : bodyReadings(read.bytes, read.text, contentType);
      done(null, { ...read, ...readings, skip, encoding: null });
      return;
    }
    decodeRequestBody(read.bytes, codings, { maxBytes, truncated: read.overflow }).then(
      (decoded) => {
        const bytes = Buffer.from(decoded.bytes.buffer, decoded.bytes.byteOffset, decoded.bytes.byteLength);
        const partial = decoded.skip !== null && decoded.skip !== 'encoded-body';
        const text = (partial ? bytes.subarray(0, completeUtf8Length(bytes)) : bytes).toString('utf8');
        done(null, { ...read, ...bodyReadings(bytes, text, contentType), bytes, skip: decoded.skip, encoding: codings.join(', ') });
      },
      // decodeRequestBody does not reject; this keeps a defect in it from leaving the request hanging.
      () => done(null, { ...read, text: '', readings: [], unreadCharset: null, skip: 'decode-failed', encoding: codings.join(', ') }),
    );
  });
}

const MULTIPART = /^\s*multipart\/form-data\s*(?:;|$)/i;
const URLENCODED = /^\s*application\/x-www-form-urlencoded\s*(?:;|$)/i;
// A cheap gate for the part-charset reading; fieldValuesInCharset reads each part's headers.
const PART_CHARSET = /charset/i;

/**
 * The texts a body parser could read from `bytes`, the screened prefix: `text` to shape the request from,
 * `readings` to screen besides it, each `{ text, partCharsets }`, and `unreadCharset`, a declared charset
 * no decoder here reads, or null.
 *
 * `text` is the body in its declared charset (the first `charset` parameter, as Express 5 reads it), or
 * in UTF-8 with none; a leading byte-order mark is dropped, as the parsers drop it. `readings` holds the
 * other texts that differ from it: the last `charset` parameter (Express 4), the other byte order of a
 * `utf-16` or `utf-32` body that does not give one, and UTF-8, which is what a handler reading the bytes
 * itself, or a parser after a header it cannot parse, decodes. A form body whose values hold numeric
 * character references is read with them in place as well, as `qs` reads it with `interpretNumericEntities`.
 * A multipart body whose parts declare a charset is read again from its bytes, each field in its part's
 * charset. With no charset declared and none in the parts, `text` is the UTF-8 text and there are no
 * readings.
 */
export function bodyReadings(bytes, utf8Text, contentType) {
  const texts = [];
  const add = (text) => {
    if (!texts.includes(text)) texts.push(text);
  };
  let unreadCharset = null;
  const utf8 = utf8Text.charCodeAt(0) === 0xfeff ? utf8Text.slice(1) : utf8Text;
  const type = String(contentType ?? '');
  // A multipart parser reads each part in its own charset and leaves a charset on the body's type unread, so
  // one with no decoder here is not refused; a parser taking any type still reads the body in it.
  const multipart = MULTIPART.test(type);
  const labels = declaredCharsets(contentType);
  for (const label of labels) {
    // An empty charset parameter is read as UTF-8, as the parsers read it.
    if (label.trim() === '' || isUtf8Charset(label)) {
      add(utf8);
      continue;
    }
    const decoded = decodeInCharset(bytes, label);
    if (decoded === null) {
      if (!multipart) unreadCharset ??= label;
    } else decoded.forEach(add);
  }
  add(utf8);
  if (URLENCODED.test(type)) {
    for (const text of [...texts]) {
      const referenced = withCharacterReferences(text);
      if (referenced !== null) add(referenced);
    }
  }
  const readings = texts.slice(1).map((text) => ({ text, partCharsets: false }));
  if (MULTIPART.test(type) && PART_CHARSET.test(utf8)) readings.push({ text: bytes.toString('latin1'), partCharsets: true });
  return { text: texts[0], readings, unreadCharset };
}

// A form body with each value's `&#NNN;` references read as the characters they name, as `qs` reads them
// with `interpretNumericEntities`; null when no value holds one.
function withCharacterReferences(text) {
  if (!text.includes('#')) return null;
  const out = new URLSearchParams();
  let changed = false;
  for (const [key, value] of new URLSearchParams(text)) {
    const read = value.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)));
    if (read !== value) changed = true;
    out.append(key, read);
  }
  return changed ? out.toString() : null;
}

/**
 * The body text of a `readRequestBody` result to shape the request from: undefined when the read was cut
 * short with nothing to show for it, so an empty text is not taken for a body read in full and empty.
 */
export function bodyTextOf(read) {
  return read.text || read.skip === null ? read.text : undefined;
}

/** The other readings of a shaped Node request's body, each shaped as the request. */
export const OTHER_READINGS = Symbol('patchstack.otherReadings');

/**
 * Shape a Node request from a `readRequestBody` result, with each of its other readings attached under
 * `OTHER_READINGS`.
 */
export function shapeNodeRequest(req, read, options = {}) {
  const shaped = fromNodeRequest(req, bodyTextOf(read), options);
  if (read.readings?.length > 0) {
    const contentType = shaped.headers['content-type'] || '';
    const others = read.readings.map(({ text, partCharsets }) => {
      const parsed = text ? parseBody(text, contentType, { partCharsets }) : { body: {}, files: undefined, parts: noPartsRecord(contentType) };
      const reading = { ...shaped, body: parsed.body, files: parsed.files, _rawBody: text };
      if (parsed.parts === undefined) delete reading[MULTIPART_PARTS];
      else reading[MULTIPART_PARTS] = parsed.parts;
      return reading;
    });
    Object.defineProperty(shaped, OTHER_READINGS, { value: others });
  }
  return shaped;
}

/**
 * Evaluate a shaped Node request, then each of its other readings until one matches. The skips every
 * evaluation reached are reported together.
 */
export function evaluateNodeRequest(engine, shaped, evaluateOptions) {
  let result = engine.evaluate(shaped, evaluateOptions);
  const others = shaped?.[OTHER_READINGS];
  if (!others) return result;
  const skips = new Set(result.skips ?? []);
  for (const other of others) {
    if (result.blocked) break;
    const next = engine.evaluate(other, evaluateOptions);
    for (const skip of next.skips ?? []) skips.add(skip);
    if (next.blocked) result = next;
  }
  return skips.size > 0 ? { ...result, skips: [...skips] } : result;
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


/** The answer to a request whose body is in a charset the guard does not read. */
export function unsupportedCharset(res) {
  res.statusCode = 415;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ error: 'Unsupported charset', message: 'The request body charset is not supported.' }));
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
      if (read.handedBack) drainAfterResponse(req, res);

      let result;
      let shaped;
      try {
        // The caller's policy reaches the shaping, or this adapter would always report the socket peer
        // even where its caller declared a trusted front end.
        shaped = shapeNodeRequest(req, read, { trustedProxy: options.trustedProxy }); // never crash
        if (read.skip) notify(options.onSkip, { phase: 'request', reason: read.skip }, 'onSkip');
        if (read.unreadCharset !== null) notify(options.onSkip, { phase: 'request', reason: 'body-charset' }, 'onSkip');
        result = evaluateNodeRequest(engine, shaped);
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
        // The body was handed back to the request; it is read off and dropped, so the connection is not
        // held by a request nobody will read.
        if (typeof req.resume === 'function') req.resume();
        return (options.response || defaultBlock)(res, result);
      }

      // A body in a charset this guard cannot read is not passed on unscreened.
      if (read.unreadCharset !== null) {
        if (typeof req.resume === 'function') req.resume();
        return unsupportedCharset(res);
      }

      // Expose the parsed body downstream so a body-parser isn't also required — unless the body was
      // longer than the cap, when what was parsed is only its beginning and is not handed on as the body.
      if (read.skip === null) req.body = shaped.body;
      next();
    });
  };
}
