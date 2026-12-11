import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { BodyReadError, readBoundedBody } from '../../src/protect/runtime.js';

const sign = (bytes: Uint8Array) => createHmac('sha256', 'test-key').update(bytes).digest('hex');

async function handleWebhook(request: Request) {
  try {
    const bytes = await readBoundedBody(request.body, { maxBytes: 16, timeoutMs: 200 });
    return new Response(null, { status: sign(bytes) === request.headers.get('x-signature') ? 204 : 401 });
  } catch (error) {
    if (error instanceof BodyReadError) return new Response(null, { status: error.status });
    throw error;
  }
}

describe('bounded raw bodies', () => {
  it('preserves arbitrary wire bytes for verification at the route boundary', async () => {
    const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0xff, 0, 0x0d, 0x0a);
    const response = await handleWebhook(new Request('https://localhost/webhook', {
      method: 'POST', body: bytes, headers: { 'x-signature': sign(bytes) },
    }));
    expect(response.status).toBe(204);
  });

  it('returns an empty view for an absent body', async () => {
    await expect(readBoundedBody(null, { maxBytes: 1 })).resolves.toEqual(new Uint8Array());
  });

  it('accepts a Node byte stream at the exact limit', async () => {
    const stream = Readable.toWeb(Readable.from([Buffer.from([1, 2]), Buffer.from([3])])) as ReadableStream<Uint8Array>;
    await expect(readBoundedBody(stream, { maxBytes: 3 })).resolves.toEqual(Uint8Array.of(1, 2, 3));
  });

  it('measures body bytes independently of headers', async () => {
    const bytes = new Uint8Array(17);
    const response = await handleWebhook(new Request('https://localhost/webhook', {
      method: 'POST', body: bytes, headers: { 'content-length': '1', 'x-signature': sign(bytes) },
    }));
    expect(response.status).toBe(413);
  });

  it('cancels a stalled stream without waiting on the other tee branch', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const [body, other] = new ReadableStream<Uint8Array>({ cancel }).tee();
      const read = readBoundedBody(body, { maxBytes: 10, timeoutMs: 30 });
      const rejected = expect(read).rejects.toMatchObject({ name: 'BodyReadError', reason: 'timeout', status: 408 });
      await vi.advanceTimersByTimeAsync(30);
      await rejected;
      expect(body.locked).toBe(false);
      await other.cancel();
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks the monotonic deadline while chunks are already available', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(101).mockReturnValueOnce(131);
    try {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1));
          controller.enqueue(Uint8Array.of(2));
        },
        cancel,
      });
      await expect(readBoundedBody(body, { maxBytes: 10, timeoutMs: 30 })).rejects.toMatchObject({ reason: 'timeout' });
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it('rejects invalid deadline values before locking the stream', async () => {
    const body = new ReadableStream();
    await expect(readBoundedBody(body, { maxBytes: 10, timeoutMs: 2 ** 31 })).rejects.toThrow(/timeoutMs/);
    expect(body.locked).toBe(false);
  });

  it('enforces the deadline on a source that is always ready, without relying on the timer', async () => {
    // Each clock reading advances 10 ms. The source never stalls, so only the per-read check can stop it.
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10));
    try {
      const one = new Uint8Array(1024);
      const body = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(one); } });
      await expect(readBoundedBody(body, { maxBytes: 1024 * 1024, timeoutMs: 50 })).rejects.toMatchObject({ reason: 'timeout', status: 408 });
      expect(body.locked).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it.each([Number.NaN, Infinity, 0, -1, 1.5, '16', undefined])('rejects a byte limit of %s before locking the stream', async maxBytes => {
    // A closed stream: if validation regressed, the read would finish at once rather than hang.
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    await expect(readBoundedBody(body, { maxBytes: maxBytes as number })).rejects.toBeInstanceOf(TypeError);
    expect(body.locked).toBe(false);
  });

  it('returns exactly the received bytes in their own buffer, ready for WebCrypto', async () => {
    const payload = new TextEncoder().encode('{"event":"paid"}');
    const bytes = await readBoundedBody(new Request('https://localhost/', { method: 'POST', body: payload }).body, { maxBytes: 1 << 20 });
    expect(bytes.byteOffset).toBe(0);
    expect(bytes.buffer.byteLength).toBe(payload.byteLength);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('test-key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    const signature = await crypto.subtle.sign('HMAC', key, payload);
    // Verify over `.buffer`: WebCrypto honours a view's offset and length, so only this catches padding.
    await expect(crypto.subtle.verify('HMAC', key, signature, bytes.buffer)).resolves.toBe(true);
  });
});
