import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { JsonBodyError, readBoundedJsonBody } from '../../src/protect/bounded-json-body.js';

const encoder = new TextEncoder();
const limits = { maxBytes: 128, maxDepth: 8, maxTokens: 40 };

function chunks(...values: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const value of values) controller.enqueue(value);
      controller.close();
    },
  });
}

function body(text: string) {
  return chunks(encoder.encode(text));
}

function failure(reason: string, status = 413) {
  return expect.objectContaining({ name: 'JsonBodyError', reason, status });
}

describe('readBoundedJsonBody', () => {
  it('returns the original JSON text and accepts each exact limit', async () => {
    const text = ' { "name" : [ "demo" ] }\n';
    await expect(readBoundedJsonBody(body(text), {
      maxBytes: encoder.encode(text).byteLength,
      maxDepth: 2,
      maxTokens: 7,
    })).resolves.toBe(text);
  });

  it('returns empty text for an absent body or an empty byte stream', async () => {
    await expect(readBoundedJsonBody(null, limits)).resolves.toBe('');
    await expect(readBoundedJsonBody(chunks(), limits)).resolves.toBe('');
  });

  it('does not count punctuation within strings as structural tokens', async () => {
    const text = JSON.stringify({ note: '[[\"\\}}', ok: true });
    await expect(readBoundedJsonBody(body(text), { ...limits, maxDepth: 1, maxTokens: 9 })).resolves.toBe(text);
  });

  it('ends a string at the quote after an escaped backslash', async () => {
    // If `\\"` were read as an escaped quote, the nesting after it would hide inside the string.
    const text = JSON.stringify(['\\', [[0]]]);
    await expect(readBoundedJsonBody(body(text), { ...limits, maxDepth: 3 })).resolves.toBe(text);
    await expect(readBoundedJsonBody(body(text), { ...limits, maxDepth: 2 })).rejects.toEqual(failure('depth'));
  });

  it('does not let unmatched closers buy back nesting depth', async () => {
    await expect(readBoundedJsonBody(body(']]]]][[[0]]]'), { ...limits, maxDepth: 2 })).rejects.toEqual(failure('depth'));
  });

  it('treats each numeric, boolean, or null scalar as one token', async () => {
    const text = '[-12.5e+2, true, null, false]';
    await expect(readBoundedJsonBody(body(text), { ...limits, maxTokens: 9 })).resolves.toBe(text);
  });

  it('decodes UTF-8 split across chunks and counts wire bytes', async () => {
    const text = '"€🙂"';
    const bytes = encoder.encode(text);
    const stream = () => chunks(bytes.slice(0, 2), bytes.slice(2, 6), bytes.slice(6));
    await expect(readBoundedJsonBody(stream(), { ...limits, maxBytes: bytes.byteLength })).resolves.toBe(text);
    await expect(readBoundedJsonBody(stream(), { ...limits, maxBytes: bytes.byteLength - 1 })).rejects.toEqual(failure('bytes'));
  });

  it('accepts Node Buffer and cross-realm Uint8Array chunks', async () => {
    const last = runInNewContext('new Uint8Array([125])');
    await expect(readBoundedJsonBody(chunks(Buffer.from('{'), last), limits)).resolves.toBe('{}');
  });

  it('counts only the bytes in view for a chunk that shares a larger buffer', async () => {
    const backing = encoder.encode('xxxx[1]yyyy');
    await expect(readBoundedJsonBody(chunks(backing.subarray(4, 7)), { ...limits, maxBytes: 3 })).resolves.toBe('[1]');
  });

  it('reads a native Node stream adapted with Readable.toWeb', async () => {
    const source = Readable.from([Buffer.from('{"a":'), Buffer.from('[1]}')]);
    await expect(readBoundedJsonBody(Readable.toWeb(source) as ReadableStream<Uint8Array>, limits)).resolves.toBe('{"a":[1]}');
  });

  it('rejects text chunks and cancels the stream', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({ start(controller) { controller.enqueue('{}'); }, cancel });
    await expect(readBoundedJsonBody(stream as ReadableStream<Uint8Array>, limits)).rejects.toThrow(/Uint8Array/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('rejects non-byte views', async () => {
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint16Array([123, 125])); } });
    await expect(readBoundedJsonBody(stream, limits)).rejects.toThrow(/Uint8Array/);
  });

  it('preserves a valid body spanning many small chunks and buffer growth', async () => {
    const text = JSON.stringify('a'.repeat(8_200));
    const parts = Array.from(encoder.encode(text), byte => Uint8Array.of(byte));
    await expect(readBoundedJsonBody(chunks(...parts), { ...limits, maxBytes: 9_000 })).resolves.toBe(text);
  });

  it('handles a UTF-8 BOM like Request.text()', async () => {
    const bytes = encoder.encode('\uFEFF[]');
    await expect(readBoundedJsonBody(chunks(bytes), { ...limits, maxBytes: bytes.byteLength })).resolves.toBe('[]');
    await expect(readBoundedJsonBody(chunks(bytes), { ...limits, maxBytes: bytes.byteLength - 1 })).rejects.toEqual(failure('bytes'));
  });

  it('rejects truncated or invalid UTF-8', async () => {
    await expect(readBoundedJsonBody(chunks(Uint8Array.of(0xe2, 0x82)), limits)).rejects.toEqual(failure('invalid-utf8', 400));
    await expect(readBoundedJsonBody(chunks(Uint8Array.of(0xff)), limits)).rejects.toBeInstanceOf(JsonBodyError);
  });

  it('rejects overlong encodings and UTF-8 encoded surrogates', async () => {
    // 0xC0 0xA2 is an overlong '"'; 0xED 0xA0 0x80 encodes the lone surrogate U+D800.
    const overlong = chunks(encoder.encode('["'), Uint8Array.of(0xc0, 0xa2), encoder.encode(',[[[0]]]"]'));
    await expect(readBoundedJsonBody(overlong, limits)).rejects.toEqual(failure('invalid-utf8', 400));
    const surrogate = chunks(encoder.encode('"'), Uint8Array.of(0xed, 0xa0, 0x80), encoder.encode('"'));
    await expect(readBoundedJsonBody(surrogate, limits)).rejects.toEqual(failure('invalid-utf8', 400));
  });

  it('rejects a body over its depth budget before a caller can decode it', async () => {
    const decode = vi.fn();
    await expect(readBoundedJsonBody(body('[[[0]]]'), { ...limits, maxDepth: 2 }).then(decode)).rejects.toEqual(failure('depth'));
    expect(decode).not.toHaveBeenCalled();
  });

  it('rejects a flat body over its token budget before a caller can decode it', async () => {
    const decode = vi.fn();
    await expect(readBoundedJsonBody(body('[1,2,3]'), { ...limits, maxTokens: 6 }).then(decode)).rejects.toEqual(failure('tokens'));
    expect(decode).not.toHaveBeenCalled();
  });

  it('leaves semantic and syntax validation to the chosen decoder', async () => {
    await expect(readBoundedJsonBody(body('{ "name":'), limits)).resolves.toBe('{ "name":');
  });

  it('cancels and unlocks the stream when the byte budget is exceeded', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('['));
        controller.enqueue(encoder.encode('0]'));
      },
      cancel,
    });
    await expect(readBoundedJsonBody(stream, { ...limits, maxBytes: 2 })).rejects.toEqual(failure('bytes'));
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('rejects without waiting for a second tee branch to be consumed', async () => {
    const [stream, sibling] = body('[1,2,3]').tee();
    try {
      await expect(readBoundedJsonBody(stream, { ...limits, maxBytes: 2 })).rejects.toEqual(failure('bytes'));
    } finally {
      await sibling.cancel();
    }
  });

  it('propagates transport failures and releases the reader', async () => {
    const error = new Error('fixture stream aborted');
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.error(error); } });
    await expect(readBoundedJsonBody(stream, limits)).rejects.toBe(error);
    expect(stream.locked).toBe(false);
  });

  it('validates limits before acquiring a reader', async () => {
    const stream = body('{}');
    const read = vi.spyOn(stream, 'getReader');
    await expect(readBoundedJsonBody(stream, { ...limits, maxBytes: Number.POSITIVE_INFINITY })).rejects.toThrow(/maxBytes/);
    await expect(readBoundedJsonBody(stream, { ...limits, maxDepth: 0 })).rejects.toThrow(/maxDepth/);
    await expect(readBoundedJsonBody(stream, { ...limits, maxTokens: 1.5 })).rejects.toThrow(/maxTokens/);
    expect(read).not.toHaveBeenCalled();
  });
});
