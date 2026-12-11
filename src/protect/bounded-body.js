const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const arrayKind = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get;
const arrayByteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength').get;
const MAX_TIMER_MS = 2_147_483_647;

export class BodyReadError extends Error {
  constructor(reason) {
    const timedOut = reason === 'timeout';
    super(timedOut ? 'Body read deadline exceeded' : 'Body exceeds the configured byte limit');
    this.name = 'BodyReadError';
    this.reason = reason;
    this.status = timedOut ? 408 : 413;
  }
}

/** Consume an exclusively owned byte stream without decoding it. Returns a view on the growth buffer. */
export async function readBodyView(body, limits) {
  const { maxBytes, timeoutMs } = limits ?? {};
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('maxBytes must be a positive safe integer');
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS)) {
    throw new TypeError(`timeoutMs must be an integer from 1 to ${MAX_TIMER_MS}`);
  }
  if (body === null) return new Uint8Array(0);

  const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
  const reader = body.getReader();
  let cancelled = false;
  function cancel() {
    if (cancelled) return;
    cancelled = true;
    // A tee can wait for its other branch before fulfilling cancellation.
    void reader.cancel().catch(() => {});
  }
  const timer = timeoutMs === undefined ? undefined : setTimeout(cancel, timeoutMs);
  let buffer = new Uint8Array(0);
  let bytes = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      // A stream that is continuously ready can keep the timer from running between reads.
      if (cancelled || (timer !== undefined && performance.now() >= deadline)) throw new BodyReadError('timeout');
      if (done) {
        finished = true;
        return buffer.subarray(0, bytes);
      }
      if (arrayKind.call(value) !== 'Uint8Array') throw new TypeError('Body must produce Uint8Array chunks');
      const chunkBytes = arrayByteLength.call(value);
      if (chunkBytes > maxBytes - bytes) throw new BodyReadError('bytes');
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
    if (timer !== undefined) clearTimeout(timer);
    if (!finished) cancel();
    reader.releaseLock();
  }
}

/** Consume an exclusively owned byte stream and return exactly its bytes, in their own ArrayBuffer. */
export async function readBoundedBody(body, limits) {
  const view = await readBodyView(body, limits);
  // Callers verify signatures over `.buffer`; a view on a larger growth buffer would carry padding.
  return view.byteLength === view.buffer.byteLength ? view : view.slice();
}
