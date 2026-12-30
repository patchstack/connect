// Web Fetch adapter — runs the node-waf engine on any runtime where a request is a
// WHATWG `Request` and a handler returns a `Response`: Cloudflare Workers, Bun, Deno,
// Hono, Next.js edge, and TanStack Start's `server.ts`. This is the surface AI-builder
// apps actually deploy to, and where require-based instrumentation can't reach.
//
// The engine already consumes a runtime-neutral request shape; this adapter builds that
// shape from a `Request`, so no engine changes are needed beyond keeping the hot path
// free of Node-only APIs.
import { resolveClientIp } from '../client-ip.js';
import { RuleEngine } from './engine.js';
import { notify } from '../notify.js';
import { parseCookieHeader } from './cookies.js';
import { appendOwn, setOwn } from './own.js';
import { MULTIPART_PARTS, REQUEST_TARGET, requestField } from './normalizer.js';
import { decodeRequestBody, requestCodings } from './content-encoding.js';
import { bodyReadings, declaredCharsets } from './charset.js';

// Cap how much request body we buffer for inspection. A larger body is left UNSCANNED
// (fail-open) rather than buffered into memory — matches the node adapter's maxBodyBytes.
const MAX_BODY_BYTES = 1024 * 1024;

// Build the engine's request shape from a WHATWG Request. The body is read from a
// CLONE so the downstream handler still receives an intact request.
export async function fromFetchRequest(request, options = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const url = new URL(request.url);
  const method = (request.method || 'GET').toUpperCase();

  const headers = {};
  request.headers.forEach((value, key) => {
    setOwn(headers, key.toLowerCase(), value);
  });

  const query = {};
  for (const [key, value] of url.searchParams) {
    appendOwn(query, key, value);
  }

  let rawBody = '';
  let bodyInspectionSkip = null;
  let bodyEncoding = null;
  let receivedBody = null;
  let readings = [];
  let unreadCharset = null;
  if (method !== 'GET' && method !== 'HEAD') {
    const read = await readCappedText(request, maxBodyBytes, requestCodings(headers['content-encoding']));
    rawBody = read.text;
    if (read.bytes) {
      // The body in its declared charset as well as UTF-8: a host that parses it in that charset (Next's
      // Pages Router API routes) reads text a UTF-8 read does not.
      ({ text: rawBody, readings, unreadCharset } = bodyReadings(read.bytes, read.text, headers['content-type']));
    }
    bodyInspectionSkip = read.skip;
    bodyEncoding = read.encoding ?? null;
    if (read.received !== undefined && read.received !== rawBody) receivedBody = read.received;
  }

  const contentType = headers['content-type'] || '';
  let body = {};
  let files;
  let parts;
  if (rawBody) {
    const parsed = parseBody(rawBody, contentType);
    body = parsed.body;
    files = parsed.files;
    parts = parsed.parts;
  } else if (bodyInspectionSkip === null) {
    // Read in full and empty (or a GET or HEAD, which has none): there are no parts to read.
    parts = noPartsRecord(contentType);
  }

  const uri = url.pathname + url.search;
  // `request.url` has already been through the URL parser, which resolves `.` and `..` segments that a
  // router still matches on. A host that rebuilt this Request from a raw target hands that target over.
  const target = requestField(request, REQUEST_TARGET);
  // The client address, resolved once for this request, with its provenance. A WHATWG Request exposes no
  // transport peer, so a generic Fetch runtime has none to observe and the answer is `unavailable` unless
  // the deployment declared a trust policy this runtime can satisfy.
  const client = resolveClientIp({ peer: options.peer, headers, trustedProxy: options.trustedProxy });

  const shaped = {
    ...(typeof target === 'string' ? { [REQUEST_TARGET]: target } : {}),
    ...(parts === undefined ? {} : { [MULTIPART_PARTS]: parts }),
    method,
    url: uri,
    originalUrl: uri,
    query,
    body,
    files,
    headers,
    // The resolved address, as an own property. Nothing downstream re-derives or falls back: a consumer
    // that guessed differently would attribute one request to two addresses.
    ip: client.ip ?? '',
    _clientIp: client,
    cookies: parseCookieHeader(headers.cookie),
    // Verbatim body text: preserves literal keys (e.g. `__proto__`) that JSON.stringify
    // drops, so prototype-pollution rules on `raw` are robust.
    _rawBody: rawBody,
    ...(bodyInspectionSkip === null ? {} : { _bodyInspectionSkip: bodyInspectionSkip }),
    ...(bodyInspectionSkip === null || bodyEncoding === null ? {} : { _bodyEncoding: bodyEncoding }),
    ...(unreadCharset === null ? {} : { _bodyCharset: unreadCharset })
  };
  if (receivedBody !== null) {
    // A Fetch handler reads the bytes as they were sent, not decoded, so those are screened as well.
    // Everything read from the body (fields, uploads, part headers) comes from those bytes, not the decoded ones.
    const received = receivedBody ? parseBody(receivedBody, contentType) : { body: {}, files: undefined, parts: noPartsRecord(contentType) };
    const asReceived = { ...shaped, body: received.body, files: received.files, _rawBody: receivedBody };
    if (received.parts === undefined) delete asReceived[MULTIPART_PARTS];
    else asReceived[MULTIPART_PARTS] = received.parts;
    Object.defineProperty(shaped, AS_RECEIVED, { value: asReceived });
  }
  return withReadings(shaped, readings);
}

/** The shape of a decoded request's body as it was received, when that differs from the decoded one. */
export const AS_RECEIVED = Symbol('patchstack.asReceived');

/** The other readings of a shaped request's body (in another charset, or another decoder's), each shaped as the request. */
export const OTHER_READINGS = Symbol('patchstack.otherReadings');

/**
 * `shaped` with each of `readings` (`{ text, partCharsets }`, from `bodyReadings`) attached under
 * `OTHER_READINGS`, shaped as the request with that body text.
 */
export function withReadings(shaped, readings) {
  if (!readings?.length) return shaped;
  const contentType = shaped.headers?.['content-type'] || '';
  const others = readings.map(({ text, partCharsets }) => {
    const parsed = text ? parseBody(text, contentType, { partCharsets }) : { body: {}, files: undefined, parts: noPartsRecord(contentType) };
    const reading = { ...shaped, body: parsed.body, files: parsed.files, _rawBody: text };
    if (parsed.parts === undefined) delete reading[MULTIPART_PARTS];
    else reading[MULTIPART_PARTS] = parsed.parts;
    return reading;
  });
  Object.defineProperty(shaped, OTHER_READINGS, { value: others });
  return shaped;
}

/**
 * Evaluate a shaped request: as decoded, then, unless that matched, as received, then each other reading of
 * its body, until one matches. The skips every evaluation reached are reported together.
 */
export function evaluateFetchRequest(engine, shaped, evaluateOptions) {
  let result = engine.evaluate(shaped, evaluateOptions);
  const others = [shaped?.[AS_RECEIVED], ...(shaped?.[OTHER_READINGS] ?? [])].filter(Boolean);
  if (others.length === 0) return result;
  const skips = new Set(result.skips ?? []);
  for (const other of others) {
    if (result.blocked) break;
    const next = engine.evaluate(other, evaluateOptions);
    for (const skip of next.skips ?? []) skips.add(skip);
    if (next.blocked) result = next;
  }
  return skips.size > 0 ? { ...result, skips: [...skips] } : result;
}

// Read a bounded request-body prefix for inspection. The clone is cancelled as soon as the cap is
// reached, which also bounds the unread branch retained by the stream tee while the original request
// waits for its handler. A body under content `codings` is then decoded, the cap counting decoded bytes.
async function readCappedText(request, max, codings = []) {
  // Do NOT skip scanning based on a declared Content-Length: an attacker can declare a huge length
  // (or none) to dodge inspection while sending a small exploit body. Always stream-scan the prefix
  // up to `max` (buffering is bounded to `max`; the rest is drained but not retained). Anything past
  // the cap is unscanned — the documented prefix-scan tradeoff — but the body is never skipped whole.
  let clone;
  try {
    clone = request.clone();
  } catch {
    return { text: '', skip: 'clone-failed' };
  }

  const body = clone.body;
  // A null body is a request sent without one: there is nothing to read, and nothing left unread.
  if (body === null) return { text: '', skip: null };
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let buffered = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const take = Math.min(value.byteLength, max - buffered);
        if (take > 0) chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        buffered += take;
        if (buffered >= max) {
          void reader.cancel().catch(() => {});
          if (codings.length > 0) return decodeContent(concatChunks(chunks, buffered), codings, max, true);
          const bytes = concatChunks(chunks, buffered);
          return { text: decodeChunks([bytes], buffered), bytes, skip: 'body-cap' };
        }
      }
    } catch {
      void reader.cancel().catch(() => {});
      return { text: '', skip: 'read-failed' };
    } finally {
      reader.releaseLock();
    }
    if (codings.length > 0) return decodeContent(concatChunks(chunks, buffered), codings, max, false);
    const bytes = concatChunks(chunks, buffered);
    return { text: decodeChunks([bytes], buffered), bytes, skip: null };
  }

  return { text: '', skip: 'unreadable-body' };
}

async function decodeContent(bytes, codings, maxBytes, truncated) {
  const decoded = await decodeRequestBody(bytes, codings, { maxBytes, truncated });
  // `TextDecoder` replaces a character cut off at the end of a partial body rather than throwing.
  return {
    text: decodeChunks([decoded.bytes], decoded.bytes.byteLength),
    bytes: decoded.bytes,
    received: decoded.bytes === bytes ? undefined : decodeChunks([bytes], bytes.byteLength),
    skip: decoded.skip,
    encoding: codings.join(', '),
  };
}

function decodeChunks(chunks, total) {
  try {
    return new TextDecoder().decode(concatChunks(chunks, total));
  } catch {
    return '';
  }
}

function concatChunks(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

// Minimal multipart/form-data parser: enough to expose field names + values (so `post.<field>`
// and `raw` rules match uploads, e.g. a `__proto__` field name) and file metadata (filename via
// `files.<field>`). We only need the textual structure, not the binary file contents.
// Parse a request body into { body, files } for parameter-scoped rules. Content-type detection is
// deliberately permissive: many AI-built apps `JSON.parse(await req.text())` regardless of the
// declared type, so a JSON body arriving as `application/vnd.api+json`, `application/ld+json`,
// `text/plain`, `application/csp-report`, or with NO content-type must still populate post.<field>
// (otherwise a field-scoped rule silently resolves to nothing). Unrecognized/binary bodies stay `{}`
// and are still matchable via `raw`.
//
// The format is chosen by the media type alone — the part before the first `;` — since a parameter
// value can hold any text, `multipart/form-data` included.
//
// With `partCharsets`, `rawBody` is the body read as latin1, one character per byte, and each multipart
// field is read in the charset its part's Content-Type declares, as the multipart parsers read it.
export function parseBody(rawBody, contentType, { partCharsets = false } = {}) {
  const mediaType = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  const isJson = mediaType === 'application/json' || /\+json\b/.test(mediaType);
  const isForm = mediaType === 'application/x-www-form-urlencoded';
  const isMultipart = mediaType === 'multipart/form-data';
  // "ambiguous" = a type an app commonly parses as JSON/form even though it isn't declared as such.
  const isAmbiguous =
    mediaType === '' || mediaType === 'text/plain' || mediaType.includes('csp-report') || mediaType.includes('/json');

  if (isMultipart || isForm) {
    let parsed = { body: {}, files: undefined };
    if (isMultipart) {
      const boundaries = multipartBoundaries(contentType);
      if (boundaries.length > 0) parsed = { ...parseMultipartReadings(rawBody, boundaries, partCharsets), parts: partHeadersRecord(rawBody, boundaries) };
    } else {
      for (const [k, v] of new URLSearchParams(rawBody)) appendOwn(parsed.body, k, v);
    }
    // A handler that reads the body as JSON whatever its declared type still gets these fields, so
    // they are screened alongside whatever the declared format yielded.
    const json = parseJsonObject(rawBody);
    if (json) for (const key of Object.keys(json)) appendOwn(parsed.body, key, json[key]);
    return parsed;
  }
  if (isJson || isAmbiguous) {
    const json = parseJsonObject(rawBody);
    if (json) return { body: json, files: undefined };
  }
  return { body: {}, files: undefined };
}

/** The body parsed as JSON when that yields an object or array; otherwise null (`raw`/`all` still see it). */
function parseJsonObject(rawBody) {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The body read under each boundary a parser could take from the Content-Type, merged. The first reading
 * is filed as parsed; a later reading adds only the values no earlier reading filed under that name, so a
 * body every parser reads alike is filed once. Each value is checked against a set, so the merge stays
 * linear however often a name repeats.
 */
function parseMultipartReadings(rawBody, boundaries, partCharsets = false) {
  const collector = partCollector();
  boundaries.forEach((boundary, index) => collectParts(rawBody, boundary, collector, index > 0, partCharsets));
  return collector.result();
}

export function parseMultipart(rawBody, boundary) {
  const collector = partCollector();
  collectParts(rawBody, boundary, collector, false);
  return collector.result();
}

/** Field and file values by name, appended in place; turned into the body and files objects at the end. */
function partCollector() {
  const body = new Map();
  const files = new Map();
  const filed = new Map();
  const toObject = (map) => {
    const out = {};
    for (const [name, values] of map) setOwn(out, name, values.length === 1 ? values[0] : values);
    return out;
  };
  return {
    add(isFile, name, value, identity, onlyNew) {
      const key = (isFile ? 'f' : 'b') + name;
      let seen = filed.get(key);
      if (seen === undefined) filed.set(key, (seen = new Set()));
      if (onlyNew && seen.has(identity)) return;
      seen.add(identity);
      const map = isFile ? files : body;
      const values = map.get(name);
      if (values === undefined) map.set(name, [value]);
      else values.push(value);
    },
    result: () => ({ body: toObject(body), files: toObject(files) }),
  };
}

// Every Content-Disposition header of a part, with any folded continuation lines (a line end followed by a
// space or tab). Matched at the start of a header line, whitespace before the colon allowed, and not
// inside another header's value. Parsers differ on which of several they read (busboy the first,
// Request.formData() the last), so every one is read.
const CONTENT_DISPOSITION = /(?:^|\n)content-disposition[ \t]*:([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/gi;

function collectParts(rawBody, boundary, collector, onlyNew, partCharsets = false) {
  const chunks = rawBody.split('--' + boundary);
  // The text before the first delimiter is the preamble, not a part: under a boundary the body does not
  // use, it is the whole body.
  for (let index = 1; index < chunks.length; index++) {
    const part = chunks[index];
    // Tolerate both CRLF and LF-only line endings (some clients/proxies send bare \n).
    const sep = /\r?\n\r?\n/.exec(part);
    if (!sep) continue;
    const rawHeaders = part.slice(0, sep.index);
    // A bounded number of names per part, as the parsers pick them: busboy reads the first Content-Disposition
    // header and its first `name`, @fastify/busboy that header's last `name`, Request.formData() the last
    // header. The first and last header are read, and the first and last name of each.
    const headers = [...rawHeaders.matchAll(CONTENT_DISPOSITION)];
    const names = new Set();
    let filename;
    let asField = false;
    for (const match of new Set([headers[0], headers[headers.length - 1]])) {
      if (match === undefined) continue;
      const folded = match[1];
      // busboy and the dicer-based parsers unfold by dropping the line end; a parser that does not fold
      // reads the first line alone. The names of both readings are kept.
      const unfolded = folded.replace(/\r?\n(?=[ \t])/g, '');
      const readings = [dispositionFields(unfolded)];
      if (unfolded !== folded) readings.push(dispositionFields(folded.split(/\r?\n/, 1)[0]));
      for (const fields of readings) {
        if (fields.names.length > 0) names.add(fields.names[0]).add(fields.names[fields.names.length - 1]);
      }
      if (readings[0].filename === undefined) asField = true;
      else filename ??= readings[0].filename;
    }
    if (names.size === 0) continue;
    const content = part.slice(sep.index + sep[0].length).replace(/\r?\n$/, '');
    // Capture the part's declared content-type and CONTENT (not just the filename), so rules can
    // inspect an upload's bytes (files.<name>.content) and detect a declared-vs-actual type mismatch
    // (files.<name>.mismatch). The content rides inside the already-capped rawBody. Read once per part:
    // the part is the same whichever of its names it is filed under.
    const file =
      filename === undefined
        ? undefined
        : { filename, type: /content-type:\s*([^\r\n;]+)/i.exec(rawHeaders)?.[1]?.trim() || '', content };
    const fileIdentity = file && `${file.filename}\0${file.type}\0${content}`;
    // A part is recorded under every name its headers could be read as: parsers disagree on a repeated
    // `name` (some keep the first, some the last), and a rule addressed to either must see the value. A
    // part whose Content-Disposition headers disagree on a filename is filed both as a file and a field.
    const values = !file || asField ? (partCharsets ? fieldValuesInCharset(content, rawHeaders) : [content]) : [];
    for (const name of names) {
      if (file) collector.add(true, name, file, fileIdentity, onlyNew);
      for (const value of values) collector.add(false, name, value, value, onlyNew);
    }
  }
}

/**
 * The part-headers record of a multipart request whose body was read in full and was empty: no parts, so
 * nothing for `multipart.*` to report as unseen. Undefined for any other media type.
 */
export function noPartsRecord(contentType) {
  if (!/^\s*multipart\//i.test(String(contentType || ''))) return undefined;
  return { parsed: { headerNames: [], dispositions: [] }, read() { return this.parsed; } };
}

/**
 * The part-header record a request carries: read from the body text on first use, so a request no rule
 * asks about pays nothing beyond this object.
 */
function partHeadersRecord(rawBody, boundaries) {
  return {
    parsed: null,
    read() {
      this.parsed ??= multipartPartHeaders(rawBody, boundaries);
      return this.parsed;
    },
  };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Each part's header names and Content-Disposition values, exactly as sent.
 *
 * Read three ways, under each boundary a parser could take from the Content-Type, and every reading kept.
 * The strict reading is a parser that knows only CRLF: a delimiter is the boundary at the start of a CRLF
 * line, a header line ends at CRLF, and a bare CR or LF stays inside the line it is in. The loose reading
 * also takes a bare LF as a line end, as this module's own parser does. In both, the boundary counts only
 * when followed by optional whitespace and a line end, or by `--`: the same text inside a header value,
 * inside content, or as the start of a longer boundary is not a delimiter.
 *
 * The third reading is the dicer-based parsers' (@fastify/busboy, busboy 0.x): a delimiter is the boundary
 * at the start of a CRLF line, whatever follows it, and the part's header block is everything up to the
 * next blank line. A header written straight after the boundary, with no line end between, is read as the
 * part's first header. A line with no colon, or with a bare CR or LF, ends that parser's header list.
 *
 * `headerNames` has one entry per distinct header list: the names in order, one per line, each the text
 * before its line's first `:` (the whole line when there is none). A line starting with a space or a tab
 * continues the header above it and names nothing. `dispositions` has every distinct Content-Disposition
 * value: the text after the colon, continuation lines included, nothing trimmed. The preamble and the
 * epilogue are not parts.
 *
 * Nothing is capped: the work and the record are linear in the body, which the adapters already bound,
 * times the readings, at most three boundaries by three. A count cap could be filled with cheap empty
 * parts or headers to hide the one after it.
 *
 * @param {string} rawBody
 * @param {string | string[]} boundaries
 * @returns {{ headerNames: string[], dispositions: string[] }}
 */
export function multipartPartHeaders(rawBody, boundaries) {
  const text = String(rawBody);
  const headerNames = [];
  const dispositions = [];
  const seenNames = new Set();
  const seenValues = new Set();
  const addValue = (value) => {
    if (value !== null && !seenValues.has(value)) {
      seenValues.add(value);
      dispositions.push(value);
    }
  };
  const addNames = (names) => {
    const joined = names.join('\n');
    if (names.length > 0 && !seenNames.has(joined)) {
      seenNames.add(joined);
      headerNames.push(joined);
    }
  };

  for (const boundary of typeof boundaries === 'string' ? [boundaries] : boundaries) {
    const escaped = escapeRegExp(boundary);
    const readings = [
      { delimiter: new RegExp(`\r\n--${escaped}(?=[ \t]*\r\n|--)`), lineEnd: '\r\n', blockEnd: '\r\n\r\n' },
      { delimiter: new RegExp(`\r?\n--${escaped}(?=[ \t]*\r?\n|--)`), lineEnd: /\r?\n/, blockEnd: /\r?\n\r?\n/ },
    ];
    for (const { delimiter, lineEnd, blockEnd } of readings) {
      // A leading line end makes a delimiter at the very start of the body look like any other.
      const chunks = ('\r\n' + text).split(delimiter);
      for (let index = 1; index < chunks.length; index++) {
        const chunk = chunks[index];
        if (chunk.startsWith('--')) continue;
        // The rest of the delimiter line (transport padding) is not a header.
        const lineBreak = typeof lineEnd === 'string' ? chunk.indexOf(lineEnd) : (lineEnd.exec(chunk)?.index ?? -1);
        if (lineBreak === -1) continue;
        const rest = chunk.slice(lineBreak + (chunk[lineBreak] === '\r' ? 2 : 1));
        let end = typeof blockEnd === 'string' ? rest.indexOf(blockEnd) : (blockEnd.exec(rest)?.index ?? -1);
        // A line end straight after the delimiter line is an empty header block.
        if (typeof blockEnd === 'string' ? rest.startsWith('\r\n') : /^\r?\n/.test(rest)) end = 0;
        const block = end === -1 ? rest : rest.slice(0, end);
        if (block === '') continue;

        const names = [];
        let value = null;
        for (const line of block.split(lineEnd)) {
          if (line === '') continue;
          if (line[0] === ' ' || line[0] === '\t') {
            if (value !== null) value += '\r\n' + line;
            continue;
          }
          addValue(value);
          value = null;
          const colon = line.indexOf(':');
          const name = colon === -1 ? line : line.slice(0, colon);
          names.push(name);
          if (colon !== -1 && name.trim().toLowerCase() === 'content-disposition') value = line.slice(colon + 1);
        }
        addValue(value);
        addNames(names);
      }
    }

    // The dicer reading: `\r\n--boundary` anywhere a line starts, and the header block runs from straight
    // after it to the first blank line, empty lines skipped.
    const chunks = ('\r\n' + text).split(`\r\n--${boundary}`);
    for (let index = 1; index < chunks.length; index++) {
      const chunk = chunks[index];
      if (chunk.startsWith('--')) continue;
      const end = chunk.indexOf('\r\n\r\n');
      // A header block that never ends is never handed to the application.
      if (end === -1) continue;
      const names = [];
      let value = null;
      let continues = false;
      for (const line of chunk.slice(0, end).split('\r\n')) {
        if (line === '') continue;
        if (line.includes('\r') || line.includes('\n')) break;
        if (continues && (line[0] === ' ' || line[0] === '\t')) {
          if (value !== null) value += '\r\n' + line;
          continue;
        }
        const colon = line.indexOf(':');
        if (colon < 1) break;
        addValue(value);
        const name = line.slice(0, colon);
        names.push(name);
        continues = true;
        value = name.trim().toLowerCase() === 'content-disposition' ? line.slice(colon + 1) : null;
      }
      addValue(value);
      addNames(names);
    }
  }
  return { headerNames, dispositions };
}

/**
 * Every boundary a multipart parser could take from a Content-Type value, distinct, in the
 * order the guard files the body under them:
 *
 * - the WHATWG MIME type parser's and busboy 1.x's: the first `boundary` parameter whose name is a plain
 *   token, so `boundary =B` names nothing;
 * - the dicer-based parsers' (@fastify/busboy, busboy 0.x): whitespace outside quotes is dropped, so
 *   `boundary =B` is `B`, and `boundary*=` is read as an RFC 2231 extended value: `utf-8''B` is `B`, and
 *   with no charset and language the `=` is kept, so `boundary*=B` is `=B`;
 * - formidable's: the first `boundary=` anywhere in the value, `xboundary=` included.
 *
 * @returns {string[]}
 */
export function multipartBoundaries(contentType) {
  const text = String(contentType ?? '');
  const found = [];
  // An empty boundary is kept: busboy and @fastify/busboy accept `boundary=""`, and split on bare `--`.
  const add = (value) => {
    if (typeof value === 'string' && !found.includes(value)) found.push(value);
  };
  add(contentTypeParameters(text).get('boundary'));
  add(legacyParameter(text, 'boundary'));
  const formidable = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(text);
  if (formidable) add(formidable[1] || formidable[2]);
  return found;
}

const LEGACY_KEY = 0;
const LEGACY_VALUE = 1;
const LEGACY_CHARSET = 2;
const LEGACY_LANG = 3;

const PART_CONTENT_TYPE = /(?:^|\n)content-type[ \t]*:([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/gi;

/**
 * A multipart field's value, given as latin1, as the multipart parsers read it in the charset its part's
 * Content-Type declares: busboy reads a charset outside its own list with TextDecoder, and leaves out a
 * value it cannot read; @fastify/busboy reads one outside its list as UTF-8. Every distinct reading, of
 * the first and last charset of the part's first and last Content-Type header (busboy reads the first),
 * and the charset @fastify/busboy's parameter reading takes from each.
 * With none, the value is read as UTF-8.
 */
function fieldValuesInCharset(text, rawHeaders) {
  const headers = [...rawHeaders.matchAll(PART_CONTENT_TYPE)];
  // The dicer-based parsers file a header with a space before its colon under another name, so their first
  // Content-Type can be a later one than the first matched here: the first and last of those are read too.
  // Only the header name is tested, and the line must start after a CRLF, as dicer splits header lines.
  const strict = headers.filter((match) => /^\n?content-type:/i.test(match[0]) && (match.index === 0 || rawHeaders[match.index - 1] === '\r'));
  const chosen = new Set([headers[0], headers[headers.length - 1], strict[0], strict[strict.length - 1]]);
  const charsets = new Set();
  for (const match of chosen) {
    if (match === undefined) continue;
    const value = match[1].replace(/\r?\n/g, '');
    for (const charset of declaredCharsets(value)) charsets.add(charset.toLowerCase());
    // @fastify/busboy's own parameter reading: an RFC 2231 `charset*=`, and quotes dropped inside a value.
    const legacy = legacyParameter(value, 'charset');
    if (legacy) charsets.add(legacy.toLowerCase());
  }
  if (charsets.size === 0) return [decodeLegacyCharset(text, 'utf-8')];
  const values = new Set();
  for (const charset of charsets) {
    values.add(decodeLegacyCharset(text, charset));
    const busboy = decodeLegacyCharset(text, charset, (bytes) => {
      try {
        return new TextDecoder(charset.toLowerCase()).decode(bytes);
      } catch {
        return undefined;
      }
    });
    if (busboy !== undefined) values.add(busboy);
  }
  return [...values];
}

/**
 * A latin1 string read in `charset` the way @fastify/busboy's `decodeText` reads it: the latin1 family
 * unchanged, UTF-16LE and base64 as such, and every other charset, unknown ones included, as UTF-8. busboy
 * reads the same list alike, and gives `other` the bytes of a charset outside it.
 */
function decodeLegacyCharset(text, charset, other) {
  const bytes = () => Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
  const name = String(charset).toLowerCase();
  switch (name) {
    case 'latin1':
    case 'ascii':
    case 'us-ascii':
    case 'iso-8859-1':
    case 'iso8859-1':
    case 'iso88591':
    case 'iso_8859-1':
    case 'windows-1252':
    case 'iso_8859-1:1987':
    case 'cp1252':
    case 'x-cp1252':
      return text;
    case 'utf16le':
    case 'utf-16le':
    case 'ucs2':
    case 'ucs-2':
      // A trailing odd byte is dropped, as Buffer#ucs2Slice drops it.
      return new TextDecoder('utf-16le').decode(bytes().subarray(0, text.length - (text.length % 2)));
    case 'base64':
      return btoa(text);
    case 'utf-8':
    case 'utf8':
      return /[^\x00-\x7f]/.test(text) ? new TextDecoder('utf-8').decode(bytes()) : text;
    default:
      if (other) return other(bytes());
      return /[^\x00-\x7f]/.test(text) ? new TextDecoder('utf-8').decode(bytes()) : text;
  }
}

/**
 * The boundary as the dicer-based parsers read it: a port of @fastify/busboy's `parseParams`, kept to the
 * steps that decide the value. The first parameter named `boundary`, in any case, wins.
 */
function legacyParameter(text, name) {
  if (text.indexOf(';') === -1) return undefined;
  const res = [];
  let state = LEGACY_KEY;
  let charset = '';
  let inquote = false;
  let escaping = false;
  let p = 0;
  let tmp = '';
  const decodeTail = () => {
    if (charset) {
      if (tmp.length) tmp = decodeLegacyCharset(tmp.replace(/%[a-fA-F0-9]{2}/g, (m) => String.fromCharCode(parseInt(m.slice(1), 16))), charset);
      charset = '';
    } else if (tmp.length) {
      tmp = decodeLegacyCharset(tmp, 'utf-8');
    }
  };
  for (let i = 0; i < text.length; ++i) {
    const char = text[i];
    if (char === '\\' && inquote) {
      if (escaping) escaping = false;
      else {
        escaping = true;
        continue;
      }
    } else if (char === '"') {
      if (!escaping) {
        if (inquote) {
          inquote = false;
          state = LEGACY_KEY;
          while (i + 1 < text.length && text[i + 1] !== ';') ++i;
        } else inquote = true;
        continue;
      } else escaping = false;
    } else {
      if (escaping && inquote) tmp += '\\';
      escaping = false;
      if ((state === LEGACY_CHARSET || state === LEGACY_LANG) && char === "'") {
        if (state === LEGACY_CHARSET) {
          state = LEGACY_LANG;
          charset = tmp.substring(1);
        } else state = LEGACY_VALUE;
        tmp = '';
        continue;
      } else if (state === LEGACY_KEY && (char === '*' || char === '=') && res.length) {
        state = char === '*' ? LEGACY_CHARSET : LEGACY_VALUE;
        res[p] = [tmp, undefined];
        tmp = '';
        continue;
      } else if (!inquote && char === ';') {
        state = LEGACY_KEY;
        decodeTail();
        if (res[p] === undefined) res[p] = tmp;
        else res[p][1] = tmp;
        tmp = '';
        ++p;
        continue;
      } else if (!inquote && (char === ' ' || char === '\t')) continue;
    }
    tmp += char;
  }
  decodeTail();
  if (res[p] === undefined) {
    if (tmp) res[p] = tmp;
  } else res[p][1] = tmp;
  for (const entry of res) if (Array.isArray(entry) && entry[0].toLowerCase() === name) return entry[1];
  return undefined;
}

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * The parameters of a Content-Type value, keyed by lower-cased name.
 *
 * Read the way `Request.formData()` (the WHATWG MIME type parser) and busboy read them, so the guard
 * splits a multipart body on the same boundary the application's parser does: parameters are walked in
 * order, a quoted value keeps any `;` or `=` it holds, the first occurrence of a name wins, and a
 * parameter whose name is not a plain token — `boundary =x`, say — is skipped rather than trimmed into
 * a match. The other parsers' readings, which do trim it or search the header text, are added beside this
 * one by `multipartBoundaries`.
 */
function contentTypeParameters(value) {
  const text = String(value ?? '');
  const params = new Map();
  let i = text.indexOf(';');
  if (i === -1) return params;
  while (i < text.length) {
    i++; // past ';'
    while (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n') i++;
    let end = i;
    while (end < text.length && text[end] !== ';' && text[end] !== '=') end++;
    const name = text.slice(i, end).toLowerCase();
    i = end;
    if (text[i] !== '=') continue;
    i++;
    let val;
    if (text[i] === '"') {
      i++;
      val = '';
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length) i++;
        val += text[i++];
      }
      while (i < text.length && text[i] !== ';') i++;
    } else {
      end = text.indexOf(';', i);
      if (end === -1) end = text.length;
      let last = end;
      while (last > i && (text[last - 1] === ' ' || text[last - 1] === '\t' || text[last - 1] === '\r' || text[last - 1] === '\n')) last--;
      val = text.slice(i, last);
      i = end;
      if (val === '') continue;
    }
    if (TOKEN.test(name) && !params.has(name)) params.set(name, val);
  }
  return params;
}

/**
 * The field name(s) and filename a multipart part's Content-Disposition value declares.
 *
 * Parsed as parameters, not searched for: `name=` also occurs inside `filename=`, parameters come in
 * any order, a value may be quoted — holding `;`, `=` or an escaped `"` — or bare, and parameter names
 * are case-insensitive. Read the way the most permissive real parsers read it, so a value the
 * application's own parser accepts is never filed under a different name here. `filename*` (RFC 5987)
 * takes precedence over `filename`, as it does for those parsers.
 *
 * Every parameter is read, however many there are: stopping early would let a name placed after enough
 * padding go unread. The work is linear in the length of the value, which the body cap already bounds.
 */
export function dispositionFields(value) {
  const text = String(value);
  const names = new Set();
  let filename;
  let extendedFilename;
  let i = text.indexOf(';');
  while (i !== -1 && i < text.length) {
    i++; // past ';'
    while (text[i] === ' ' || text[i] === '\t') i++;
    let key = '';
    while (i < text.length && text[i] !== '=' && text[i] !== ';') key += text[i++];
    key = key.trim().toLowerCase();
    let val = null;
    if (text[i] === '=') {
      i++;
      while (text[i] === ' ' || text[i] === '\t') i++;
      if (text[i] === '"') {
        i++;
        val = '';
        while (i < text.length && text[i] !== '"') {
          if (text[i] === '\\' && i + 1 < text.length) i++;
          val += text[i++];
        }
        i++; // past the closing quote
        while (i < text.length && text[i] !== ';') i++;
      } else {
        let bare = '';
        while (i < text.length && text[i] !== ';') bare += text[i++];
        val = bare.trim();
      }
    }
    if (val !== null) {
      if (key === 'name') names.add(val);
      else if (key === 'filename') filename = val;
      else if (key === 'filename*') extendedFilename = decodeExtendedValue(val);
    }
    i = i < text.length && text[i] === ';' ? i : -1;
  }

  return { names: [...names], filename: extendedFilename ?? filename };
}

/** An RFC 5987 `charset'language'percent-encoded` value, decoded; the raw text if it is not one. */
function decodeExtendedValue(value) {
  const match = /^([^']*)'[^']*'(.*)$/.exec(value);
  if (!match) return value;
  try {
    return decodeURIComponent(match[2]);
  } catch {
    return match[2];
  }
}


function defaultBlockResponse(result) {
  return new Response(
    JSON.stringify({
      error: 'Blocked by Patchstack WAF',
      message: result.message,
      timestamp: new Date().toISOString()
    }),
    { status: 403, headers: { 'content-type': 'application/json' } }
  );
}

/**
 * Returns a guard `(request) => Promise<Response|null>`. A `Response` means blocked;
 * `null` means allowed — the caller should proceed to its handler. Accepts either a
 * rules bundle (`{ firewall, whitelists, whitelist_keys }`) or a `RuleEngine` instance.
 * Fails open: a rule that throws never blocks the request.
 */
export function createFetchMiddleware(rulesData, options = {}) {
  const engine =
    rulesData && typeof rulesData.evaluate === 'function'
      ? rulesData
      : new RuleEngine(rulesData);

  const guard = async (request) => {
    let req;
    let result;
    try {
      req = await fromFetchRequest(request, options); // shaping inside the try — a bad/relative request.url must fail open
      if (req._bodyInspectionSkip) {
        notify(options.onSkip, { phase: 'request', reason: req._bodyInspectionSkip }, 'onSkip');
      }
      result = evaluateFetchRequest(engine, req);
      for (const reason of result.skips ?? []) {
        notify(options.onSkip, { phase: 'request', reason }, 'onSkip');
      }
    } catch (err) {
      notify(options.onError, err, 'onError');
      return null; // fail open
    }

    if (result.blocked) {
      // Contained: this runs after the block decision and before the block response is built, so an
      // escaping throw would replace the 403 with the callback's exception — reporting code deciding
      // the enforcement outcome.
      notify(options.onBlock, {
        rule: result.rule,
        message: result.message,
        request: { method: req.method, url: req.url, ip: req.ip }
      }, 'onBlock');
      return (options.response || defaultBlockResponse)(result);
    }

    return null;
  };

  guard.engine = engine;
  return guard;
}

/**
 * Wrap a fetch handler so every request is screened first. One-line hook:
 *   export default { fetch: wrapFetchHandler(app.fetch, rulesData) }
 */
export function wrapFetchHandler(handler, rulesData, options = {}) {
  const guard = createFetchMiddleware(rulesData, options);
  const wrapped = async (request, ...rest) => {
    const blocked = await guard(request);
    return blocked ?? handler(request, ...rest);
  };
  wrapped.engine = guard.engine;
  return wrapped;
}
