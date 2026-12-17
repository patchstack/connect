import { describe, expect, it, vi } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';

const jsonLimits = { maxDepth: 3, maxEntries: 8, maxCollectionEntries: 2 };
const formLimits = { maxDepth: 2, maxFields: 4, maxPathSegments: 8 };

const jsonRule = {
  id: 'json-budget',
  phase: 'request',
  when: { method: 'POST', path: '/profile' },
  rule_v2: [{ parameter: 'server.JSON_VALIDATION_BUDGET', match: { type: 'equals_strict', value: 'exceeded' } }],
};
const formRule = {
  ...jsonRule,
  id: 'form-budget',
  rule_v2: [{ parameter: 'server.FORM_FIELD_BUDGET', match: { type: 'equals_strict', value: 'exceeded' } }],
};

async function guard(options: Record<string, unknown> = {}) {
  return createProtection({
    rules: { firewall: [jsonRule, formRule] },
    responseRules: [], egressRules: [], egress: false,
    reportDetections: false, reportFirewallLog: false, refreshMs: 0,
    mode: 'block',
    ...options,
  });
}

function request(path = '/profile', method = 'POST') {
  return new Request(`https://test.example${path}`, { method, body: 'a=ordinary' });
}

describe('validation budget rules', () => {
  it('only blocks a budget failure at the matched route and method, without reading the stream', async () => {
    const onDetect = vi.fn();
    const protection = await guard({ onDetect });
    try {
      const incoming = request();
      const values = ['a', 'b', 'c'];
      expect(await protection.screenJsonValidationBudget(incoming, values, jsonLimits)).toMatchObject({ status: 403 });
      expect(incoming.bodyUsed).toBe(false);
      expect(await incoming.text()).toBe('a=ordinary');
      expect(await protection.screenJsonValidationBudget(request(), values.slice(0, 2), jsonLimits)).toBeNull();
      expect(await protection.screenJsonValidationBudget(request('/other'), values, jsonLimits)).toBeNull();
      expect(await protection.screenJsonValidationBudget(request('/profile', 'PUT'), values, jsonLimits)).toBeNull();
      expect(onDetect).toHaveBeenCalledTimes(1);
      expect(onDetect).toHaveBeenCalledWith(expect.objectContaining({ rule: expect.objectContaining({ id: 'json-budget' }) }));
    } finally {
      await protection.stop();
    }
  });

  it('keeps form checks separate from JSON rules and honours detect-only mode', async () => {
    const onDetect = vi.fn();
    const protection = await guard({
      onDetect,
      rules: { firewall: [jsonRule, { ...formRule, enforcement: 'dry-run' }] },
    });
    try {
      expect(await protection.screenFormFieldBudget(request(), ['profile.email'], formLimits)).toBeNull();
      expect(onDetect).not.toHaveBeenCalled();
      expect(await protection.screenFormFieldBudget(request(), ['profile.contact.email'], formLimits)).toBeNull();
      expect(onDetect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        mode: 'dry-run', rule: expect.objectContaining({ id: 'form-budget' }),
      }));
    } finally {
      await protection.stop();
    }
  });

  it.each([
    ['observe first', 'block', true, true, ['dry-run', 'block']],
    ['block first', 'block', false, true, ['block']],
    ['site observes only', 'dry-run', true, false, ['dry-run']],
  ] as const)('preserves validation budget enforcement with %s', async (_label, mode, observeFirst, shouldBlock, modes) => {
    const onDetect = vi.fn();
    const observe = { ...jsonRule, id: 'json-observe', enforcement: 'dry-run' };
    const firewall = observeFirst ? [observe, jsonRule] : [jsonRule, observe];
    const protection = await guard({ onDetect, mode, rules: { firewall } });
    try {
      const response = await protection.screenJsonValidationBudget(request(), ['a', 'b', 'c'], jsonLimits);
      expect(response?.status ?? null).toBe(shouldBlock ? 403 : null);
      expect(onDetect.mock.calls.map(([event]) => event.mode)).toEqual(modes);
      expect(onDetect.mock.calls.map(([event]) => event.rule.id)).toEqual(
        modes.map((effectiveMode) => effectiveMode === 'block' ? jsonRule.id : observe.id),
      );
    } finally {
      await protection.stop();
    }
  });

  it('cannot be activated by request headers or unrelated conditions on the ordinary request path', async () => {
    const onDetect = vi.fn();
    const protection = await guard({
      onDetect,
      rules: { firewall: [{ ...jsonRule, rule_v2: [...jsonRule.rule_v2, {
        parameter: 'server.REQUEST_METHOD', match: { type: 'equals_strict', value: 'POST' },
      }] }] },
    });
    try {
      const incoming = request();
      incoming.headers.set('json-validation-budget', 'exceeded');
      expect(await protection.fetchGuard()(incoming)).toBeNull();
      expect(await protection.screenJsonValidationBudget(incoming, ['a'], jsonLimits)).toBeNull();
      expect(onDetect).not.toHaveBeenCalled();
    } finally {
      await protection.stop();
    }
  });
});
