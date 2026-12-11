import { describe, expect, it } from 'vitest';
import { createSseSerializer } from '../../src/protect/sse-serializer.js';

const serialize = createSseSerializer();
const utf8 = new TextEncoder();

describe('SSE serialization', () => {
  it('emits structured control fields and a complete frame', () => {
    expect(serialize({ comment: 'heartbeat', event: 'update', id: 'item-42', retry: 0, data: 'ready' }))
      .toBe(': heartbeat\nevent: update\nid: item-42\nretry: 0\ndata: ready\n\n');
  });

  it('keeps multiline data and comments in their own fields', () => {
    expect(serialize({ data: 'heading\rnotes: blue\r\n\n next\n', comment: 'status\r\nready' }))
      .toBe(': status\n: ready\ndata: heading\ndata: notes: blue\ndata: \ndata:  next\ndata: \n\n');
  });

  it('supports heartbeat-only and metadata-only frames and preserves explicit empty values', () => {
    expect(serialize({ comment: 'heartbeat' })).toBe(': heartbeat\n\n');
    expect(serialize({ id: '', retry: 500 })).toBe('id: \nretry: 500\n\n');
    expect(serialize({ data: '' })).toBe('data: \n\n');
    expect(serialize({ event: '', data: '' })).toBe('event: \ndata: \n\n');
  });

  it.each(['event', 'id'])('rejects line endings and NUL in %s', field => {
    for (const value of ['one\rtwo', 'one\ntwo', 'one\r\ntwo', 'one\0two']) {
      expect(() => serialize({ [field]: value, data: 'normal message' })).toThrow(TypeError);
    }
  });

  it.each([-1, 0.1, NaN, Infinity, 2_147_483_648, Number.MAX_SAFE_INTEGER, '100'])('rejects invalid retry %s', retry => {
    expect(() => serialize({ retry })).toThrow(/0 to 2147483647 ms/);
  });

  it('keeps retry in decimal and preserves a leading space in event text', () => {
    expect(serialize({ event: ' custom', retry: 2_147_483_647, data: ' leading space' }))
      .toBe('event:  custom\nretry: 2147483647\ndata:  leading space\n\n');
  });

  it('uses only recognized own fields', () => {
    const frame = Object.create({ event: 'inherited', retry: 100 });
    frame.status = 'separate application data';
    frame.data = 'visible';
    expect(serialize(frame)).toBe('data: visible\n\n');
    expect(() => serialize({ data: { status: 'structured' } })).toThrow(TypeError);
    expect(() => serialize(null)).toThrow(TypeError);
    expect(() => serialize([])).toThrow(TypeError);
  });

  it.each(['umé🙂', '\ud800', 'a\r\nb\r\n', '\n\n\n'])('counts exact UTF-8 bytes for %j', data => {
    const frame = { data, id: 'é', comment: '🐈' };
    const expected = serialize(frame);
    const bytes = utf8.encode(expected).byteLength;
    expect(createSseSerializer({ maxFrameBytes: bytes })(frame)).toBe(expected);
    expect(() => createSseSerializer({ maxFrameBytes: bytes - 1 })(frame)).toThrow(RangeError);
  });

  it('rejects a frame that exceeds the default encoded limit and leaves the serializer reusable', () => {
    expect(() => serialize({ data: 'x'.repeat(64 * 1024) })).toThrow(RangeError);
    expect(() => serialize({ data: '\n'.repeat(16 * 1024) })).toThrow(RangeError);
    expect(serialize({ data: 'still ready' })).toBe('data: still ready\n\n');
  });

  it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid frame limit %s', maxFrameBytes => {
    expect(() => createSseSerializer({ maxFrameBytes })).toThrow(TypeError);
  });

  it('counts UTF-8 bytes exactly at every encoding boundary', () => {
    for (const value of ['\u007f', '\u0080', '\u07ff', '\u0800', '\uffff', '\u{10000}', '\ud800', '\udc00', 'a\ud800b']) {
      const frame = { data: value };
      const exact = utf8.encode(serialize(frame)).byteLength;
      expect(() => createSseSerializer({ maxFrameBytes: exact })(frame)).not.toThrow();
      expect(() => createSseSerializer({ maxFrameBytes: exact - 1 })(frame)).toThrow(RangeError);
    }
  });

  it('allows a frame of exactly the default 64 KiB and rejects one byte more', () => {
    const overhead = utf8.encode(serialize({ data: '' })).byteLength;
    expect(utf8.encode(serialize({ data: 'x'.repeat(64 * 1024 - overhead) })).byteLength).toBe(64 * 1024);
    expect(() => serialize({ data: 'x'.repeat(64 * 1024 - overhead + 1) })).toThrow(RangeError);
  });

  it('rejects null fields and a frame without any field', () => {
    expect(() => serialize({ data: null, event: 'update' })).toThrow(new TypeError('SSE data must be a string'));
    expect(() => serialize({})).toThrow(new TypeError('SSE frame must set at least one field'));
    expect(() => serialize({ data: undefined })).toThrow(TypeError);
  });

  it('keeps the README stream going past an oversized frame and keeps its id', async () => {
    const limited = createSseSerializer({ maxFrameBytes: 64 });
    const frames = [{ id: '1', data: 'hello' }, { id: '2', data: 'x'.repeat(1_000) }, { id: '3', data: 'later' }];
    const body = new ReadableStream({ start(controller) { frames.forEach(frame => controller.enqueue(frame)); controller.close(); } })
      .pipeThrough(new TransformStream<Record<string, string>, string>({
        transform(frame, controller) {
          let text;
          try {
            text = limited(frame);
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            text = limited({ event: 'skipped', id: frame.id, data: '' });
          }
          controller.enqueue(text);
        },
      }));
    let output = '';
    for await (const chunk of body) output += chunk;
    expect(output).toBe('id: 1\ndata: hello\n\nevent: skipped\nid: 2\ndata: \n\nid: 3\ndata: later\n\n');
  });
});
