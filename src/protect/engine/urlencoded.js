// An `application/x-www-form-urlencoded` body read into name/value pairs, as Node's `URLSearchParams` and
// `querystring` read it, in time linear in its length.

const decoder = new TextDecoder();

const hexValue = (code) => {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
};

const VALID_ESCAPE = /%[0-9A-Fa-f]{2}/;

// A lone surrogate read as U+FFFD, as a USVString is.
const wellFormed = (text) => (typeof text.toWellFormed === 'function' ? text.toWellFormed() : text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd'));

// One name or value: `+` read as a space and, when it holds a valid `%XX`, percent-decoded as Node's
// `querystring.unescape` does it: `decodeURIComponent`, or where that throws (an invalid `%` or invalid
// UTF-8), each `%XX` as its byte, an invalid `%` kept, every other character as the low byte of its code,
// and the bytes read as UTF-8.
function decodeComponent(text) {
  if (text.indexOf('+') !== -1) text = text.replace(/\+/g, ' ');
  if (!VALID_ESCAPE.test(text)) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    const out = new Uint8Array(text.length);
    let length = 0;
    for (let i = 0; i < text.length; i++) {
      let code = text.charCodeAt(i);
      if (code === 0x25 && i < text.length - 2) {
        const high = hexValue(text.charCodeAt(i + 1));
        const low = high === -1 ? -1 : hexValue(text.charCodeAt(i + 2));
        if (low !== -1) {
          code = (high << 4) | low;
          i += 2;
        }
      }
      out[length++] = code & 0xff;
    }
    return decoder.decode(out.subarray(0, length));
  }
}

/**
 * The name/value pairs of a form body, in order: split on `&`, empty pieces skipped, each split at its first
 * `=` (none gives an empty value), then decoded. The same pairs Node's `new URLSearchParams(text)` gives.
 *
 * @param {string} text
 * @returns {Array<[string, string]>}
 */
export function formPairs(text) {
  const pairs = [];
  const source = wellFormed(String(text));
  let start = 0;
  while (start <= source.length) {
    let end = source.indexOf('&', start);
    if (end === -1) end = source.length;
    if (end > start) {
      const piece = source.slice(start, end);
      const equals = piece.indexOf('=');
      pairs.push(equals === -1 ? [decodeComponent(piece), ''] : [decodeComponent(piece.slice(0, equals)), decodeComponent(piece.slice(equals + 1))]);
    }
    start = end + 1;
  }
  return pairs;
}

/** Pairs written back as a form body that `formPairs` reads into the same pairs. */
export function formText(pairs) {
  return pairs.map(([name, value]) => `${encodeURIComponent(wellFormed(name))}=${encodeURIComponent(wellFormed(value))}`).join('&');
}
