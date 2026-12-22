import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const manifest = vi.hoisted(() => ({ reportManifest: vi.fn(async () => {}) }));
vi.mock('../../src/protect/refresh-manifest.js', () => manifest);

import { createProtection } from '../../src/protect/runtime.js';
import { PulseRuleClient } from '../../src/protect/engine/pulse-client.js';
import { isUnsupportedVocabulary } from '../../src/protect/rules/validate.js';
import { sourceIdentity } from '../../src/protect/rules/store.js';
import { writeBundledRules } from '../../src/bundled-rules.js';
import { clearPulseToken } from '../../src/pulse-token.js';

// The edges of rule delivery: what a default interval does and does not do, which rules a newer contract
// may displace, and how the token source revalidates.

const SITE = '11111111-2222-4333-8444-555555555555';
const BASE = 'https://rules.example.test/monitor/pulse';
const rule = (id: string, needle: string) => ({ id, rule_v2: [{ parameter: 'server.REQUEST_URI', match: { type: 'contains', value: needle } }] });
const later = (id: string) => ({ id, phase: 'later', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: 'x' } }] });
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
const ids = (p: any) => p.rules.request.map((r: any) => r.id);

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
  manifest.reportManifest.mockClear();
  clearPulseToken();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function service(initial: Record<string, unknown>) {
  const state = { bundle: initial, etag: '"v1"', calls: 0, downloads: 0, down: false, sent: [] as Array<Record<string, string>> };
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    if (String(url).endsWith('/token')) return json({ access_token: 'token', expires_in: 3600 });
    state.calls++;
    state.sent.push({ ...(init.headers ?? {}) });
    if (state.down) return new Response('unavailable', { status: 503 });
    if (init.headers['If-None-Match'] === state.etag) return new Response(null, { status: 304, headers: { etag: state.etag } });
    state.downloads++;
    return json(state.bundle, { etag: state.etag });
  });
  return { state, fetchImpl };
}

const live = (fetchImpl: unknown, extra: Record<string, unknown> = {}) => ({
  siteUuid: SITE, pulseAuth: `synthetic${Math.random().toString(36).slice(2)}-987`, pulseRulesUrl: BASE,
  ruleFetchImpl: fetchImpl, fetchImpl, reportDetections: false, reportFirewallLog: false, activationCheck: false,
  mode: 'block', ...extra,
});

describe('the default refresh interval', () => {
  it('does not re-post the dependency manifest; an interval the caller set does', async () => {
    vi.useFakeTimers();
    const cwd = temporary('ps-manifest-');
    const { fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const defaulted: any = await createProtection(live(fetchImpl, { cwd }));
    await vi.advanceTimersByTimeAsync(301_000);
    expect(manifest.reportManifest).not.toHaveBeenCalled();
    await defaulted.stop();

    const configured: any = await createProtection(live(fetchImpl, { cwd, refreshMs: 300_000 }));
    await vi.advanceTimersByTimeAsync(301_000);
    expect(manifest.reportManifest).toHaveBeenCalled();
    await configured.stop();
  });

  it('does not add a background re-check every 30 seconds under traffic', async () => {
    vi.useFakeTimers();
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { reportManifest: false }));
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(31_000);
      await p.fetchGuard()(new Request('https://app.example.test/'));
    }
    expect(state.calls).toBe(1);
    await p.stop();
  });

  it('still retries soon after a failed boot', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    state.down = true;
    const p: any = await createProtection(live(fetchImpl, { reportManifest: false }));
    expect(ids(p)).toEqual([]);
    state.down = false;

    await vi.advanceTimersByTimeAsync(6_000);

    expect(ids(p)).toEqual(['r1']);
    await p.stop();
  });

  it('keeps rulesFetchedAt current on every clean refresh', async () => {
    vi.useFakeTimers();
    const { fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 0, reportManifest: false }));
    const first = p.synchronization.rulesFetchedAt;
    vi.setSystemTime(Date.now() + 60_000);
    await p.refresh();
    expect(p.synchronization.rulesFetchedAt).toBe(first + 60_000);
    await p.stop();
  });

  it('warns again about old rules after they were current in between', async () => {
    vi.useFakeTimers();
    const errors: Error[] = [];
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 0, reportManifest: false, onError: (e: Error) => errors.push(e) }));
    const stale = () => errors.filter((e) => /last delivered or confirmed/.test(e.message)).length;
    state.down = true;
    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    await p.refresh();
    expect(stale()).toBe(1);
    state.down = false;
    await p.refresh();
    state.down = true;
    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    await p.refresh();
    expect(stale()).toBe(2);
    await p.stop();
  });
});

describe('rules from a newer contract', () => {
  it('leave a rule the guard already ran at its previous version', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA'), rule('r2', 'BBB')] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 0, reportManifest: false, onError: () => {}, onRuleRejected: () => {} }));
    state.bundle = { firewall: [rule('r1', 'AAA'), later('r2'), rule('r3', 'CCC')] };
    state.etag = '"v2"';

    expect(await p.refresh()).toMatchObject({ ok: true });
    expect(ids(p).sort()).toEqual(['r1', 'r2', 'r3']);
    expect((await p.fetchGuard()(new Request('https://app.example.test/?q=BBB')))?.status).toBe(403);
    await p.stop();
  });

  it('cannot empty the guard: an update with nothing it can run is refused whole', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const p: any = await createProtection(live(fetchImpl, { refreshMs: 0, reportManifest: false, onError: () => {}, onRuleRejected: () => {} }));
    state.bundle = { firewall: [later('n1'), later('n2')] };
    state.etag = '"v2"';

    expect(await p.refresh()).toMatchObject({ ok: false, reason: 'update rejected' });
    expect(ids(p)).toEqual(['r1']);
    await p.stop();
  });

  it('never classifies a bundle-level rejection as newer vocabulary', () => {
    expect(isUnsupportedVocabulary({ id: '(bundle)', reason: 'unknown match type "later"' })).toBe(false);
  });
});

describe('revalidation', () => {
  it('fetches in full after a package upgrade', async () => {
    const cacheDir = temporary('ps-upgrade-');
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    const pulseAuth = 'synthetic-upgrade-987';
    await (await createProtection(live(fetchImpl, { pulseAuth, cacheDir, refreshMs: 0, reportManifest: false }))).stop();
    const file = join(cacheDir, 'patchstack-rules.json');
    const envelope = JSON.parse(readFileSync(file, 'utf8'));
    expect(envelope.variant).toMatch(/x-patchstack-connect-version=/);
    envelope.variant = envelope.variant.replace(/x-patchstack-connect-version=[^;]*/, 'x-patchstack-connect-version=0.0.1');
    writeFileSync(file, JSON.stringify(envelope));

    const p: any = await createProtection(live(fetchImpl, { pulseAuth, cacheDir, refreshMs: 0, reportManifest: false }));
    expect(state.sent[1]['If-None-Match']).toBeUndefined();
    await p.stop();
  });

  it('does not revalidate a token-path cache entry that does not say which rules it holds', async () => {
    const cacheDir = temporary('ps-token-variant-');
    const options = { token: 'synthetic-token', cacheDir, refreshMs: 0, reportFirewallLog: false, mode: 'block' };
    writeFileSync(
      join(cacheDir, 'patchstack-rules.json'),
      JSON.stringify({ bundle: { firewall: [rule('old', 'OLD')] }, etag: '"v1"', source: await sourceIdentity(options) }),
    );
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    vi.stubGlobal('fetch', fetchImpl);
    const p: any = await createProtection(options as any);

    expect(state.sent[0]['If-None-Match']).toBeUndefined();
    expect(ids(p)).toEqual(['r1']);
    await p.stop();
  });

  it('revalidates a refused token-path update instead of downloading it on every check', async () => {
    const { state, fetchImpl } = service({ firewall: [rule('r1', 'AAA')] });
    vi.stubGlobal('fetch', fetchImpl);
    const p: any = await createProtection({ token: 'synthetic-token', refreshMs: 0, reportFirewallLog: false, onError: () => {}, onRuleRejected: () => {} } as any);
    state.bundle = { firewall: [rule('r2', 'BBB'), { id: 'broken', rule_v2: [] }] };
    state.etag = '"v2"';

    await p.refresh();
    await p.refresh();

    expect(state.sent.at(-1)!['If-None-Match']).toBe('"v2"');
    expect(state.downloads).toBe(2);
    expect(ids(p)).toEqual(['r1']);
    await p.stop();
  });

  it('does not take a 304 nobody asked for as confirmation', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      String(url).endsWith('/token') ? json({ access_token: 'token', expires_in: 3600 }) : new Response(null, { status: 304 }));
    const res: any = await new PulseRuleClient({ siteUuid: SITE, baseUrl: BASE, pulseAuth: 'synthetic-unasked-987', fetchImpl }).getRules();
    expect(res.success).toBe(false);
  });

  it('stops exchanging a new token on every check once a fresh one is refused too', async () => {
    let tokens = 0;
    let rules = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).endsWith('/token')) return json({ access_token: `token-${++tokens}`, expires_in: 3600 });
      rules++;
      return new Response('', { status: 401 });
    });
    const client = () => new PulseRuleClient({ siteUuid: SITE, baseUrl: BASE, pulseAuth: 'synthetic-refused-twice-987', fetchImpl });
    await client().getRules();
    expect([tokens, rules]).toEqual([2, 2]);
    await client().getRules();
    expect([tokens, rules]).toEqual([3, 3]);
  });
});

describe('the guard rules file stamp', () => {
  it('never moves back', () => {
    const dir = temporary('ps-stamp-');
    mkdirSync(join(dir, 'src/patchstack'), { recursive: true });
    writeFileSync(join(dir, 'src/patchstack/guard.ts'), "import rules from './rules.json';\nimport { protectFetch } from '@patchstack/connect/protect';\nexport { rules, protectFetch };\n");
    writeFileSync(join(dir, 'src/patchstack/rules.json'), `${JSON.stringify({ firewall: [], whitelists: [], whitelist_keys: {} }, null, 2)}\n`);
    const at = Date.parse('2026-01-01T05:00:00.000Z');
    const delivered = { firewall: [{ id: 'site-1' }], whitelists: [], whitelist_keys: {} };

    writeBundledRules(dir, delivered, null, at);
    expect(writeBundledRules(dir, delivered, null, at - 5 * 3_600_000)).toBe('unchanged');
    expect(JSON.parse(readFileSync(join(dir, 'src/patchstack/rules.json'), 'utf8'))._patchstack.fetched_at).toBe('2026-01-01T05:00:00.000Z');
  });
});
