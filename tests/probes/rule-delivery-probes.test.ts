import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HOLD_PROBE_RULES, heldProbeRules, resolveRules } from '../../src/protect/rules/source.js';
import { makeStore } from '../../src/protect/rules/store.js';
import { ruleRequestHeaders, ruleVariant } from '../../src/protect/engine/rule-request.js';
import { clearPulseToken } from '../../src/pulse-token.js';
import { linkProbes, probeCapability } from '../../src/protect/probes/link.js';
import { loadProbeRuleValidator, loadProbeRuntime } from '../../src/protect/probes/load.js';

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
    const claimed = { ...base, 'X-Patchstack-Probes': '2.14' };
    expect(ruleVariant(claimed)).not.toBe(ruleVariant(base));
    expect(ruleVariant({ ...claimed, 'X-Patchstack-Probes': '2.13' })).not.toBe(ruleVariant(claimed));
    // Both change with every load and activation: a variant holding them would never be revalidated.
    expect(ruleVariant({ ...claimed, 'X-Patchstack-Probe-Rules': 'active=P1', 'X-Patchstack-Probe-Coverage': 'modules=3;digest=abc' }))
      .toBe(ruleVariant(claimed));
  });

  it('revalidate a bundle across probe state changes, and not across probe rule formats', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false } as any;
    const store = makeStore(options);
    const fetchWith = (capability: string, stateHeader: string, coverage: string) =>
      resolveRules(options, store, { pulseAuth: 'synthetic-auth-987', probes: { capability, state: stateHeader, coverage } });

    await fetchWith('2.14', 'none', 'modules=0;reason=none');
    await fetchWith('2.14', 'active=P1', 'modules=4;digest=abc');
    expect(state.sent.map((h) => h['If-None-Match'])).toEqual([undefined, '"v1"']);
    expect(state.downloads).toBe(1);
    // Another probe rule format is served other rules: no 304 for the bundle served to this one.
    await fetchWith('2.13', 'active=P1', 'modules=4;digest=abc');
    expect(state.sent[2]['If-None-Match']).toBeUndefined();
    expect(state.downloads).toBe(2);
  });

  it('claim the rule contract version as the probe rule format', async () => {
    const published = JSON.parse(readFileSync(new URL('../../rule-contract.json', import.meta.url), 'utf8'));
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false } as any;
    await resolveRules(options, makeStore(options), { pulseAuth: 'synthetic-auth-987', probes: { capability: probeCapability(), state: null, coverage: null } });
    expect(state.sent[0]['X-Patchstack-Probes']).toBe(published.version);
  });
});

describe('an update refused for its request rules', () => {
  it('still applies its probe rules, and keeps them while the same refused update is revalidated', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false, onError: () => {}, onRuleRejected: () => {} } as any;
    const store = makeStore(options);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.14', state: null, coverage: null } };
    const probeIds = (b: any) => (b.probes ?? []).map((r: any) => r.id);

    expect(probeIds(await resolveRules(options, store, ctx))).toEqual(['P1']);
    state.bundle = { firewall: [rule('r2', 'BBB'), { id: 'broken', rule_v2: [] }], probes: [probe('P2')] };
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

  it('reports only, from the bundled rules, a patch or caller-scoped rule that blocks by default', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('unreachable');
    });
    const base = { probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 } };
    const rules = {
      firewall: [rule('r1', 'AAA')],
      probes: [
        { id: 'B1', ...base, action: 'block' },
        { id: 'C1', ...base, action: 'block', scope: 'caller' },
        { id: 'C2', ...base, action: 'block', scope: 'caller', mode: 'block' },
      ],
    };
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, rules, probes: true, cacheDir: false, onError: () => {}, onRuleRejected: () => {} } as any;
    const resolved: any = await resolveRules(options, makeStore(options), { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.15', state: null, coverage: null } });
    expect(resolved.probes.map((r: any) => [r.id, r.mode])).toEqual([['B1', undefined], ['C1', 'monitor'], ['C2', 'monitor']]);
  });

  it('keeps its probe rules, its switch and its site values while the service cannot be reached', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false, onError: () => {}, onRuleRejected: () => {} } as any;
    const store = makeStore(options);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.14', state: null, coverage: null } };
    await resolveRules(options, store, ctx);

    const site = { hosts: ['shop.example.test'] };
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], probes: [probe('P2')], site: site };
    state.etag = '"v2"';
    const refused: any = await resolveRules(options, store, ctx);
    expect(refused.site).toEqual(site);
    fetchImpl.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/token')) return json({ access_token: 'token-1', expires_in: 3600 }, '"t"');
      throw new Error('unreachable');
    });
    const unreachable: any = await resolveRules(options, store, ctx);
    expect(unreachable.source.reason).not.toBe('update rejected');
    expect(unreachable.probes.map((r: any) => r.id)).toEqual(['P2']);
    expect(unreachable.site).toEqual(site);
  });

  it('switches probe rules off when the refused update says so, through the 304s and failures after it', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false, onError: () => {}, onRuleRejected: () => {} } as any;
    const store = makeStore(options);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.14', state: null, coverage: null } };
    await resolveRules(options, store, ctx);
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], probes: [probe('P1')], probes_off: true };
    state.etag = '"v2"';
    for (let i = 0; i < 2; i++) {
      const res: any = await resolveRules(options, store, ctx);
      expect(res.probes).toEqual([]);
      expect(res.probes_off).toBe(true);
    }
    fetchImpl.mockImplementation(async () => { throw new Error('unreachable'); });
    expect((await resolveRules(options, store, ctx) as any).probes_off).toBe(true);
  });

  it('reports a probe rule it cannot run once, not again on every 304', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const onRuleRejected = vi.fn();
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false, onError: () => {}, onRuleRejected } as any;
    const store = makeStore(options);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.14', state: null, coverage: null } };
    await resolveRules(options, store, ctx);
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], probes: [probe('P2'), { id: 'P3', probe: {} }] };
    state.etag = '"v2"';
    await resolveRules(options, store, ctx);
    const reported = onRuleRejected.mock.calls.length;
    expect(reported).toBeGreaterThan(0);
    await resolveRules(options, store, ctx);
    await resolveRules(options, store, ctx);
    expect(onRuleRejected.mock.calls.length).toBe(reported);
  });
});

describe('the probe state of a refused update, across restarts', () => {
  const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.15', state: null, coverage: null } };
  const probeIds = (b: any) => (b.probes ?? []).map((r: any) => r.id);
  let dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs = [];
  });
  const cacheDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'probe-state-'));
    dirs.push(dir);
    return dir;
  };
  // A guard as each process start builds it: new options and a new store over the same cache folder.
  const guard = (fetchImpl: any, dir: string, extra: Record<string, unknown> = {}) => {
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: dir, onError: () => {}, onRuleRejected: () => {}, ...extra } as any;
    return () => resolveRules(options, makeStore(options), ctx);
  };
  const offline = vi.fn(async () => {
    throw new Error('unreachable');
  });

  it('keeps the switch off through a restart, a boot from the cache while the source is down, and turns it back on when the source does', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const dir = cacheDir();
    expect(probeIds(await guard(fetchImpl, dir)())).toEqual(['P1']);

    // The switch arrives with an update refused for its request rules.
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], probes: [probe('P1')], probes_off: true };
    state.etag = '"v2"';
    expect((await guard(fetchImpl, dir)() as any).probes_off).toBe(true);

    // A restart during an outage boots from the cache: the switch holds, not the cached rules' P1.
    const down: any = await guard(offline, dir)();
    expect(down.source.origin).toBe('cache');
    expect(down.firewall.map((r: any) => r.id)).toEqual(['r1']);
    expect(down.probes_off).toBe(true);
    expect(down.probes).toEqual([]);
    // A restart that reaches the source refuses the same update again: still off.
    expect((await guard(fetchImpl, dir)() as any).probes_off).toBe(true);

    // The source turns probe rules back on with an update it can accept: on, and kept so after a restart.
    state.bundle = { firewall: [rule('r1', 'AAA')], probes: [probe('P3')] };
    state.etag = '"v3"';
    const on: any = await guard(fetchImpl, dir)();
    expect(on.probes_off).toBeUndefined();
    expect(probeIds(on)).toEqual(['P3']);
    const after: any = await guard(offline, dir)();
    expect(after.probes_off).toBeUndefined();
    expect(probeIds(after)).toEqual(['P3']);
  });

  it('turns the switch back on when the source confirms the cached rules as current again', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const dir = cacheDir();
    await guard(fetchImpl, dir)();
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], probes_off: true };
    state.etag = '"v2"';
    expect((await guard(fetchImpl, dir)() as any).probes_off).toBe(true);
    // The source goes back to the cached rules: a restarted guard revalidates them and gets a 304.
    state.bundle = { firewall: [rule('r1', 'AAA')], probes: [probe('P1')] };
    state.etag = '"v1"';
    const back: any = await guard(fetchImpl, dir)();
    expect(state.sent.at(-1)!['If-None-Match']).toBe('"v1"');
    expect(back.probes_off).toBeUndefined();
    expect(probeIds(back)).toEqual(['P1']);
    // Persisted at once, not held back as an unchanged revalidation: a restart during an outage agrees.
    const down: any = await guard(offline, dir)();
    expect(down.probes_off).toBeUndefined();
    expect(probeIds(down)).toEqual(['P1']);
  });

  it('keeps the probe rules of a refused update through a restart, over the bundled and the empty fallback too', async () => {
    const bundled = { firewall: [rule('r0', 'ZZZ')], probes: [probe('P9')] };
    // No rules fetched yet: the first update is refused, so only its probe state is kept.
    const { fetchImpl } = service({ firewall: [{ id: 'broken', rule_v2: [] }], probes_off: true });
    const dir = cacheDir();
    expect((await guard(fetchImpl, dir, { rules: bundled })() as any).probes_off).toBe(true);
    const fromBundled: any = await guard(offline, dir, { rules: bundled })();
    expect(fromBundled.source.origin).toBe('bundled');
    expect(fromBundled.probes_off).toBe(true);
    expect(fromBundled.probes).toEqual([]);
    const fromNothing: any = await guard(offline, dir)();
    expect(fromNothing.source.origin).toBe('empty');
    expect(fromNothing.probes_off).toBe(true);

    const other = service({ firewall: [{ id: 'broken', rule_v2: [] }], probes: [probe('P2')] });
    const dir2 = cacheDir();
    await guard(other.fetchImpl, dir2, { rules: bundled })();
    expect(probeIds(await guard(offline, dir2, { rules: bundled })())).toEqual(['P2']);
    expect(probeIds(await guard(offline, dir2)())).toEqual(['P2']);
  });

  it('withdraws the last probe rule on an explicit empty list, even while the update\'s request rules are refused', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const dir = cacheDir();
    await guard(fetchImpl, dir)();
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], probes: [] };
    state.etag = '"v2"';
    const withdrawn: any = await guard(fetchImpl, dir)();
    expect(withdrawn.source.reason).toBe('update rejected');
    expect(withdrawn.probes).toEqual([]);
    expect(probeIds(await guard(offline, dir)())).toEqual([]);
    // A server that does not deliver probe rules omits the field: that says nothing, and the empty list holds.
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }] };
    state.etag = '"v3"';
    expect(probeIds(await guard(fetchImpl, dir)())).toEqual([]);
  });

  it('keeps the switch off through a restart on the token rules service too', async () => {
    const dir = cacheDir();
    let body: Record<string, unknown> = { firewall: [rule('r1', 'AAA')], probes: [probe('P1')] };
    let etag = '"v1"';
    let up = true;
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (!up) throw new Error('unreachable');
      return json(body, etag);
    }));
    try {
      const start = () => {
        const options = { token: 'synthetic-token', baseUrl: 'https://api.example.test', probes: true, cacheDir: dir, onError: () => {}, onRuleRejected: () => {} } as any;
        return resolveRules(options, makeStore(options));
      };
      expect(probeIds(await start())).toEqual(['P1']);
      body = { firewall: [{ id: 'broken', rule_v2: [] }], probes_off: true };
      etag = '"v2"';
      expect((await start() as any).probes_off).toBe(true);
      up = false;
      const down: any = await start();
      expect(down.source.origin).toBe('cache');
      expect(down.probes_off).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the probe rules it refused named through a 304, an outage and a restart', async () => {
    const { fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P2'), { id: 'P3', probe: {} }] });
    const dir = cacheDir();
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: dir, onError: () => {}, onRuleRejected: () => {} } as any;
    const store = makeStore(options);
    const refusedIds = (b: any) => (b.probes_rejected ?? []).map((r: any) => r.id);
    const first: any = await resolveRules(options, store, ctx);
    expect(probeIds(first)).toEqual(['P2']);
    expect(refusedIds(first)).toEqual(['P3']);
    const revalidated: any = await resolveRules(options, store, ctx);
    expect(revalidated.source.origin).toBe('cache');
    expect(refusedIds(revalidated)).toEqual(['P3']);
    fetchImpl.mockImplementation(offline);
    expect(refusedIds(await resolveRules(options, store, ctx))).toEqual(['P3']);
    expect(refusedIds(await guard(offline, dir)())).toEqual(['P3']);
  });
});

describe('the off switch on a live response', () => {
  it('reaches the guard from the rules service', async () => {
    const { fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')], probes_off: true });
    const options = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: false } as any;
    const res: any = await resolveRules(options, makeStore(options), { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.14', state: null, coverage: null } });
    expect(res.probes ?? []).toEqual([]);
    expect(res.probes_off).toBe(true);
  });

  it('reaches the guard from the token rules service', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')], probes_off: true }, '"v1"')));
    try {
      const options = { token: 'synthetic-token', baseUrl: 'https://api.example.test', probes: true, cacheDir: false } as any;
      const res: any = await resolveRules(options, makeStore(options));
      expect(res.probes_off).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('a token-authenticated guard', () => {
  it('does not revalidate a cache written by a guard that read probe rules differently', async () => {
    const etag = '"v1"';
    const body = { firewall: [rule('r1', 'AAA')], probes: [probe('P1')] };
    const fetchMock = vi.fn(async (_url: string, init: any) =>
      init.headers['If-None-Match'] === etag ? new Response(null, { status: 304, headers: { etag } }) : json(body, etag));
    vi.stubGlobal('fetch', fetchMock);
    let held: any = null;
    // One cache, as a restart sees it.
    const shared = () => ({ read: async () => held, write: async (next: any) => { held = next; } });
    try {
      const base = { token: 'synthetic-token', baseUrl: 'https://api.example.test', onError: () => {} };
      await resolveRules({ ...base, probes: false } as any, shared());
      expect(held.bundle.probes).toBeUndefined();
      const withProbes: any = await resolveRules({ ...base, probes: true } as any, shared());
      expect(fetchMock.mock.calls[1][1].headers['If-None-Match']).toBeUndefined();
      expect(withProbes.probes.map((r: any) => r.id)).toEqual(['P1']);
      // The same reading again: a 304.
      await resolveRules({ ...base, probes: true } as any, shared());
      expect(fetchMock.mock.calls[2][1].headers['If-None-Match']).toBe(etag);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('probe rules refused as the bundle is read', () => {
  it('are named in the rule-state header with the runtime\'s own', async () => {
    const etag = '"v1"';
    const nonlinear = { ...probe('R1'), check: { on: 'arg:0', type: 'regex', value: '/(a+)+b/' } };
    const body = { firewall: [], probes: [nonlinear, probe('OK1')] };
    vi.stubGlobal('fetch', vi.fn(async () => json(body, etag)));
    const rejected: string[] = [];
    try {
      const store = { read: async () => null, write: async () => {} };
      const bundle: any = await resolveRules({ token: 'synthetic-token', baseUrl: 'https://api.example.test', onError: () => {}, onRuleRejected: (r: any) => rejected.push(r.id), probes: true } as any, store);
      expect(bundle.probes.map((r: any) => r.id)).toEqual(['OK1']);
      expect(bundle.probes_rejected).toEqual([{ id: 'R1', reason: expect.stringMatching(/linear-time pattern/) }]);
      expect(rejected).toEqual(['R1']);
      await loadProbeRuntime();
      const linked = linkProbes(true);
      linked.apply(bundle.probes, 'block', { rejected: bundle.probes_rejected });
      expect(linked.activationState()).toMatch(/;nonlinear=R1;rejected=R1$/);
      linked.detach();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('never stop the header on an id with half a surrogate pair, so later updates, probes_off too, still apply', async () => {
    const odd = { ...probe('x\uD800') };
    const long = { ...probe('a'.repeat(127) + '\u{1F600}'), check: { on: 'arg:0', type: 'regex', value: '/(a+)+b/' } };
    vi.stubGlobal('fetch', vi.fn(async () => json({ firewall: [], probes: [odd, long, probe('OK1')] }, '"v1"')));
    try {
      const store = { read: async () => null, write: async () => {} };
      const bundle: any = await resolveRules({ token: 'synthetic-token', baseUrl: 'https://api.example.test', onError: () => {}, onRuleRejected: () => {}, probes: true } as any, store);
      expect(bundle.probes.map((r: any) => r.id)).toEqual(['OK1']);
      await loadProbeRuntime();
      const linked = linkProbes(true);
      linked.apply(bundle.probes, 'block', { rejected: bundle.probes_rejected });
      expect(linked.activationState()).toContain('rejected=x%EF%BF%BD,' + 'a'.repeat(127));
      linked.detach();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('an accepted update without a probes field', () => {
  const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.15', state: null, coverage: null } };
  const probeIds = (b: any) => (b?.probes ?? []).map((r: any) => r.id);
  const refusedIds = (b: any) => (b?.probes_rejected ?? []).map((r: any) => r.id);
  const site = { hosts: ['shop.example.test'] };
  let dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs = [];
  });
  const cacheDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'probe-carry-'));
    dirs.push(dir);
    return dir;
  };
  const optionsFor = (fetchImpl: any, dir: string | false, extra: Record<string, unknown> = {}) =>
    ({ siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, probes: true, cacheDir: dir, onError: () => {}, onRuleRejected: () => {}, ...extra }) as any;
  const offline = vi.fn(async () => {
    throw new Error('unreachable');
  });

  it('keeps the probe rules, their refusals and the site values, through a 304, an outage, a restart and the startup reader', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1'), { id: 'P3', probe: {} }], site });
    const dir = cacheDir();
    const options = optionsFor(fetchImpl, dir);
    const store = makeStore(options);
    await resolveRules(options, store, ctx);
    // A usable update that says nothing of probe rules: new request rules, the probe state as it was.
    state.bundle = { firewall: [rule('r2', 'BBB')] };
    state.etag = '"v2"';
    const accepted: any = await resolveRules(options, store, ctx);
    expect(accepted.source).toMatchObject({ ok: true, origin: 'api' });
    expect(accepted.firewall.map((r: any) => r.id)).toEqual(['r2']);
    expect(probeIds(accepted)).toEqual(['P1']);
    expect(refusedIds(accepted)).toEqual(['P3']);
    expect(accepted.site).toEqual(site);
    const revalidated: any = await resolveRules(options, store, ctx);
    expect(state.sent.at(-1)!['If-None-Match']).toBe('"v2"');
    expect(probeIds(revalidated)).toEqual(['P1']);
    expect(refusedIds(revalidated)).toEqual(['P3']);
    expect(revalidated.site).toEqual(site);
    // A restart while the source cannot be reached.
    const restarted: any = await resolveRules(optionsFor(offline, dir), makeStore(optionsFor(offline, dir)), ctx);
    expect(restarted.source.origin).toBe('cache');
    expect(probeIds(restarted)).toEqual(['P1']);
    expect(refusedIds(restarted)).toEqual(['P3']);
    expect(restarted.site).toEqual(site);
    // The startup reader reads the same.
    await loadProbeRuleValidator();
    const held: any = heldProbeRules({ siteUuid: SITE, pulseRulesUrl: BASE, cacheDir: dir });
    expect(probeIds(held)).toEqual(['P1']);
    expect(held.site).toEqual(site);
  });

  it('keeps the site values it sends over the kept ones, with the kept probe rules', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')], site });
    const options = optionsFor(fetchImpl, false);
    const store = makeStore(options);
    await resolveRules(options, store, ctx);
    const other = { hosts: ['other.example.test'] };
    state.bundle = { firewall: [rule('r2', 'BBB')], site: other };
    state.etag = '"v2"';
    const accepted: any = await resolveRules(options, store, ctx);
    expect(probeIds(accepted)).toEqual(['P1']);
    expect(accepted.site).toEqual(other);
  });

  it('keeps the switch off, and the probe rules of a refused update', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')] });
    const dir = cacheDir();
    const options = optionsFor(fetchImpl, dir);
    const store = makeStore(options);
    await resolveRules(options, store, ctx);
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], probes_off: true };
    state.etag = '"v2"';
    expect((await resolveRules(options, store, ctx) as any).probes_off).toBe(true);
    state.bundle = { firewall: [rule('r2', 'BBB')] };
    state.etag = '"v3"';
    const accepted: any = await resolveRules(options, store, ctx);
    expect(accepted.source.ok).toBe(true);
    expect(accepted.probes_off).toBe(true);
    expect(accepted.probes).toEqual([]);
    const restarted: any = await resolveRules(optionsFor(offline, dir), makeStore(optionsFor(offline, dir)), ctx);
    expect(restarted.probes_off).toBe(true);

    // Probe rules that came with a refused update are the ones kept.
    state.bundle = { firewall: [{ id: 'broken', rule_v2: [] }], probes: [probe('P2')] };
    state.etag = '"v4"';
    expect(probeIds(await resolveRules(options, store, ctx))).toEqual(['P2']);
    state.bundle = { firewall: [rule('r3', 'CCC')] };
    state.etag = '"v5"';
    const after: any = await resolveRules(options, store, ctx);
    expect(after.probes_off).toBeUndefined();
    expect(probeIds(after)).toEqual(['P2']);
  });

  it('withdraws every probe rule on an explicit empty list', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('P1')], site });
    const dir = cacheDir();
    const options = optionsFor(fetchImpl, dir);
    const store = makeStore(options);
    await resolveRules(options, store, ctx);
    state.bundle = { firewall: [rule('r2', 'BBB')], probes: [] };
    state.etag = '"v2"';
    const withdrawn: any = await resolveRules(options, store, ctx);
    expect(withdrawn.probes).toEqual([]);
    expect(withdrawn.site).toBeUndefined();
    // And an update without the field after it leaves none.
    state.bundle = { firewall: [rule('r3', 'CCC')] };
    state.etag = '"v3"';
    expect(probeIds(await resolveRules(options, store, ctx))).toEqual([]);
    expect(probeIds(await resolveRules(optionsFor(offline, dir), makeStore(optionsFor(offline, dir)), ctx))).toEqual([]);
  });

  it('keeps the probe rules on the token rules service too', async () => {
    let body: Record<string, unknown> = { firewall: [rule('r1', 'AAA')], probes: [probe('P1')] };
    let etag = '"v1"';
    vi.stubGlobal('fetch', vi.fn(async () => json(body, etag)));
    try {
      const options = { token: 'synthetic-token', baseUrl: 'https://api.example.test', probes: true, cacheDir: false, onError: () => {}, onRuleRejected: () => {} } as any;
      const store = makeStore(options);
      expect(probeIds(await resolveRules(options, store))).toEqual(['P1']);
      body = { firewall: [rule('r2', 'BBB')] };
      etag = '"v2"';
      const accepted: any = await resolveRules(options, store);
      expect(accepted.firewall.map((r: any) => r.id)).toEqual(['r2']);
      expect(probeIds(accepted)).toEqual(['P1']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the probe rules the guard runs from its bundled rules where it fetched none before', async () => {
    const { fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const bundled = { firewall: [rule('r0', 'ZZZ')], probes: [probe('P9')] };
    const options = optionsFor(fetchImpl, false, { rules: bundled });
    expect(probeIds(await resolveRules(options, makeStore(options), ctx))).toEqual(['P9']);
  });
});

describe('probe rules applied without a list', () => {
  it('leave the running probe rules as they are; an empty list withdraws them', async () => {
    await loadProbeRuntime();
    const linked = linkProbes(true);
    try {
      const first = linked.apply([probe('A1'), { ...probe('R1'), check: { on: 'arg:0', type: 'regex', value: '/(a+)+b/' } }], 'block');
      const idOf = (e: any) => (typeof e === 'string' ? e : e.id);
      const ids = (s: any) => [...s.active, ...s.pending, ...s.uninstrumented, ...s.unaffected, ...s.missing].map(idOf);
      expect(ids(first)).toEqual(['A1']);
      const absent = linked.apply(undefined, 'block');
      expect(ids(absent)).toEqual(['A1']);
      expect(absent.rejected.map(idOf)).toEqual(['R1']);
      expect(linked.activationState()).toMatch(/rejected=R1/);
      const withdrawn = linked.apply([], 'block');
      expect(ids(withdrawn)).toEqual([]);
    } finally {
      linked.detach();
    }
  });
});

describe('probe rules held before the runtime links', () => {
  it('keep the rules they refused, said once the runtime links them', async () => {
    const nonlinear = { ...probe('R1'), check: { on: 'arg:0', type: 'regex', value: '/(a+)+b/' } };
    const { fetchImpl } = service({ firewall: [rule('r1', 'AAA')], probes: [probe('OK1'), nonlinear] });
    const onRuleRejected = vi.fn();
    const base = { siteUuid: SITE, pulseRulesUrl: BASE, ruleFetchImpl: fetchImpl, cacheDir: false, onError: () => {}, onRuleRejected };
    const store = makeStore(base as any);
    const ctx = { pulseAuth: 'synthetic-auth-987', probes: { capability: '2.15', state: null, coverage: null } };
    // Held: validated, never run, nothing said yet.
    const held: any = await resolveRules({ ...base, [HOLD_PROBE_RULES]: true } as any, store, ctx);
    expect(held.probes.map((r: any) => r.id)).toEqual(['OK1']);
    expect(held.probes_rejected).toEqual([{ id: 'R1', reason: expect.stringMatching(/linear-time pattern/) }]);
    expect(onRuleRejected).not.toHaveBeenCalled();
    // Instrumented code loaded: the guard links, and its next refresh revalidates the same rules (a 304).
    const linkedOptions = { ...base, [HOLD_PROBE_RULES]: true, probes: true } as any;
    const next: any = await resolveRules(linkedOptions, store, ctx);
    expect(next.source.origin).toBe('cache');
    expect(next.probes_rejected?.map((r: any) => r.id)).toEqual(['R1']);
    await loadProbeRuntime();
    const linked = linkProbes(true);
    try {
      linked.apply(next.probes, 'block', { rejected: next.probes_rejected });
      expect(linked.activationState()).toMatch(/;nonlinear=R1;rejected=R1$/);
    } finally {
      linked.detach();
    }
  });
});
