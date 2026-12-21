import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createProtection } from '../../src/protect/runtime.js';
import { PulseRuleClient } from '../../src/protect/engine/pulse-client.js';
import { CONTRACT_VERSION } from '../../src/protect/rules/contract.js';
import { isUnsupportedVocabulary, validateBundle } from '../../src/protect/rules/validate.js';
import { requestRefresh } from '../../src/protect/rules/request-refresh.js';
import { sourceIdentity } from '../../src/protect/rules/store.js';
import { writeBundledRules } from '../../src/bundled-rules.js';
import { clearPulseToken } from '../../src/pulse-token.js';

// How a running guard keeps receiving the rules it can run: what it asks for, what it revalidates, what it
// does with a rule it cannot run, how long it waits at boot, and how it says its rules are old.

const SITE = '11111111-2222-4333-8444-555555555555';
const BASE = 'https://rules.example.test/monitor/pulse';
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

const rule = (id: string, needle: string) => ({ id, rule_v2: [{ parameter: 'server.REQUEST_URI', match: { type: 'contains', value: needle } }] });
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
const ids = (p: any) => p.rules.request.map((r: any) => r.id);
const hit = async (p: any, path: string) => (await p.fetchGuard()(new Request(`https://app.example.test${path}`)))?.status ?? 200;

const dirs: string[] = [];
const temporary = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearPulseToken();
  delete (globalThis as any).EdgeRuntime;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A rules service with one ETag per published bundle — the simplest implementation, which does not vary the
 * ETag with what the request asked for. Counts token exchanges, rules requests and full downloads.
 */
function service(initial: Record<string, unknown>) {
  const state = {
    bundle: initial as Record<string, unknown>,
    etag: '"v1"',
    calls: 0,
    downloads: 0,
    tokens: 0,
    sent: [] as Array<Record<string, string>>,
    reject401: new Set<string>(),
  };
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    if (String(url).endsWith('/token')) {
      state.tokens++;
      return json({ access_token: `token-${state.tokens}`, expires_in: 3600 });
    }
    state.calls++;
    state.sent.push({ ...init.headers });
    if (state.reject401.has(init.headers.Authorization)) return new Response('', { status: 401 });
    if (init.headers['If-None-Match'] === state.etag) return new Response(null, { status: 304, headers: { etag: state.etag } });
    state.downloads++;
    return json(state.bundle, { etag: state.etag });
  });
  return { state, fetchImpl };
}

const live = (fetchImpl: unknown, extra: Record<string, unknown> = {}) => ({
  siteUuid: SITE,
  pulseAuth: `synthetic${Math.random().toString(36).slice(2)}-987`,
  pulseRulesUrl: BASE,
  ruleFetchImpl: fetchImpl,
  fetchImpl,
  reportDetections: false,
  reportFirewallLog: false,
  reportManifest: false,
  activationCheck: false,
  mode: 'block',
  ...extra,
});

describe('what a rules request says about the guard', () => {
  it('names the rule contract and the package version on the site rules request', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 0 }));

    expect(state.sent[0]['X-Patchstack-Rule-Contract']).toBe(CONTRACT_VERSION);
    expect(state.sent[0]['X-Patchstack-Connect-Version']).toBe(PACKAGE_VERSION);
    await p.stop();
  });

  it('has the package version baked into every built runtime', () => {
    // `dist/` is gitignored, so a fresh checkout has nothing to read. CI builds before it tests.
    for (const artifact of ['protect.js', 'protect.cjs', 'protect.edge.js']) {
      const file = new URL(`../../dist/${artifact}`, import.meta.url);
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      if (!text.includes('X-Patchstack-Connect-Version')) continue; // built before the header existed
      expect(text, artifact).not.toContain('__PATCHSTACK_CONNECT_VERSION__');
      expect(text, artifact).toContain(JSON.stringify(PACKAGE_VERSION));
    }
  });

  it('names them on the token rules request too', async () => {
    const fetchMock = vi.fn(async () => json({ firewall: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const p: any = await createProtection({ token: 'synthetic-token', refreshMs: 0, reportFirewallLog: false, onError: () => {} } as any);

    const headers = (fetchMock.mock.calls[0] as any)[1].headers;
    expect(headers['X-Patchstack-Rule-Contract']).toBe(CONTRACT_VERSION);
    expect(headers['X-Patchstack-Connect-Version']).toBe(PACKAGE_VERSION);
    await p.stop();
  });
});

describe('revalidating a cached ruleset', () => {
  it('does not revalidate a ruleset fetched by a request that asked for different rules', async () => {
    const cacheDir = temporary('ps-variant-');
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    // First guard: no credential, so its request carries none of the capability headers.
    const first: any = await createProtection(live(fetchImpl, { pulseAuth: undefined, cacheDir, refreshMs: 0, onError: () => {} }));
    await first.stop();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Second guard: authenticated, so it asks for the rules its capabilities allow. Same ETag on the server.
    const second: any = await createProtection(live(fetchImpl, { cacheDir, refreshMs: 0 }));

    expect(state.sent[0]['X-Patchstack-Deep-Key']).toBeUndefined();
    expect(state.sent[1]['X-Patchstack-Deep-Key']).toBe('1');
    expect(state.sent[1]['If-None-Match']).toBeUndefined();
    expect(state.downloads).toBe(2);
    await second.stop();
  });

  it('does not revalidate a cache entry that does not say which rules it holds', async () => {
    const cacheDir = temporary('ps-variant-legacy-');
    const options = live(service({}).fetchImpl);
    writeFileSync(
      join(cacheDir, 'patchstack-rules.json'),
      JSON.stringify({ bundle: { firewall: [rule('old', 'OLD')] }, etag: '"v1"', source: await sourceIdentity(options) }),
    );
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection({ ...options, ruleFetchImpl: fetchImpl, fetchImpl, cacheDir, refreshMs: 0 });

    expect(state.sent[0]['If-None-Match']).toBeUndefined();
    expect(ids(p)).toEqual(['r1']);
    await p.stop();
  });

  it('still revalidates when the request asks for the same rules', async () => {
    const cacheDir = temporary('ps-variant-same-');
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const pulseAuth = 'synthetic-same-987';
    await (await createProtection(live(fetchImpl, { pulseAuth, cacheDir, refreshMs: 0 }))).stop();
    const p: any = await createProtection(live(fetchImpl, { pulseAuth, cacheDir, refreshMs: 0 }));

    expect(state.sent[1]['If-None-Match']).toBe('"v1"');
    expect(state.downloads).toBe(1);
    expect(ids(p)).toEqual(['r1']);
    await p.stop();
  });

  it('does not rewrite the cache file when the rules service answers 304', async () => {
    const cacheDir = temporary('ps-io-');
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { cacheDir, refreshMs: 0 }));
    const file = join(cacheDir, 'patchstack-rules.json');
    const before = statSync(file);
    const written = readFileSync(file, 'utf8');

    for (let i = 0; i < 3; i++) await p.refresh();

    expect(state.calls).toBe(4);
    expect(state.downloads).toBe(1);
    expect(statSync(file).ino).toBe(before.ino);
    expect(readFileSync(file, 'utf8')).toBe(written);
    await p.stop();
  });
});

describe('a rule written for a newer rule contract', () => {
  const future = { id: 'future-1', rule_v2: [{ parameter: 'raw', match: { type: 'some_future_match', value: 'x' } }] };

  it('is left out and reported, and the rest of the update applies and is cached', async () => {
    const cacheDir = temporary('ps-future-');
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const rejected: any[] = [];
    const errors: Error[] = [];
    const p: any = await createProtection(
      live(fetchImpl, { cacheDir, refreshMs: 0, onRuleRejected: (r: any) => rejected.push(r), onError: (e: Error) => errors.push(e) }),
    );
    state.bundle = { firewall: [rule('r1', 'AAA'), future, rule('r2', 'BBB')] };
    state.etag = '"v2"';

    const outcome = await p.refresh();

    expect(outcome).toMatchObject({ ok: true, origin: 'api' });
    expect(ids(p)).toEqual(['r1', 'r2']);
    expect(await hit(p, '/?q=BBB')).toBe(403);
    expect(rejected).toEqual([expect.objectContaining({ id: 'future-1', unsupported: true })]);
    expect(errors.map((e) => e.message).join(' ')).toMatch(/does not support/);
    expect(JSON.parse(readFileSync(join(cacheDir, 'patchstack-rules.json'), 'utf8')).etag).toBe('"v2"');

    await p.refresh();
    expect(state.sent.at(-1)!['If-None-Match']).toBe('"v2"');
    expect(state.downloads).toBe(2);
    await p.stop();
  });

  it('is left out on the token path as well', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ firewall: [future, rule('r2', 'BBB')] })));
    const rejected: any[] = [];
    const p: any = await createProtection({
      token: 'synthetic-token', refreshMs: 0, reportFirewallLog: false, onError: () => {},
      onRuleRejected: (r: any) => rejected.push(r),
    } as any);

    expect(ids(p)).toEqual(['r2']);
    expect(rejected).toEqual([expect.objectContaining({ id: 'future-1', unsupported: true })]);
    await p.stop();
  });

  it('does not make a malformed rule acceptable: that still refuses the whole update', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 0, onError: () => {}, onRuleRejected: () => {} }));
    state.bundle = { firewall: [rule('r2', 'BBB'), future, { id: 'broken', rule_v2: [] }] };
    state.etag = '"v2"';

    expect(await p.refresh()).toMatchObject({ ok: false, reason: 'update rejected' });
    expect(ids(p)).toEqual(['r1']);
    await p.stop();
  });

  it('classifies only unknown names as newer vocabulary', () => {
    const reasons = (firewall: unknown[]) => validateBundle({ firewall }).rejected;
    const newer = reasons([
      { id: 'a', phase: 'later', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: 'x' } }] },
      { id: 'b', action: 'later', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: 'x' } }] },
      { id: 'c', rule_v2: [{ parameter: 'later.key', match: { type: 'contains', value: 'x' } }] },
      { id: 'd', rule_v2: [{ parameter: 'server.LATER', match: { type: 'contains', value: 'x' } }] },
      { id: 'e', rule_v2: [{ parameter: 'raw', mutations: ['later'], match: { type: 'contains', value: 'x' } }] },
      { id: 'f', when: { later: 1 }, rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: 'x' } }] },
      future,
    ]);
    expect(newer).toHaveLength(7);
    expect(newer.every(isUnsupportedVocabulary)).toBe(true);

    const malformed = reasons([
      { id: 'g', rule_v2: [] },
      { id: 'h', rule_v2: [{ parameter: 'raw' }] },
      { id: 'i', rule_v2: [{ parameter: 'raw', match: { type: 'contains' } }] },
    ]);
    expect(malformed).toHaveLength(3);
    expect(malformed.some(isUnsupportedVocabulary)).toBe(false);
    expect(isUnsupportedVocabulary({ id: 'w', reason: 'whitelist: unknown match type "later"' })).toBe(false);
  });
});

describe('an update the guard refused', () => {
  it('is revalidated rather than downloaded again on every check', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 0, onError: () => {}, onRuleRejected: () => {} }));
    state.bundle = { firewall: [rule('r2', 'BBB'), { id: 'broken', rule_v2: [] }] };
    state.etag = '"v2"';

    await p.refresh();
    await p.refresh();
    await p.refresh();

    expect(state.sent.slice(-2).map((h) => h['If-None-Match'])).toEqual(['"v2"', '"v2"']);
    expect(state.downloads).toBe(2);
    expect(p.ruleSource).toMatchObject({ ok: false, origin: 'cache', reason: 'update rejected' });
    expect(ids(p)).toEqual(['r1']);

    // A corrected update is a new ETag, and is applied.
    state.bundle = { firewall: [rule('r2', 'BBB')] };
    state.etag = '"v3"';
    await p.refresh();
    expect(ids(p)).toEqual(['r2']);
    expect(p.ruleSource).toMatchObject({ ok: true });
    await p.stop();
  });
});

describe('a guard wired by hand', () => {
  it('refreshes its rules by default when it has a live source', async () => {
    vi.useFakeTimers();
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl));
    state.bundle = { firewall: [rule('r1', 'AAA'), rule('r2', 'BBB')] };
    state.etag = '"v2"';

    await vi.advanceTimersByTimeAsync(301_000);

    expect(ids(p)).toEqual(['r1', 'r2']);
    await p.stop();
  });

  it('with a token refreshes by default too', async () => {
    vi.useFakeTimers();
    let firewall = [rule('r1', 'AAA')];
    vi.stubGlobal('fetch', vi.fn(async () => json({ firewall })));
    const p: any = await createProtection({ token: 'synthetic-token', reportFirewallLog: false, mode: 'block' } as any);
    firewall = [rule('r1', 'AAA'), rule('r2', 'BBB')];

    await vi.advanceTimersByTimeAsync(301_000);

    expect(ids(p)).toEqual(['r1', 'r2']);
    await p.stop();
  });

  it('does not refresh when refreshMs is 0', async () => {
    vi.useFakeTimers();
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 0 }));

    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    await hit(p, '/x');

    expect(state.calls).toBe(1);
    await p.stop();
  });

  it('falls back to its bundled rules on the token path when the fetch fails and nothing is cached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', { status: 503 })));
    const p: any = await createProtection({
      token: 'synthetic-token', mode: 'block', refreshMs: 0, reportFirewallLog: false, onError: () => {},
      rules: { firewall: [rule('b1', 'ZZZ')], whitelists: [], whitelist_keys: {} },
    } as any);

    expect(ids(p)).toEqual(['b1']);
    expect(p.ruleSource).toMatchObject({ ok: false, origin: 'bundled' });
    await p.stop();
  });
});

describe('boot', () => {
  it('waits for the credential exchange and the rules request within one boot deadline', async () => {
    const hang = vi.fn(
      (_url: string, init: any) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))),
        ),
    );
    const started = performance.now();
    const p: any = await createProtection(
      live(hang, { bootTimeoutMs: 1000, refreshMs: 0, onError: () => {}, rules: { firewall: [rule('b1', 'ZZZ')], whitelists: [], whitelist_keys: {} } }),
    );
    const took = performance.now() - started;

    expect(took).toBeLessThan(1600);
    expect(ids(p)).toEqual(['b1']);
    await p.stop();
  }, 10_000);
});

describe('a refused bearer token', () => {
  it('is dropped and exchanged again once, instead of being presented until it expires', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    state.reject401.add('Bearer token-1');
    const client = () => new PulseRuleClient({ siteUuid: SITE, baseUrl: BASE, pulseAuth: 'synthetic-refused-987', fetchImpl });

    const first: any = await client().getRules();
    const second: any = await client().getRules();

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(state.tokens).toBe(2);
    expect(state.sent.map((h) => h.Authorization)).toEqual(['Bearer token-1', 'Bearer token-2', 'Bearer token-2']);
  });
});

describe('how old the rules are', () => {
  it('records when the rules service delivered them in the cache entry', async () => {
    const cacheDir = temporary('ps-age-');
    const { fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const before = Date.now();
    const p: any = await createProtection(live(fetchImpl, { cacheDir, refreshMs: 0 }));

    const envelope = JSON.parse(readFileSync(join(cacheDir, 'patchstack-rules.json'), 'utf8'));
    expect(envelope.fetchedAt).toBeGreaterThanOrEqual(before);
    expect(p.synchronization.rulesFetchedAt).toBe(envelope.fetchedAt);
    await p.stop();
  });

  it('says once when the rules in force are more than a day old', async () => {
    const stamp = new Date(Date.now() - 3 * 24 * 3_600_000).toISOString();
    const errors: Error[] = [];
    const p: any = await createProtection(
      live(vi.fn(async () => new Response('unavailable', { status: 503 })), {
        refreshMs: 0,
        onError: (e: Error) => errors.push(e),
        rules: { firewall: [rule('b1', 'ZZZ')], whitelists: [], whitelist_keys: {}, _patchstack: { fetched_at: stamp } },
      }),
    );
    await p.refresh();

    const stale = errors.filter((e) => /last delivered or confirmed/.test(e.message));
    expect(stale).toHaveLength(1);
    expect(stale[0].message).toContain(stamp);
    expect(p.synchronization.rulesFetchedAt).toBe(Date.parse(stamp));
    await p.stop();
  });

  it('is stamped into the guard rules file, which is not rewritten for a stamp alone within the hour', () => {
    const dir = temporary('ps-bundled-age-');
    mkdirSync(join(dir, 'src/patchstack'), { recursive: true });
    writeFileSync(join(dir, 'src/patchstack/guard.ts'), "import rules from './rules.json';\nimport { protectFetch } from '@patchstack/connect/protect';\nexport { rules, protectFetch };\n");
    writeFileSync(join(dir, 'src/patchstack/rules.json'), `${JSON.stringify({ firewall: [], whitelists: [], whitelist_keys: {} }, null, 2)}\n`);
    const at = Date.parse('2026-01-01T00:00:00.000Z');
    const delivered = { firewall: [{ id: 'site-1' }], whitelists: [], whitelist_keys: {} };
    const read = () => JSON.parse(readFileSync(join(dir, 'src/patchstack/rules.json'), 'utf8'));

    expect(writeBundledRules(dir, delivered, null, at)).toBe('written');
    expect(read()._patchstack.fetched_at).toBe('2026-01-01T00:00:00.000Z');
    expect(writeBundledRules(dir, delivered, null, at + 60_000)).toBe('unchanged');
    expect(writeBundledRules(dir, delivered, null, at + 2 * 3_600_000)).toBe('written');
    expect(read()._patchstack.fetched_at).toBe('2026-01-01T02:00:00.000Z');
  });
});

describe('request-triggered refresh timing', () => {
  it('is not postponed by the wall clock stepping back', async () => {
    vi.useFakeTimers();
    const tick = vi.fn(async () => ({ ok: true }));
    const scheduler = requestRefresh(tick, { intervalMs: 60_000, timeoutMs: 100 });
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(scheduler.check()?.wait).toBe(true);
  });

  it('hands a background check to the Supabase Edge runtime when the request is the only argument', async () => {
    vi.useFakeTimers();
    const kept: Promise<unknown>[] = [];
    (globalThis as any).EdgeRuntime = { waitUntil: (work: Promise<unknown>) => { kept.push(work); } };
    const { fetchImpl } = service({ firewall: [] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 300_000 }));

    await vi.advanceTimersByTimeAsync(31_000);
    expect(await p.fetchGuard()(new Request('https://app.example.test/'))).toBeNull();

    expect(kept).toHaveLength(1);
    await Promise.all(kept);
    await p.stop();
  });
});
