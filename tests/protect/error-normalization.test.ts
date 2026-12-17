import { expect, it, vi } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';

const rule = {
  id: 'public-read-error',
  phase: 'response',
  action: 'normalize-error',
  when: { path: '/items/example', method: 'GET' },
  rule_v2: [{ parameter: 'response.status', match: { type: 'equals', value: '403' } }],
};
const canonical = { errors: [{ message: 'Access denied', extensions: { code: 'FORBIDDEN' } }] };
const req = (path = '/items/example', method = 'GET') => new Request('https://library.example.test' + path, { method });

function started(options: Record<string, unknown> = {}) {
  return createProtection({
    rules: { firewall: [rule] },
    responseRules: [], egressRules: [], egress: false,
    mode: 'block', refreshMs: 0, reportDetections: false, reportFirewallLog: false,
    errorResponseBodies: { [rule.id]: canonical },
    ...options,
  });
}

function error(text: string, type = 'application/json') {
  return new Response(text, {
    status: 403, statusText: 'Private detail',
    headers: {
      'content-type': type, 'content-length': String(new TextEncoder().encode(text).length),
      etag: '"private-example"', 'x-internal': 'sandbox-only', 'set-cookie': 'example=fixture',
      'access-control-allow-origin': 'https://library.example.test',
    },
  });
}

it('normalizes two forbidden JSON responses without changing status or exposing representation headers', async () => {
  const onDetect = vi.fn();
  const protection = await started({ onDetect });
  try {
    const a = await protection.screenResponse(error('{"message":"First"}'), req());
    const b = await protection.screenResponse(error('{"message":"Second","metadata":{"id":17}}'), req());
    expect(a.status).toBe(403);
    expect(b.status).toBe(a.status);
    expect(a.statusText).toBe('');
    expect([...a.headers]).toEqual([...b.headers]);
    expect(await a.text()).toBe(JSON.stringify(canonical));
    expect(await b.text()).toBe(JSON.stringify(canonical));
    expect(a.headers.get('cache-control')).toBe('no-store');
    expect(a.headers.get('access-control-allow-origin')).toBe('https://library.example.test');
    for (const header of ['etag', 'set-cookie', 'x-internal', 'content-length']) expect(a.headers.has(header)).toBe(false);
    expect(onDetect).toHaveBeenCalledTimes(2);
  } finally { await protection.stop(); }
});

it('applies existing redaction to retained headers on a normalized response', async () => {
  const protection = await started({
    responseRules: [{
      phase: 'response', action: 'redact', category: 'secret-exposure',
      rule_v2: [{
        parameter: 'response.header.www-authenticate',
        match: { type: 'contains', value: 'private-label' },
      }],
    }],
  });
  try {
    const original = error('{"message":"Internal detail"}');
    original.headers.set('www-authenticate', 'Basic realm="private-label"');
    const response = await protection.screenResponse(original, req());
    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toBe('Basic realm="[REDACTED]"');
    expect(await response.text()).toBe(JSON.stringify(canonical));
  } finally { await protection.stop(); }
});

it('preserves successes, unrelated errors, non-JSON, and dry-run or unconfigured responses', async () => {
  const onDetect = vi.fn();
  const configured = await started();
  const dryRun = await started({ mode: 'dry-run', onDetect });
  const unconfigured = await started({ errorResponseBodies: {} });
  try {
    for (const [guard, seen, original] of [
      [configured, req(), Response.json({ items: ['fiction'] })],
      [configured, req('/other'), error('{"message":"Other route"}')],
      [configured, req(), error('ordinary text', 'text/plain')],
      [dryRun, req(), error('{"message":"Observing"}')],
      [unconfigured, req(), error('{"message":"Missing configuration"}')],
    ] as const) {
      expect(await guard.screenResponse(original, seen)).toBe(original);
    }
    expect(onDetect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: 'dry-run' }));
    expect(unconfigured.coverage().skipped['response:error-body-not-configured']).toBe(1);
  } finally {
    await Promise.all([configured.stop(), dryRun.stop(), unconfigured.stop()]);
  }
});
