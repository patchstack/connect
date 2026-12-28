// Request-body content decoding, so a body sent under a `Content-Encoding` is screened as the
// application reads it.
//
// Node's zlib is used where it loads; it decodes everything a Node body parser does, zstd included where
// the running Node has it. Elsewhere (the edge build, where `node:zlib` is stubbed out) the WHATWG
// `DecompressionStream` is used, which decodes the formats that runtime supports.
//
// Decoding is bounded twice: output stops at the body byte limit (`maxBytes`, counted in decoded bytes),
// and at `MAX_DECODE_RATIO` decoded bytes per received byte once output passes `RATIO_FLOOR_BYTES`.
// Whatever was decoded before a bound is still screened, the way a body longer than the cap has its
// beginning screened.

/** Decoded bytes allowed per received byte, past the floor below. */
export const MAX_DECODE_RATIO = 200;
/** Output any body may decode to whatever its compression ratio. */
export const RATIO_FLOOR_BYTES = 64 * 1024;
/** Codings applied one over another that are decoded; a longer list is reported as not decodable. */
export const MAX_CODINGS = 3;

const GZIP_CODINGS = new Set(['gzip', 'x-gzip']);

/**
 * The content codings a `Content-Encoding` value lists, lower-cased, in the order they were applied.
 * `identity` and empty members are left out, so an empty list means the body is not encoded.
 */
export function requestCodings(value) {
  if (value === undefined || value === null || value === '') return [];
  const raw = Array.isArray(value) ? value.join(',') : String(value);
  const out = [];
  for (const member of raw.split(',')) {
    const coding = member.trim().toLowerCase();
    if (coding !== '' && coding !== 'identity') out.push(coding);
  }
  return out;
}

let zlibModule;
function loadZlib() {
  // Loaded once, on the first encoded body. A runtime without it resolves to null.
  zlibModule ??= import('node:zlib').then((m) => {
    const zlib = m.default ?? m;
    // An edge build's stand-in for node:zlib has no exports.
    return typeof zlib?.createGunzip === 'function' ? zlib : null;
  }, () => null);
  return zlibModule;
}

/**
 * The format a gzip or deflate body is framed in, read from its first bytes the way Node's `createUnzip`
 * reads it, or null when it is neither: a body parser refuses such a body rather than decoding it.
 */
function sniffDeflateFamily(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gzip';
  // A zlib header: compression method 8 and a header checksum that is a multiple of 31.
  if (bytes.length >= 2 && (bytes[0] & 0x0f) === 8 && ((bytes[0] << 8) | bytes[1]) % 31 === 0) return 'deflate';
  return null;
}

const NOT_FRAMED = Symbol('not framed');

function zlibDecoder(zlib, coding, input, truncated) {
  if (GZIP_CODINGS.has(coding) || coding === 'deflate') {
    const format = sniffDeflateFamily(input);
    if (format === null) return NOT_FRAMED;
    // A stream cut off at the received-byte cap still yields what it holds; a complete one has to end
    // properly, as a body parser requires.
    const flush = truncated ? { finishFlush: zlib.constants.Z_SYNC_FLUSH } : {};
    return format === 'gzip' ? zlib.createGunzip(flush) : zlib.createInflate(flush);
  }
  if (coding === 'br') {
    return zlib.createBrotliDecompress(truncated ? { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH } : {});
  }
  if (coding === 'zstd' && typeof zlib.createZstdDecompress === 'function') return zlib.createZstdDecompress();
  return null;
}

function webFormat(coding, input) {
  if (GZIP_CODINGS.has(coding) || coding === 'deflate') return sniffDeflateFamily(input) ?? NOT_FRAMED;
  if (coding === 'br') return 'brotli';
  return null;
}

function concat(chunks, total) {
  if (chunks.length === 1 && chunks[0].byteLength === total) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Collects decoded output up to `limit` bytes; `add` returns false once a byte past it arrived. */
function collector(limit) {
  const chunks = [];
  let size = 0;
  return {
    add(chunk) {
      const take = Math.min(chunk.byteLength, limit - size);
      if (take > 0) {
        chunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
        size += take;
      }
      return take === chunk.byteLength;
    },
    bytes: () => concat(chunks, size),
  };
}

/** One coding through a Node zlib stream: `{ bytes, status: 'ok' | 'limit' | 'error' }`. */
function decodeWithZlib(stream, input, limit) {
  return new Promise((resolve) => {
    const out = collector(limit);
    let settled = false;
    const settle = (status) => {
      if (settled) return;
      settled = true;
      stream.removeAllListeners('data');
      stream.on('error', () => {});
      stream.destroy();
      resolve({ bytes: out.bytes(), status });
    };
    stream.on('data', (chunk) => {
      if (!out.add(chunk)) settle('limit');
    });
    stream.on('error', () => settle('error'));
    stream.on('end', () => settle('ok'));
    stream.end(input);
  });
}

/** Input is handed to a `DecompressionStream` in slices this size, so output is checked between them. */
const WEB_SLICE_BYTES = 16 * 1024;

/**
 * One coding through a `DecompressionStream`: as `decodeWithZlib`.
 *
 * The input is written a slice at a time, each write awaited, while the output is read. A runtime that
 * decompresses a whole write before returning then expands at most one slice past the limit.
 */
async function decodeWithWebStream(Decompression, format, input, limit) {
  let stream;
  try {
    stream = new Decompression(format);
  } catch {
    return null;
  }
  const writer = stream.writable.getWriter();
  let stopped = false;
  const pump = (async () => {
    for (let offset = 0; offset < input.byteLength && !stopped; offset += WEB_SLICE_BYTES) {
      await writer.write(input.subarray(offset, offset + WEB_SLICE_BYTES));
    }
    if (!stopped) await writer.close();
  })();
  // A rejection here repeats the reader's error, or follows the cancel below; the reader's outcome is
  // what is acted on.
  pump.catch(() => {});
  const reader = stream.readable.getReader();
  const out = collector(limit);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { bytes: out.bytes(), status: 'ok' };
      if (!out.add(value)) {
        stopped = true;
        void reader.cancel().catch(() => {});
        return { bytes: out.bytes(), status: 'limit' };
      }
    }
  } catch {
    stopped = true;
    return { bytes: out.bytes(), status: 'error' };
  } finally {
    reader.releaseLock();
  }
}

async function decodeOne(coding, input, limit, truncated) {
  const zlib = await loadZlib();
  if (zlib) {
    const stream = zlibDecoder(zlib, coding, input, truncated);
    if (stream === NOT_FRAMED) return { bytes: new Uint8Array(0), status: 'error' };
    return stream ? decodeWithZlib(stream, input, limit) : null;
  }
  // Read off globalThis rather than named directly: Next.js warns, in the consumer's build, on any free
  // reference to a global its Edge Runtime does not list, whether or not the reference is guarded.
  const Decompression = globalThis.DecompressionStream;
  if (typeof Decompression !== 'function') return null;
  const format = webFormat(coding, input);
  if (format === NOT_FRAMED) return { bytes: new Uint8Array(0), status: 'error' };
  return format ? decodeWithWebStream(Decompression, format, input, limit) : null;
}

/**
 * Decode a request body's content codings, last applied first.
 *
 * `bytes` is the body as received, possibly only its beginning (`truncated`). `maxBytes` bounds the
 * decoded output. The result is `{ bytes, skip }`: `skip` is null when the whole body decoded within the
 * bounds, and otherwise names why it did not —
 *
 * - `body-cap`: decoding reached `maxBytes`, or the received bytes were already cut off; `bytes` is the
 *   decoded beginning.
 * - `decode-ratio`: decoding reached the ratio bound; `bytes` is the decoded beginning.
 * - `encoded-body`: a coding this runtime cannot decode, or more than `MAX_CODINGS`; `bytes` is the body
 *   as received.
 * - `decode-failed`: the data is not valid in its declared coding, or ends before its stream does;
 *   `bytes` is what decoded before the error, or the body as received when nothing did.
 */
export async function decodeRequestBody(bytes, codings, { maxBytes, truncated = false }) {
  if (codings.length > MAX_CODINGS) return { bytes, skip: 'encoded-body' };
  const ratioLimit = Math.max(RATIO_FLOOR_BYTES, bytes.byteLength * MAX_DECODE_RATIO);
  const limit = Math.min(maxBytes, ratioLimit);
  // Once a layer stops early, the layers under it decode a cut-off stream: they end early by
  // construction, which is the bound already reported rather than a failure of their own.
  let skip = truncated ? 'body-cap' : null;
  let current = bytes;
  for (let i = codings.length - 1; i >= 0; i--) {
    let decoded;
    try {
      decoded = await decodeOne(codings[i], current, limit, skip !== null);
    } catch {
      decoded = { bytes: new Uint8Array(0), status: 'error' };
    }
    if (decoded === null) return { bytes, skip: 'encoded-body' };
    if (decoded.status === 'limit') {
      skip ??= limit === maxBytes ? 'body-cap' : 'decode-ratio';
    } else if (decoded.status === 'error' && skip === null) {
      if (decoded.bytes.byteLength === 0) return { bytes, skip: 'decode-failed' };
      skip = 'decode-failed';
    }
    current = decoded.bytes;
    if (current.byteLength === 0) break;
  }
  return { bytes: current, skip };
}
