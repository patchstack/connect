import { expect, it } from 'vitest';
import { RuleEngine } from '../../src/protect/engine/engine.js';
import { REQUEST_TARGET } from '../../src/protect/engine/normalizer.js';
import { validateBundle } from '../../src/protect/rules/validate.js';
import { createProtection } from '../../src/protect/runtime.js';

const BUILD = 'a'.repeat(64);
const scope = { exact: true, method: 'HEAD', path: '/api/events' };
const rule = { id: 'events', build_scope: BUILD, when: scope,
  rule_v2: [{ parameter: 'server.REQUEST_METHOD', match: { type: 'isset' } }] };

it('matches only the observed method and literal path, including an encoded unreserved character', () => {
  const engine = new RuleEngine({ firewall: [rule] });
  for (const [method, target, blocked] of [
    ['HEAD', '/api/events', true], ['HEAD', '/api/%65vents?view=short', true],
    ['GET', '/api/events', false], ['HEAD', '/API/events', false],
    ['HEAD', '/api/events/', false], ['HEAD', '/api/events/other', false],
    ['HEAD', '/api%2Fevents', false], ['HEAD', '/other?next=/api/events', false],
  ] as const) {
    expect(engine.evaluate({ method, url: target }).blocked, `${method} ${target}`).toBe(blocked);
  }
  expect(engine.evaluate({ method: 'HEAD', url: '/api/events', [REQUEST_TARGET]: '/other' }).blocked).toBe(false);
  expect(engine.evaluate({ method: 'HEAD', url: '' }).blocked).toBe(false);
  expect(engine.evaluate({ url: '/api/events' }).skips).toContain('exact-route-unavailable');

  const getOnly = new RuleEngine({ firewall: [{ ...rule, when: { ...scope, method: 'GET' } }] });
  expect(getOnly.evaluate({ method: 'HEAD', url: '/api/events' }).blocked).toBe(false);

  const root = new RuleEngine({ firewall: [{ ...rule, when: { ...scope, path: '/' } }] });
  expect(root.evaluate({ method: 'HEAD', url: 'https://app.test?view=short' }).blocked).toBe(true);
  expect(root.evaluate({ method: 'HEAD', url: '?view=short' }).blocked).toBe(false);
});

it('accepts a pinned request rule and rejects scopes that cannot be bound', () => {
  expect(validateBundle({ firewall: [rule] }).rejected).toEqual([]);
  for (const invalid of [
    { ...rule, build_scope: undefined, when: { ...scope, exact: false } },
    { ...rule, when: { ...scope, path: '/api/*' } },
    { ...rule, when: { ...scope, path: '/api/%65vents' } },
    { ...rule, when: { ...scope, path: '/api/events\n' } },
    { ...rule, when: { ...scope, path: '' } },
    { ...rule, when: { ...scope, method: ['GET', 'HEAD'] } },
    { ...rule, when: { ...scope, method: 'HEAD\n' } },
    { ...rule, phase: 'egress' },
    { id: rule.id, when: scope, rule_v2: rule.rule_v2 },
  ]) expect(validateBundle({ firewall: [invalid] }).rejected).toHaveLength(1);
  expect(validateBundle({ whitelists: [{ id: 'wl', when: scope, rule_v2: rule.rule_v2 }] }).rejected)
    .toEqual([{ id: 'wl', reason: 'whitelist may not carry when.exact' }]);
});

it('enforces only the matching build and preserves unrelated requests through the Fetch guard', async () => {
  const current = await createProtection({ rules: { firewall: [rule] }, buildId: BUILD, mode: 'block' });
  const stale = await createProtection({ rules: { firewall: [rule] }, buildId: 'b'.repeat(64), mode: 'block' });
  try {
    const request = (path: string, method: string) => new Request(`https://app.test${path}`, { method });
    expect((await current.fetchGuard()(request('/api/events', 'HEAD')))?.status).toBe(403);
    expect(await current.fetchGuard()(request('/api/events', 'GET'))).toBeNull();
    expect(await current.fetchGuard()(request('/api/status', 'HEAD'))).toBeNull();
    expect(await stale.fetchGuard()(request('/api/events', 'HEAD'))).toBeNull();
  } finally {
    current.stopRefresh();
    stale.stopRefresh();
  }
});
