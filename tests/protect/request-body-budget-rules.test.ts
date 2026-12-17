import { describe, expect, it, vi } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';

const route = '/webhook';
const rule = {
  id: 'test-body-budget',
  phase: 'request',
  when: { path: route, method: 'POST' },
  rule_v2: [{ parameter: 'server.REQUEST_BODY_BUDGET', match: { type: 'equals_strict', value: 'exceeded' } }],
};

function makeProtection(firewall: (typeof rule & { enforcement?: 'dry-run' })[] = [rule], options = {}) {
  return createProtection({
    rules: { firewall },
    responseRules: [], egressRules: [], egress: false,
    reportDetections: false, reportFirewallLog: false, refreshMs: 0,
    mode: 'block',
    ...options,
  });
}

function upload(parts: Uint8Array[], path = route, method = 'POST', headers: HeadersInit = {}) {
  let index = 0;
  const cancel = vi.fn();
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (index < parts.length) controller.enqueue(parts[index++]);
    else controller.close();
  });
  const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  const init = { method, headers, body, duplex: 'half' } as RequestInit;
  return { request: new Request('https://test.example' + path, init), cancel, pull };
}

describe('request body budget rules', () => {
  it('cancels the original stream before the next chunk when the total crosses the limit', async () => {
    const onDetect = vi.fn();
    const protection = await makeProtection([rule], { onDetect });
    try {
      const fixture = upload([Uint8Array.of(1, 2), Uint8Array.of(3, 4), Uint8Array.of(5)], route, 'POST', {
        'content-length': '2',
      });
      const result = await protection.screenRequestBodyBudget(fixture.request, { maxBytes: 3 });

      expect(result.request).toBeNull();
      expect(result.response?.status).toBe(413);
      expect(fixture.pull).toHaveBeenCalledTimes(2);
      expect(fixture.cancel).toHaveBeenCalledOnce();
      expect(onDetect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        mode: 'block', phase: 'request', rule: expect.objectContaining({ id: rule.id }),
      }));
    } finally {
      await protection.stop();
    }
  });

  it('forwards exactly the accepted binary bytes and signature at the limit', async () => {
    const protection = await makeProtection();
    try {
      const fixture = upload([Uint8Array.of(0, 0x80), Uint8Array.of(0xff, 10)], route + '?source=preview', 'POST', {
        'content-type': 'application/octet-stream',
        'x-webhook-signature': 'sample-signature',
      });
      const result = await protection.screenRequestBodyBudget(fixture.request, { maxBytes: 4 });

      expect(result.response).toBeNull();
      expect(result.request?.method).toBe('POST');
      expect(result.request?.url).toBe(fixture.request.url);
      expect(result.request?.headers.get('x-webhook-signature')).toBe('sample-signature');
      const reader = result.request!.body!.getReader();
      expect(await reader.read()).toEqual({ value: Uint8Array.of(0, 0x80, 0xff, 10), done: false });
      expect(await reader.read()).toMatchObject({ done: true });
      expect(fixture.cancel).not.toHaveBeenCalled();
    } finally {
      await protection.stop();
    }
  });

  it('leaves dry-run and out-of-scope requests unread', async () => {
    const guards = [
      { protection: await makeProtection([rule], { mode: 'dry-run' }), path: route, method: 'POST' },
      { protection: await makeProtection([{ ...rule, enforcement: 'dry-run' }]), path: route, method: 'POST' },
      { protection: await makeProtection([]), path: route, method: 'POST' },
      { protection: await makeProtection(), path: '/other', method: 'POST' },
      { protection: await makeProtection(), path: route, method: 'PUT' },
    ];
    try {
      for (const { protection, path, method } of guards) {
        const fixture = upload([Uint8Array.of(1, 2)], path, method);
        const result = await protection.screenRequestBodyBudget(fixture.request, { maxBytes: 1 });
        expect(result).toEqual({ request: fixture.request, response: null });
        expect(fixture.request.bodyUsed).toBe(false);
        expect(fixture.pull).not.toHaveBeenCalled();
      }
    } finally {
      await Promise.all(guards.map(({ protection }) => protection.stop()));
    }
  });

  it('still finds an enforcing rule after a matching dry-run rule', async () => {
    const observe = { ...rule, id: 'test-observe-body', enforcement: 'dry-run' as const };
    const protection = await makeProtection([observe, rule]);
    try {
      const fixture = upload([Uint8Array.of(1, 2)]);
      const result = await protection.screenRequestBodyBudget(fixture.request, { maxBytes: 1 });
      expect(result.response?.status).toBe(413);
    } finally {
      await protection.stop();
    }
  });

  it('cancels a stalled transport when the budget includes a read deadline', async () => {
    const protection = await makeProtection();
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const request = new Request('https://test.example' + route, {
      method: 'POST', body, duplex: 'half',
    } as RequestInit);
    try {
      const result = await protection.screenRequestBodyBudget(request, { maxBytes: 10, timeoutMs: 10 });
      expect(result.response?.status).toBe(408);
      expect(result.request).toBeNull();
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      await protection.stop();
    }
  });
});
