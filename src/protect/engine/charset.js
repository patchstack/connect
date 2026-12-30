// A request body read in the charset its Content-Type declares, as the body parsers read it. Express's
// parsers decode through iconv-lite in the declared charset, so a body screened as UTF-8 alone is not
// the text the application parses. Runs on Node and on the edge: TextDecoder only, no Buffer.
import { formPairs, formText } from './urlencoded.js';

/**
 * Every `charset` parameter value of a Content-Type value, in order, parsed the way the `content-type`
 * package parses parameters: a quoted value unescaped, an unquoted one up to the next `;` with the
 * whitespace around it dropped, names in any case.
 *
 * @param {unknown} contentType
 * @returns {string[]}
 */
export function charsetParameters(contentType) {
  const header = String(contentType ?? '');
  const len = header.length;
  const found = [];
  let index = header.indexOf(';');
  if (index === -1) return found;
  parameter: while (index < len) {
    index = skipSpace(header, index + 1, len);
    const keyStart = index;
    while (index < len) {
      const code = header.charCodeAt(index);
      if (code === 59 /* ; */) continue parameter;
      if (code === 61 /* = */) {
        const key = header.slice(keyStart, trimEnd(header, keyStart, index)).toLowerCase();
        index = skipSpace(header, index + 1, len);
        let value;
        if (index < len && header.charCodeAt(index) === 34 /* " */) {
          index++;
          value = '';
          while (index < len) {
            const c = header.charCodeAt(index++);
            if (c === 34) break;
            if (c === 92 /* \ */ && index < len) {
              value += header[index++];
              continue;
            }
            value += String.fromCharCode(c);
          }
          while (index < len && header.charCodeAt(index) !== 59) index++;
        } else {
          const valueStart = index;
          while (index < len && header.charCodeAt(index) !== 59) index++;
          value = header.slice(valueStart, trimEnd(header, valueStart, index));
        }
        if (key === 'charset') found.push(value);
        continue parameter;
      }
      index++;
    }
  }
  return found;
}

function skipSpace(text, index, len) {
  while (index < len && (text.charCodeAt(index) === 32 || text.charCodeAt(index) === 9)) index++;
  return index;
}

function trimEnd(text, start, end) {
  while (end > start && (text.charCodeAt(end - 1) === 32 || text.charCodeAt(end - 1) === 9)) end--;
  return end;
}

/**
 * The charsets a body parser could read the body in, distinct: the first `charset` parameter (Express 5's
 * parsers keep the first) and the last (Express 4's keep the last). Empty when none is declared.
 *
 * @returns {string[]}
 */
export function declaredCharsets(contentType) {
  const all = charsetParameters(contentType);
  if (all.length === 0) return [];
  const first = all[0];
  const last = all[all.length - 1];
  return first === last ? [first] : [first, last];
}

/** A charset name as iconv-lite matches it: lower case, letters and digits only, a `:YYYY` suffix dropped. */
export function canonicalCharset(label) {
  return String(label).toLowerCase().replace(/:\d{4}$|[^0-9a-z]/g, '');
}

const UTF8 = new Set(['utf8', 'unicode11utf8']);
const UTF16LE = new Set(['utf16le', 'ucs2']);
const UTF32LE = new Set(['utf32le', 'ucs4le']);
const UTF32BE = new Set(['utf32be', 'ucs4be']);
const UTF32 = new Set(['utf32', 'ucs4']);

/** Whether `label` names UTF-8 as iconv-lite reads it, so reading in it is reading as UTF-8. */
export function isUtf8Charset(label) {
  return UTF8.has(canonicalCharset(label));
}

/**
 * `bytes` read in the charset `label` as iconv-lite reads it, or null when no decoder here reads that
 * charset.
 *
 * The Unicode charsets follow iconv-lite: a leading byte-order mark is dropped after decoding in the
 * declared byte order, and `utf-16` or `utf-32` with no byte order takes it from a byte-order mark. With
 * none, iconv-lite guesses it from the first bytes it receives, which depend on how the request arrived,
 * so both byte orders are returned. A single-byte charset is read by TextDecoder, whose tables agree with
 * iconv-lite's on every byte below 0x80. Any other charset is not read: the multi-byte East Asian ones,
 * whose tables pair bytes differently in the two, and the ones TextDecoder does not know.
 *
 * @param {Uint8Array} bytes
 * @param {string} label
 * @returns {string[] | null}
 */
export function decodeInCharset(bytes, label) {
  const name = canonicalCharset(label);
  if (UTF8.has(name)) return [withoutBom(decode('utf-8', bytes))];
  if (UTF16LE.has(name)) return [withoutBom(decode('utf-16le', bytes))];
  if (name === 'utf16be') return [withoutBom(decode('utf-16be', bytes))];
  if (name === 'utf16') {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return [withoutBom(decode('utf-16le', bytes))];
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return [withoutBom(decode('utf-16be', bytes))];
    return [decode('utf-16le', bytes), decode('utf-16be', bytes)];
  }
  if (UTF32LE.has(name)) return [withoutBom(utf32(bytes, true))];
  if (UTF32BE.has(name)) return [withoutBom(utf32(bytes, false))];
  if (UTF32.has(name)) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0) return [withoutBom(utf32(bytes, true))];
    if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff) return [withoutBom(utf32(bytes, false))];
    return [utf32(bytes, true), utf32(bytes, false)];
  }
  let decoder;
  try {
    decoder = new TextDecoder(String(label), { ignoreBOM: true });
  } catch {
    return null;
  }
  return SINGLE_BYTE.test(decoder.encoding) ? [decoder.decode(bytes)] : null;
}

const SINGLE_BYTE = /^(?:windows-12\d\d|windows-874|iso-8859-\d+(?:-i)?|koi8-[ru]|ibm866|macintosh|x-mac-cyrillic)$/;

// UTF-16 drops a last odd byte, as iconv-lite does.
function decode(encoding, bytes) {
  const whole = encoding === 'utf-8' ? bytes : bytes.subarray(0, bytes.length - (bytes.length % 2));
  try {
    return new TextDecoder(encoding, { ignoreBOM: true }).decode(whole);
  } catch {
    return '';
  }
}

const withoutBom = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

// UTF-32 as iconv-lite reads it: a code point past U+10FFFF is U+FFFD, and so are bytes short of a unit.
function utf32(bytes, littleEndian) {
  let out = '';
  let i = 0;
  for (; i + 3 < bytes.length; i += 4) {
    const cp = littleEndian
      ? (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0
      : (bytes[i + 3] | (bytes[i + 2] << 8) | (bytes[i + 1] << 16) | (bytes[i] << 24)) >>> 0;
    out += String.fromCodePoint(cp > 0x10ffff ? 0xfffd : cp);
  }
  if (i < bytes.length) out += '\ufffd';
  return out;
}

const MULTIPART = /^\s*multipart\/form-data\s*(?:;|$)/i;
const URLENCODED = /^\s*application\/x-www-form-urlencoded\s*(?:;|$)/i;
// A cheap gate for the part-charset reading, which reads each part's headers: `charset`, with the spaces,
// tabs and quotes the dicer-based parsers drop from a parameter name anywhere in it.
const PART_CHARSET = /c[ \t"]*h[ \t"]*a[ \t"]*r[ \t"]*s[ \t"]*e[ \t"]*t/i;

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
  if (MULTIPART.test(type) && PART_CHARSET.test(utf8)) readings.push({ text: latin1(bytes), partCharsets: true });
  return { text: texts[0], readings, unreadCharset };
}

// A form body with each value's `&#NNN;` references read as the characters they name, as `qs` reads them
// with `interpretNumericEntities`; null when no value holds one.
function withCharacterReferences(text) {
  if (!text.includes('#')) return null;
  let changed = false;
  const pairs = formPairs(text).map(([key, value]) => {
    const read = value.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)));
    if (read !== value) changed = true;
    return [key, read];
  });
  return changed ? formText(pairs) : null;
}

// The bytes as latin1, one character per byte. TextDecoder's `latin1` is windows-1252, which reads
// 0x80-0x9F as other characters, so the characters are made here.
function latin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return out;
}
