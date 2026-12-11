const DEFAULT_MAX_FRAME_BYTES = 64 * 1024;
// Timer-based EventSource clients can shorten out-of-range delays to one millisecond.
const MAX_RETRY_MS = 2_147_483_647;

function utf8ByteLength(value) {
  let bytes = 0;
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code > 0xffff) bytes += 4;
    else if (code > 0x7ff) bytes += 3;
    else if (code > 0x7f) bytes += 2;
    else bytes += 1;
  }
  return bytes;
}

function ownField(frame, field) {
  return Object.hasOwn(frame, field) ? frame[field] : undefined;
}

/** Serialize structured frames at the application's Server-Sent Events writer. */
export function createSseSerializer({ maxFrameBytes = DEFAULT_MAX_FRAME_BYTES } = {}) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) {
    throw new TypeError('maxFrameBytes must be a positive safe integer');
  }

  return function serializeSseFrame(frame) {
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
      throw new TypeError('SSE frame must be an object');
    }

    const parts = [];
    let remaining = maxFrameBytes - 1; // Reserve the blank line that terminates the frame.
    function requireSpace(bytes) {
      if (bytes > remaining) throw new RangeError('SSE frame exceeds maxFrameBytes');
    }
    function appendLine(prefix, value) {
      const bytes = prefix.length + utf8ByteLength(value) + 1;
      requireSpace(bytes);
      remaining -= bytes;
      parts.push(prefix, value, '\n');
    }
    function appendField(field, multiline = false) {
      const value = ownField(frame, field);
      if (value === undefined) return;
      if (typeof value !== 'string') throw new TypeError(`SSE ${field} must be a string`);
      const prefix = field === 'comment' ? ': ' : `${field}: `;
      requireSpace(prefix.length + value.length + 1);
      if (!multiline) {
        if (/[\r\n\0]/.test(value)) throw new TypeError(`SSE ${field} must be a single line without NUL`);
        appendLine(prefix, value);
        return;
      }

      // EventSource treats CRLF, a lone CR, and a lone LF as line endings.
      let start = 0;
      for (const match of value.matchAll(/\r\n?|\n/g)) {
        appendLine(prefix, value.slice(start, match.index));
        start = match.index + match[0].length;
      }
      appendLine(prefix, value.slice(start));
    }

    appendField('comment', true);
    appendField('event');
    appendField('id');
    const retry = ownField(frame, 'retry');
    if (retry !== undefined) {
      if (!Number.isInteger(retry) || retry < 0 || retry > MAX_RETRY_MS) {
        throw new TypeError(`SSE retry must be an integer from 0 to ${MAX_RETRY_MS} ms`);
      }
      appendLine('retry: ', String(retry));
    }
    appendField('data', true);
    parts.push('\n');
    return parts.join('');
  };
}
