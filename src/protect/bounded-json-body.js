const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const arrayKind = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
const arrayByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength').get;

function positiveLimit(name, value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

export class JsonBodyError extends Error {
  constructor(reason) {
    const encodingError = reason === 'invalid-utf8';
    super(encodingError ? 'JSON input must be valid UTF-8' : 'JSON input exceeds configured limits');
    this.name = 'JsonBodyError';
    this.reason = reason;
    this.status = encodingError ? 400 : 413;
  }
}

function decode(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) throw new JsonBodyError('invalid-utf8');
    throw error;
  }
}

function whitespace(char) {
  return char === ' ' || char === '\n' || char === '\r' || char === '\t';
}

function punctuation(char) {
  return char === '{' || char === '}' || char === '[' || char === ']' || char === ',' || char === ':';
}

function checkStructure(text, maxDepth, maxTokens) {
  let depth = 0;
  let tokens = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (whitespace(char)) continue;
    if (++tokens > maxTokens) throw new JsonBodyError('tokens');

    if (char === '"') {
      // Quoted delimiters are data, including an escaped quote or backslash.
      while (++index < text.length && text[index] !== '"') {
        if (text[index] === '\\') index++;
      }
    } else if (char === '{' || char === '[') {
      if (++depth > maxDepth) throw new JsonBodyError('depth');
    } else if (char === '}' || char === ']') {
      depth = Math.max(0, depth - 1);
    } else if (char !== ',' && char !== ':') {
      // A scalar run is one token. The application parser validates its syntax.
      while (index + 1 < text.length) {
        const next = text[index + 1];
        if (whitespace(next) || punctuation(next) || next === '"') break;
        index++;
      }
    }
  }
}

/** Read an exclusively owned byte stream before passing its text to a JSON decoder. */
export async function readBoundedJsonBody(body, limits) {
  const maxBytes = positiveLimit('maxBytes', limits?.maxBytes);
  const maxDepth = positiveLimit('maxDepth', limits?.maxDepth);
  const maxTokens = positiveLimit('maxTokens', limits?.maxTokens);
  if (body === null) return '';

  const reader = body.getReader();
  let buffer = new Uint8Array(0);
  let bytes = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (arrayKind.call(value) !== 'Uint8Array') throw new TypeError('JSON body must produce Uint8Array chunks');
      const chunkBytes = arrayByteLength.call(value);
      if (chunkBytes > maxBytes - bytes) throw new JsonBodyError('bytes');
      const required = bytes + chunkBytes;
      if (required > buffer.byteLength) {
        const expanded = new Uint8Array(Math.min(maxBytes, Math.max(4_096, required, 2 * buffer.byteLength)));
        expanded.set(buffer.subarray(0, bytes));
        buffer = expanded;
      }
      buffer.set(value, bytes);
      bytes = required;
    }
  } finally {
    // Cancellation may wait on another branch of a tee. Admission cannot wait for that branch.
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  const text = decode(buffer.subarray(0, bytes));
  checkStructure(text, maxDepth, maxTokens);
  return text;
}
