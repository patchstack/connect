// Strict multipart header parsing: how the multipart parsers applications use read a part's headers.
//
// Three parser families are read: busboy 1.x (multer, Express, Next.js server actions), @fastify/busboy
// (and the other dicer-based parsers), and the WHATWG `Request.formData()` of undici (Next.js App
// Router, Hono, Remix, and the other Fetch hosts). Where their readings of a part differ only in how a
// value is decoded (a backslash escape, a `%22`, `filename*` against `filename`), the part is filed under
// each reading. Where the header syntax makes them disagree on which header or parameter names the part,
// whether it is a file, or which charset it is in, the part's header block is marked not strict, and the
// guard answers such a request with 400 in block mode.

// RFC 7230 `tchar`.
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]$/;
// RFC 5987 `attr-char`, as busboy reads an extended value.
const ATTR_CHAR = /^[!#$&+.^_`|~0-9A-Za-z-]$/;
// The characters busboy reads in an extended value's charset.
const CHARSET_CHAR = /^[!#$%&+^_`{}~0-9A-Za-z-]$/;
const HEX = /^[0-9A-Fa-f]{2}$/;

const isToken = (char) => char !== undefined && TOKEN.test(char);
// busboy's `qdtext`: any character but a control character (a tab is allowed), `"` and `\`.
const isQuotedText = (char) => {
  const code = char.charCodeAt(0);
  return code === 9 || (code >= 0x20 && code !== 0x22 && code !== 0x5c && code !== 0x7f);
};

/**
 * busboy's parameter list after a type, as its `parseDisposition` and `parseContentType` read it: `; name=value`
 * pairs, the value a token or a quoted string (a backslash escapes `"` and `\`, and is kept before any other
 * character), whitespace only around the `;`, and the first value of a name kept. `name*` takes an RFC 5987
 * value when `extended`. Every name is counted, so a repeated parameter can be told apart. Null when busboy
 * reads the list as malformed.
 */
function busboyParameters(text, i, extended) {
  const params = new Map();
  const counts = new Map();
  while (i < text.length) {
    while (text[i] === ' ' || text[i] === '\t') i++;
    if (i === text.length) break;
    if (text[i++] !== ';') return null;
    while (text[i] === ' ' || text[i] === '\t') i++;
    if (i === text.length) return null;
    const nameStart = i;
    while (i < text.length && text[i] !== '=') {
      if (!isToken(text[i])) return null;
      i++;
    }
    if (i === text.length) return null;
    let name = text.slice(nameStart, i);
    let value = '';
    if (extended && name.endsWith('*')) {
      const charsetStart = ++i;
      while (i < text.length && text[i] !== "'") {
        if (!CHARSET_CHAR.test(text[i])) return null;
        i++;
      }
      if (i === text.length) return null;
      const charset = text.slice(charsetStart, i++);
      while (i < text.length && text[i] !== "'") i++;
      if (i === text.length) return null;
      i++;
      if (i === text.length) return null;
      let encoded = false;
      while (i < text.length) {
        if (text[i] === '%') {
          if (!HEX.test(text.slice(i + 1, i + 3))) return null;
          const byte = parseInt(text.slice(i + 1, i + 3), 16);
          value += String.fromCharCode(byte);
          if (byte >= 0x80) encoded = true;
          i += 3;
          continue;
        }
        if (!ATTR_CHAR.test(text[i])) break;
        value += text[i++];
      }
      if (encoded) {
        value = decodeInPartCharset(value, charset, otherDecoder(charset));
        if (value === undefined) return null;
      }
    } else {
      i++; // past '='
      if (i === text.length) return null;
      if (text[i] === '"') {
        i++;
        let closed = false;
        while (i < text.length) {
          const char = text[i];
          if (char === '\\') {
            const next = text[i + 1];
            // An escaped `"` or `\` is the character; a backslash before anything else is kept.
            if (next === '"' || next === '\\') {
              value += next;
              i += 2;
              continue;
            }
            value += char;
            i++;
            continue;
          }
          if (char === '"') {
            closed = true;
            i++;
            break;
          }
          if (!isQuotedText(char)) return null;
          value += char;
          i++;
        }
        if (!closed) return null;
      } else {
        const start = i;
        while (i < text.length && isToken(text[i])) i++;
        if (i === start) return null;
        value = text.slice(start, i);
      }
    }
    name = name.toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (!params.has(name)) params.set(name, value);
  }
  return { params, counts };
}

/** busboy's reading of a Content-Disposition value: `{ type, params, counts }`, or null when malformed. */
export function busboyDisposition(value) {
  const text = String(value);
  if (text.length === 0) return null;
  let i = 0;
  while (i < text.length && isToken(text[i])) i++;
  const list = i < text.length ? busboyParameters(text, i, true) : { params: new Map(), counts: new Map() };
  if (list === null) return null;
  return { type: text.slice(0, i).toLowerCase(), ...list };
}

/** busboy's reading of a part's Content-Type value: `{ type, params }`, or null when malformed. */
function busboyContentType(value) {
  const text = String(value);
  let i = 0;
  while (i < text.length && isToken(text[i])) i++;
  if (i === 0 || text[i] !== '/') return null;
  const subtypeStart = ++i;
  while (i < text.length && isToken(text[i])) i++;
  if (i === subtypeStart) return null;
  const list = i < text.length ? busboyParameters(text, i, false) : { params: new Map() };
  if (list === null) return null;
  return { type: text.slice(0, i).toLowerCase(), params: list.params };
}

const LEGACY_KEY = 0;
const LEGACY_VALUE = 1;
const LEGACY_CHARSET = 2;
const LEGACY_LANG = 3;

/**
 * A header value's parameters as the dicer-based parsers read them: a port of @fastify/busboy's
 * `parseParams`. The first entry is the text before the first `;` (the type); each later one is
 * `[name, value]`, or the bare text of a parameter with no `=`. Whitespace outside quotes is dropped,
 * and `name*=charset'lang'value` is read as `name`, decoded. @fastify/busboy 3 (`version` 3) skips what
 * follows a closing quote up to the next `;`, and reads `form-data; name="…"; filename="…"` on a fast
 * path that stops after the filename; 2 does neither. Non-extended values are left as they are when
 * `decode` is false: the text was already decoded.
 */
export function legacyParameters(text, decode = true, version = 3) {
  if (version === 3) {
    const fast = legacyFormData(text);
    if (fast !== undefined) return fast;
  }
  const res = [];
  let state = LEGACY_KEY;
  let charset = '';
  let inquote = false;
  let escaping = false;
  let p = 0;
  let tmp = '';
  const decodeTail = () => {
    if (charset) {
      if (tmp.length) tmp = decodeInPartCharset(tmp.replace(/%[a-fA-F0-9]{2}/g, (m) => String.fromCharCode(parseInt(m.slice(1), 16))), charset);
      charset = '';
    } else if (tmp.length && decode) {
      tmp = decodeInPartCharset(tmp, 'utf-8');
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
          if (version === 3) while (i + 1 < text.length && text[i + 1] !== ';') ++i;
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
  return res;
}

/** @fastify/busboy 3's fast path for a plain `form-data; name="…"` disposition, or undefined. */
function legacyFormData(text) {
  if (!text.startsWith('form-data; name="')) return undefined;
  let valueStart = 17;
  let valueEnd = text.indexOf('"', valueStart);
  if (valueEnd === -1 || text.indexOf('\\', valueStart) !== -1) return undefined;
  const res = ['form-data', ['name', text.slice(valueStart, valueEnd)]];
  let pos = valueEnd + 1;
  while (pos < text.length && text[pos] !== ';') ++pos;
  if (pos === text.length) return res;
  ++pos;
  while (text[pos] === ' ' || text[pos] === '\t') ++pos;
  if (!text.startsWith('filename="', pos)) return undefined;
  valueStart = pos + 10;
  valueEnd = text.indexOf('"', valueStart);
  if (valueEnd === -1 || text.indexOf('\\', valueStart) !== -1) return undefined;
  res.push(['filename', text.slice(valueStart, valueEnd)]);
  return res;
}

/** The value of the first parameter called `name`, in any case, as the dicer-based parsers read it. */
export function legacyParameter(text, name, version = 3) {
  if (String(text).indexOf(';') === -1) return undefined;
  for (const entry of legacyParameters(String(text), true, version)) if (Array.isArray(entry) && entry[0].toLowerCase() === name) return entry[1];
  return undefined;
}

/** The last value of a parameter called `name`, in any case, as @fastify/busboy keeps it. */
function lastLegacy(entries, name) {
  let value;
  for (const entry of entries) if (Array.isArray(entry) && entry[0].toLowerCase() === name) value = entry[1];
  return value;
}

/**
 * undici's reading of a Content-Disposition value (`Request.formData()`): `{ name, filename }`, filename
 * null for a field, or null when undici refuses the body. A quoted value runs to the next `"`, with no
 * escapes, and `%22`, `%0A` and `%0D` read as the characters; `name*` and `filename*` take `utf-8''`
 * values only; the last `name` wins, and `filename*` wins over `filename`.
 */
export function undiciDisposition(value) {
  const text = String(value);
  let i = 0;
  while (i < text.length && isToken(text[i])) i++;
  if (text.slice(0, i).toLowerCase() !== 'form-data') return null;
  let name = null;
  let filename = null;
  let extendedFilename = false;
  while (i < text.length) {
    if (text[i] === ';') i++;
    while (text[i] === ' ' || text[i] === '\t') i++;
    const start = i;
    while (i < text.length && isToken(text[i]) && text[i] !== '=' && text[i] !== '*') i++;
    if (i === start) break;
    const attribute = text.slice(start, i).toLowerCase();
    const extended = text[i] === '*';
    if (extended) i++;
    if (text[i] !== '=') break;
    i++;
    while (text[i] === ' ' || text[i] === '\t') i++;
    let read;
    if (extended) {
      const valueStart = i;
      while (i < text.length && text[i] !== ' ' && text[i] !== ';') i++;
      const raw = text.slice(valueStart, i);
      if (!/^utf-8/i.test(raw)) return null;
      try {
        read = decodeURIComponent(raw.slice(7));
      } catch {
        return null;
      }
    } else if (text[i] === '"') {
      const valueStart = ++i;
      while (i < text.length && text[i] !== '"') i++;
      if (i === text.length) return null;
      read = text.slice(valueStart, i++).replace(/%0A/gi, '\n').replace(/%0D/gi, '\r').replace(/%22/g, '"');
    } else {
      const valueStart = i;
      while (i < text.length && isToken(text[i]) && text[i] !== ';') i++;
      read = text.slice(valueStart, i);
    }
    if (attribute === 'name') name = read;
    else if (attribute === 'filename') {
      if (extended) {
        filename = read;
        extendedFilename = true;
      } else if (!extendedFilename) filename = read;
    }
  }
  // Anything left on the line is not a parameter, and undici refuses the body.
  if (i < text.length || name === null) return null;
  return { name, filename };
}

// A name or filename with the characters the parsers spell differently written one way: undici reads `%22`,
// `%0A` and `%0D` as the characters and keeps backslashes, busboy and @fastify/busboy read a backslash
// escape and keep the `%`. A browser's `a%22b.txt` is one filename, not two.
const sameText = (text) => text.replace(/%22/g, '"').replace(/%0A/gi, '\n').replace(/%0D/gi, '\r').replace(/\\(["\\])/g, '$1');

/**
 * Whether a Content-Disposition value is one the parsers read the same name and file status from. One
 * busboy reads must hold at most one `name` or `name*`, at most one `filename` and one `filename*`, and
 * any `name*` in the `utf-8''` form undici reads. One busboy cannot read (busboy leaves the part out) must
 * be read by each of the other parsers that reads it under the same name, as a file by all or by none:
 * an unescaped quote in a filename, as some clients send it, is one of these.
 */
function strictDisposition(value, busboy, others) {
  if (busboy === null) {
    const read = others.filter(Boolean);
    return read.every((reading) => reading.name === read[0].name && reading.file === read[0].file);
  }
  if (busboy.type !== 'form-data') return true;
  const count = (key) => busboy.counts.get(key) ?? 0;
  if (count('name') + count('name*') > 1 || count('filename') > 1 || count('filename*') > 1) return false;
  if (count('name*') === 1 && !/(?:^|[ \t;])name\*=utf-8''/i.test(value)) return false;
  return true;
}

/**
 * A part's header block read the way the parsers read it.
 *
 * `strict` is false when the block holds a header syntax the parsers disagree on: a line that does not end
 * in CRLF, a line starting with whitespace (busboy reads it as a continuation, undici as a new header), a
 * header name that is not a token or has whitespace before its colon, more than one Content-Disposition
 * or Content-Type, a Content-Disposition `strictDisposition` refuses, or a Content-Type busboy and the
 * dicer-based parsers read different charsets from.
 *
 * `readings` holds each `{ name, filename, file }` a parser files the part under (filename undefined for a
 * field), `types` the media types its Content-Type gives, `charsets` the charsets busboy and @fastify/busboy
 * read its field in, and `base64` whether undici reads its value as base64 (`Content-Transfer-Encoding`).
 * A block that is not strict is read from its first and last Content-Disposition and Content-Type, folded
 * lines joined, and from the last Content-Disposition line undici would read.
 *
 * @param {string} block the header lines, without the blank line that ends them
 * @param {boolean} checked whether the block is a complete part header block that is to be strict
 */
export function readPartHeaders(block, checked) {
  let strict = true;
  const lines = checked ? block.split('\r\n') : block.split(/\r\n|\r|\n/);
  const headers = [];
  const undiciDispositions = [];
  for (const line of lines) {
    if (checked && /[\r\n]/.test(line)) strict = false;
    if (line === '') continue;
    const colon = line.indexOf(':');
    // undici trims the header name, so a line led by whitespace is a header of its own there, and so is a
    // name with whitespace before its colon.
    if (colon !== -1 && line.slice(0, colon).trim().toLowerCase() === 'content-disposition') undiciDispositions.push(line.slice(colon + 1).replace(/^[ \t]+/, ''));
    if (line[0] === ' ' || line[0] === '\t') {
      // busboy and the dicer-based parsers read it as a continuation of the header above.
      if (checked) strict = false;
      if (headers.length > 0) headers[headers.length - 1].value += line;
      continue;
    }
    if (colon === -1 || (checked && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(line.slice(0, colon)))) {
      if (checked) strict = false;
      if (colon === -1) continue;
    }
    // busboy and the dicer-based parsers take the name as it is: `Content-Type :` is another header there.
    headers.push({ name: line.slice(0, colon).toLowerCase(), value: line.slice(colon + 1).replace(/^[ \t]+/, '') });
  }
  const named = (name) => headers.filter((header) => header.name === name).map((header) => header.value);
  const dispositions = named('content-disposition');
  const contentTypes = named('content-type');
  if (dispositions.length > 1 || contentTypes.length > 1 || undiciDispositions.length > 1) strict = false;
  const encodings = named('content-transfer-encoding');
  const base64 = encodings.length > 0 && encodings[encodings.length - 1].replace(/[ \t]+$/, '') === 'base64';

  // What each parser takes from the part's Content-Type: busboy and @fastify/busboy read the first.
  const types = new Set();
  const charsets = new Set();
  const octetStream = { busboy: false, legacy: false };
  [contentTypes[0], contentTypes[contentTypes.length - 1]].forEach((value, index) => {
    if (value === undefined || (index === 1 && contentTypes.length === 1)) return;
    const busboy = busboyContentType(value);
    const busboyType = busboy ? busboy.type : 'text/plain';
    if (busboyType === 'application/octet-stream') octetStream.busboy = true;
    types.add(/^\s*([^;]*)/.exec(value)[1].trim());
    const busboyCharset = busboy?.params.get('charset');
    const declared = [busboyCharset === undefined ? 'utf-8' : busboyCharset.toLowerCase()];
    for (const version of [2, 3]) {
      const legacy = legacyParameters(value, false, version);
      if (typeof legacy[0] === 'string' && legacy[0].toLowerCase() === 'application/octet-stream') octetStream.legacy = true;
      const legacyCharset = lastLegacy(legacy, 'charset');
      declared.push(legacyCharset === undefined ? 'utf-8' : String(legacyCharset).toLowerCase());
    }
    // busboy and the dicer-based parsers must read the same charset (undici reads every field as UTF-8).
    if (checked && declared.some((charset) => charset !== declared[0])) strict = false;
    declared.forEach((charset) => charsets.add(charset));
  });
  if (charsets.size === 0) charsets.add('utf-8');

  const readings = [];
  const add = (name, filename, file) => {
    if (typeof name !== 'string') return;
    // Each filename as read: a rule on a file's name sees the one each parser gives the app.
    const key = `${sameText(name)}\0${filename === undefined ? '' : filename}`;
    if (!readings.some((r) => r.key === key && r.file === file)) readings.push({ name, filename, file, key });
  };
  const candidates = new Set([dispositions[0], dispositions[dispositions.length - 1]]);
  const undiciValue = undiciDispositions[undiciDispositions.length - 1];
  const undiciRead = undiciValue === undefined ? null : undiciDisposition(undiciValue);
  const undici = undiciRead && { name: undiciRead.name, filename: undiciRead.filename ?? undefined, file: undiciRead.filename !== null };
  for (const value of candidates) {
    if (value === undefined) continue;
    const busboy = busboyDisposition(value);
    if (busboy?.type === 'form-data') {
      const filename = busboy.params.get('filename*') || busboy.params.get('filename') || undefined;
      const name = busboy.params.get('name');
      if (name) add(name, filename, filename !== undefined || octetStream.busboy);
    }
    const legacyReadings = [2, 3].map((version) => {
      const legacy = legacyParameters(value, false, version);
      if (typeof legacy[0] !== 'string' || legacy[0].toLowerCase() !== 'form-data') return null;
      const filename = lastLegacy(legacy, 'filename');
      const name = lastLegacy(legacy, 'name');
      return typeof name === 'string' ? { name, filename, file: filename !== undefined || octetStream.legacy } : null;
    });
    for (const reading of legacyReadings) if (reading) add(reading.name, reading.filename, reading.file);
    if (checked && !strictDisposition(value, busboy, [...legacyReadings, undici])) strict = false;
  }
  if (undici) add(undici.name, undici.filename, undici.file);
  return { strict, readings: readings.map(({ name, filename, file }) => ({ name, filename, file })), types: [...types], charsets: [...charsets], base64 };
}

/**
 * A latin1 string read in `charset` the way @fastify/busboy's `decodeText` reads it: the latin1 family
 * unchanged, UTF-16LE and base64 as such, and every other charset, unknown ones included, as UTF-8. busboy
 * reads the same list alike, and gives `other` the bytes of a charset outside it.
 */
const PART_CHARSETS = new Set(['latin1', 'ascii', 'us-ascii', 'iso-8859-1', 'iso8859-1', 'iso88591', 'iso_8859-1', 'windows-1252', 'iso_8859-1:1987', 'cp1252', 'x-cp1252', 'utf16le', 'utf-16le', 'ucs2', 'ucs-2', 'base64', 'utf-8', 'utf8']);

/** Whether busboy reads `charset` with its own decoder, not TextDecoder: `decodeInPartCharset` gives `other` nothing then. */
export function ownPartCharset(charset) {
  return PART_CHARSETS.has(String(charset).toLowerCase());
}

export function decodeInPartCharset(text, charset, other) {
  const bytes = () => {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  };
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

/** busboy's decoder for a charset outside its own list: TextDecoder, or undefined when it has none. */
export function otherDecoder(charset) {
  return (bytes) => {
    try {
      return new TextDecoder(String(charset).toLowerCase()).decode(bytes);
    } catch {
      return undefined;
    }
  };
}

/**
 * A part value read as base64 the way Node's Buffer reads it, as undici decodes a part sent with
 * `Content-Transfer-Encoding: base64`: characters outside the alphabet are skipped, the URL-safe alphabet
 * is read too, and the value ends at the first `=`. Returns the bytes as a latin1 string.
 */
export function base64Bytes(text) {
  let clean = '';
  for (const char of text) {
    if (char === '=') break;
    if (/[A-Za-z0-9+/]/.test(char)) clean += char;
    else if (char === '-') clean += '+';
    else if (char === '_') clean += '/';
  }
  if (clean.length % 4 === 1) clean = clean.slice(0, -1);
  try {
    return atob(clean + '='.repeat((4 - (clean.length % 4)) % 4));
  } catch {
    return '';
  }
}
