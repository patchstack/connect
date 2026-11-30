import { describe, expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';

const emptyBundle = { firewall: [], whitelists: [], whitelist_keys: {} };
const redactLabel = {
  id: 'mask-private-label',
  phase: 'response',
  action: 'redact',
  rule_v2: [{
    parameter: 'response.body_framing',
    inclusive: true,
    match: { type: 'equals_strict', value: 'utf8' },
  }, {
    parameter: 'response.body',
    inclusive: true,
    mutations: ['json_decode'],
    match: { type: 'array_key_value', key: 'privateLabel', match: { type: 'isset' } },
  }],
};
const addHeader = {
  id: 'mark-preview',
  phase: 'response',
  action: 'set-header',
  ensure: true,
  set_headers: { 'x-preview': 'guarded' },
  rule_v2: [{ parameter: 'response.status', match: { type: 'isset' } }],
};

describe('Fetch response framing', () => {
  it.each(['fetch', 'screenResponse'])('drops the old length after rewriting bytes via %s', async (adapter) => {
    const protection = await createProtection({ mode: 'block', rules: emptyBundle, responseRules: [redactLabel] });
    const original = '\uFEFF{"privateLabel":"sample-value-longer-than-mask","display":"café"}';
    const headers = new Headers({
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(original)),
      'cache-control': 'private, no-store',
    });
    headers.append('set-cookie', 'theme=blue; Path=/');
    headers.append('set-cookie', 'locale=en; Path=/; Secure');
    const input = new Response(original, { status: 202, statusText: 'Accepted', headers });
    try {
      const result = adapter === 'fetch'
        ? await protection.fetch(() => input)(new Request('https://preview.example.invalid/'))
        : await protection.screenResponse(input);

      const bytes = Buffer.from(await result.arrayBuffer());
      expect(bytes).toEqual(Buffer.from('\uFEFF{"privateLabel":"[REDACTED]","display":"café"}'));
      expect(result.status).toBe(202);
      expect(result.statusText).toBe('Accepted');
      expect(result.headers.get('content-length')).toBeNull();
      expect(result.headers.get('cache-control')).toBe('private, no-store');
      expect(result.headers.getSetCookie()).toEqual(headers.getSetCookie());
    } finally {
      protection.stop();
    }
  });

  it('keeps exact text bytes and length when only a header changes', async () => {
    const protection = await createProtection({ mode: 'block', rules: emptyBundle, responseRules: [addHeader] });
    const original = '{"title":"\\u0041","path":"one\\/two"}';
    const headers = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(original)) };
    try {
      const result = await protection.screenResponse(new Response(original, { headers }));

      expect(result.headers.get('x-preview')).toBe('guarded');
      expect(result.headers.get('content-length')).toBe(headers['content-length']);
      expect(await result.text()).toBe(original);
    } finally {
      protection.stop();
    }
  });

  it('keeps framing for unmodified binary and null-body responses when adding a header', async () => {
    const protection = await createProtection({ mode: 'block', rules: emptyBundle, responseRules: [addHeader] });
    const binaryBody = new Uint8Array([0, 5, 10, 15]);
    try {
      const binary = await protection.screenResponse(new Response(binaryBody, {
        headers: { 'content-type': 'application/octet-stream', 'content-length': '4' },
      }));
      const cached = await protection.screenResponse(new Response(null, {
        status: 304,
        headers: { 'content-length': '200', etag: '"example"' },
      }));

      expect(binary.headers.get('x-preview')).toBe('guarded');
      expect(binary.headers.get('content-length')).toBe('4');
      expect(new Uint8Array(await binary.arrayBuffer())).toEqual(binaryBody);
      expect(cached.headers.get('x-preview')).toBe('guarded');
      expect(cached.headers.get('content-length')).toBe('200');
      expect(cached.status).toBe(304);
      expect(cached.body).toBeNull();
    } finally {
      protection.stop();
    }
  });

  it('returns the original response when the selected header rule changes nothing', async () => {
    const protection = await createProtection({ mode: 'block', rules: emptyBundle, responseRules: [addHeader] });
    const input = new Response('{"name":"sample"}', {
      headers: { 'content-type': 'application/json', 'x-preview': 'provided by app' },
    });
    try {
      expect(await protection.screenResponse(input)).toBe(input);
    } finally {
      protection.stop();
    }
  });
});
