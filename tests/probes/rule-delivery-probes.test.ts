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
    // A refused update that says nothing of probe rules leaves the running ones as they are: P2, not the
    // cached bundle's P1.
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }] };
    state.etag = '"v3"';
    expect(probeIds(await resolveRules(options, store, ctx))).toEqual(['P2']);
    expect(probeIds(await resolveRules(options, store, ctx))).toEqual(['P2']);
  });

  it('keeps its probe rules, its switch and its site values while the service cannot be reached', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], experimental_probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false, onError: () => {}, onRuleRejected: () => {} } as any;
    const store = makeStore(options);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: 'experimental-9', state: null, coverage: null } };
    await resolveRules(options, store, ctx);

    const site = { hosts: ['shop.example.test'] };
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], experimental_probes: [probe('P2')], experimental_site: site };
    state.etag = '"v2"';
    const refused: any = await resolveRules(options, store, ctx);
    expect(refused.experimental_site).toEqual(site);
    fetchImpl.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/token')) return json({ access_token: 'token-1', expires_in: 3600 }, '"t"');
      throw new Error('unreachable');
    });
    const unreachable: any = await resolveRules(options, store, ctx);
    expect(unreachable.source.reason).not.toBe('update rejected');
    expect(unreachable.experimental_probes.map((r: any) => r.id)).toEqual(['P2']);
    expect(unreachable.experimental_site).toEqual(site);
  });

  it('switches probe rules off when the refused update says so, through the 304s and failures after it', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], experimental_probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false, onError: () => {}, onRuleRejected: () => {} } as any;
    const store = makeStore(options);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: 'experimental-9', state: null, coverage: null } };
    await resolveRules(options, store, ctx);
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], experimental_probes: [probe('P1')], experimental_probes_off: true };
    state.etag = '"v2"';
    for (let i = 0; i < 2; i++) {
      const res: any = await resolveRules(options, store, ctx);
      expect(res.experimental_probes).toEqual([]);
      expect(res.experimental_probes_off).toBe(true);
    }
    fetchImpl.mockImplementation(async () => { throw new Error('unreachable'); });
    expect((await resolveRules(options, store, ctx) as any).experimental_probes_off).toBe(true);
  });

  it('reports a probe rule it cannot run once, not again on every 304', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const onRuleRejected = vi.fn();
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false, onError: () => {}, onRuleRejected } as any;
    const store = makeStore(options);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: 'experimental-9', state: null, coverage: null } };
    await resolveRules(options, store, ctx);
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], experimental_probes: [probe('P2'), { id: 'P3', probe: {} }] };
    state.etag = '"v2"';
    await resolveRules(options, store, ctx);
    const reported = onRuleRejected.mock.calls.length;
    expect(reported).toBeGreaterThan(0);
    await resolveRules(options, store, ctx);
    await resolveRules(options, store, ctx);
    expect(onRuleRejected.mock.calls.length).toBe(reported);
  });
});

describe('the off switch on a live response', () => {
  it('reaches the guard from the rules service', async () => {
    const { fetchImpl } = service({ firewall: [rule('r1', 'AAA')], experimental_probes: [probe('P1')], experimental_probes_off: true });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false } as any;
    const res: any = await resolveRules(options, makeStore(options), { pulseAuth: 'synthetic-auth-987', probes: { capability: 'experimental-9', state: null, coverage: null } });
    expect(res.experimental_probes ?? []).toEqual([]);
    expect(res.experimental_probes_off).toBe(true);
  });

  it('reaches the guard from the token rules service', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ firewall: [rule('r1', 'AAA')], experimental_probes: [probe('P1')], experimental_probes_off: true }, '"v1"')));
    try {
      const options = { token: 'synthetic-token', baseUrl: 'https://api.example.test', probes: true, cacheDir: false } as any;
      const res: any = await resolveRules(options, makeStore(options));
      expect(res.experimental_probes_off).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('a token-authenticated guard', () => {
  it('does not revalidate a cache written by a guard that read probe rules differently', async () => {
    const etag = '"v1"';
    const body = { firewall: [rule('r1', 'AAA')], experimental_probes: [probe('P1')] };
    const fetchMock = vi.fn(async (_url: string, init: any) =>
      init.headers['If-None-Match'] === etag ? new Response(null, { status: 304, headers: { etag } }) : json(body, etag));
    vi.stubGlobal('fetch', fetchMock);
    let held: any = null;
    // One cache, as a restart sees it.
    const shared = () => ({ read: async () => held, write: async (next: any) => { held = next; } });
    try {
      const base = { token: 'synthetic-token', baseUrl: 'https://api.example.test', onError: () => {} };
      await resolveRules({ ...base, probes: false } as any, shared());
      expect(held.bundle.experimental_probes).toBeUndefined();
      const withProbes: any = await resolveRules({ ...base, probes: true } as any, shared());
      expect(fetchMock.mock.calls[1][1].headers['If-None-Match']).toBeUndefined();
      expect(withProbes.experimental_probes.map((r: any) => r.id)).toEqual(['P1']);
      // The same reading again: a 304.
      await resolveRules({ ...base, probes: true } as any, shared());
      expect(fetchMock.mock.calls[2][1].headers['If-None-Match']).toBe(etag);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
