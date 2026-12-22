import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveRules } from '../../src/protect/rules/source.js';
import { makeStore } from '../../src/protect/rules/store.js';
import { ruleRequestHeaders, ruleVariant } from '../../src/protect/engine/rule-request.js';
import { clearPulseToken } from '../../src/pulse-token.js';

// Probe rules on the live rule delivery: which probe headers decide the rules served (and so the cached
// bundle a 304 may confirm), and what a guard keeps running when it refuses an update for its request rules.

const SITE = '11111111-2222-4333-8444-555555555555';
const BASE = 'https://rules.example.test/monitor/pulse';
const rule = (id: string, needle: string) => ({ id, rule_v2: [{ parameter: 'server.REQUEST_URI', match: { type: 'contains', value: needle } }] });
const probe = (id: string) => ({ id, probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'log' });
const json = (body: unknown, etag: string) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', etag } });

function service(initial: Record<string, unknown>) {
  const state = { bundle: initial, etag: '"v1"', downloads: 0, sent: [] as Array<Record<string, string>> };
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    if (String(url).endsWith('/token')) return json({ access_token: 'token-1', expires_in: 3600 }, '"t"');
    state.sent.push({ ...init.headers });
    if (init.headers['If-None-Match'] === state.etag) return new Response(null, { status: 304, headers: { etag: state.etag } });
    state.downloads++;
    return json(state.bundle, state.etag);
  });
  return { state, fetchImpl };
}

afterEach(() => {
  vi.restoreAllMocks();
  clearPulseToken();
});

describe('probe headers on the rule variant', () => {
  it('count the probe rule format, not the probe rules\' state or the instrumented code\'s coverage', () => {
    const base = ruleRequestHeaders();
    const claimed = { ...base, 'X-Patchstack-Probes': 'experimental-9' };
    expect(ruleVariant(claimed)).not.toBe(ruleVariant(base));
    expect(ruleVariant({ ...claimed, 'X-Patchstack-Probes': 'experimental-8' })).not.toBe(ruleVariant(claimed));
    // Both change with every load and activation: a variant holding them would never be revalidated.
    expect(ruleVariant({ ...claimed, 'X-Patchstack-Probe-Rules': 'active=P1', 'X-Patchstack-Probe-Coverage': 'modules=3;digest=abc' }))
      .toBe(ruleVariant(claimed));
  });

  it('revalidate a bundle across probe state changes, and not across probe rule formats', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], experimental_probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false } as any;
    const store = makeStore(options);
    const fetchWith = (capability: string, stateHeader: string, coverage: string) =>
      resolveRules(options, store, { pulseAuth: 'synthetic-auth-987', probes: { capability, state: stateHeader, coverage } });

    await fetchWith('experimental-9', 'none', 'modules=0;reason=none');
    await fetchWith('experimental-9', 'active=P1', 'modules=4;digest=abc');
    expect(state.sent.map((h) => h['If-None-Match'])).toEqual([undefined, '"v1"']);
    expect(state.downloads).toBe(1);
    // Another probe rule format is served other rules: no 304 for the bundle served to this one.
    await fetchWith('experimental-8', 'active=P1', 'modules=4;digest=abc');
    expect(state.sent[2]['If-None-Match']).toBeUndefined();
    expect(state.downloads).toBe(2);
  });
});

describe('an update refused for its request rules', () => {
  it('still applies its probe rules, and keeps them while the same refused update is revalidated', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], experimental_probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false, onError: () => {}, onRuleRejected: () => {} } as any;
    const store = makeStore(options);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: 'experimental-9', state: null, coverage: null } };
    const probeIds = (b: any) => (b.experimental_probes ?? []).map((r: any) => r.id);

    expect(probeIds(await resolveRules(options, store, ctx))).toEqual(['P1']);
    state.bundle = { firewall: [rule('r2', 'BBB'), { id: 'broken', rule_v2: [] }], experimental_probes: [probe('P2')] };
    state.etag = '"v2"';
    const refused: any = await resolveRules(options, store, ctx);
    expect(refused.source).toMatchObject({ ok: false, reason: 'update rejected' });
    expect(refused.firewall.map((r: any) => r.id)).toEqual(['r1']);
    expect(probeIds(refused)).toEqual(['P2']);
    // The same refused update, revalidated: a 304, and its probe rules stay.
    const again: any = await resolveRules(options, store, ctx);
    expect(state.sent.at(-1)!['If-None-Match']).toBe('"v2"');
    expect(probeIds(again)).toEqual(['P2']);
    // A refused update that says nothing of probe rules leaves the running ones as they are.
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }] };
    state.etag = '"v3"';
    expect(probeIds(await resolveRules(options, store, ctx))).toEqual(['P1']);
  });
});
