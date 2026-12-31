import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createProtection } from '../../src/protect/runtime.js';

const READER = `rr_${'a'.repeat(48)}-4242`;
const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** A guard with no site credential anywhere, whose bundled rules file carries `_patchstack`. */
async function guard(patchstack: Record<string, unknown>) {
  const cwd = mkdtempSync(join(tmpdir(), 'ps-reader-'));
  dirs.push(cwd);
  vi.stubEnv('PATCHSTACK_API_KEY', '');
  vi.stubEnv('PATCHSTACK_PULSE_AUTH', '');
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/token')) {
      return new Response(JSON.stringify({ access_token: 'reader-token', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ firewall: [{ id: 'live-rule', phase: 'request', action: 'block', rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: 'live-attack' } }] }], whitelists: [], whitelist_keys: {}, enforcement: 'block' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  const protection: any = await createProtection({
    siteUuid: '550e8400-e29b-41d4-a716-446655440000',
    pulseRulesUrl: 'https://x.test/monitor/pulse',
    cwd,
    cacheDir: join(cwd, '.patchstack'),
    rules: { firewall: [], whitelists: [], whitelist_keys: {}, _patchstack: patchstack } as never,
    reportDetections: true,
  });
  return { protection, calls };
}

describe('a guard without the site credential, shipped with a rules reader', () => {
  it('fetches live rules with the reader and reports detections on it, as unverified', async () => {
    const { protection, calls } = await guard({ rules_reader: READER });

    const exchange = calls.find((c) => c.url.endsWith('/token'));
    expect(JSON.parse(String(exchange?.init.body))).toMatchObject({ client_id: '4242', client_secret: `rr_${'a'.repeat(48)}` });

    const rules = calls.find((c) => c.url.includes('/rules/'));
    const headers = rules?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer reader-token');

    // Once live rules have resolved, the guard reports on the reader; the platform stores those unverified.
    expect(protection.detectionReporting).toBe('on-unverified');
    expect(await protection.fetchGuard()(new Request('https://app.test/search?q=live-attack'))).toMatchObject({ status: 403 });

    // stop() drains the reporter: the block is posted to the detections endpoint on the reader token.
    await protection.stop();
    const report = calls.find((c) => c.url.includes('/detections/'));
    expect(report).toBeDefined();
    expect((report?.init.headers as Record<string, string>).Authorization).toBe('Bearer reader-token');
  });

  it('delivers a blocked attack to the detections endpoint before returning the 403 — not on the flush interval', async () => {
    const { protection, calls } = await guard({ rules_reader: READER });
    expect(protection.detectionReporting).toBe('on-unverified');

    const before = calls.length;
    expect(await protection.fetchGuard()(new Request('https://app.test/search?q=live-attack'))).toMatchObject({ status: 403 });

    // No setTimeout and no stop() to drain: by the time fetchGuard has resolved the block, the detection
    // has ALREADY been POSTed. On a runtime that freezes or ends the instant it answers (a hosted builder's
    // per-request/frozen process) this is the only delivery a lone blocked attack would ever get.
    const report = calls.slice(before).find((c) => c.url.includes('/detections/'));
    expect(report).toBeDefined();
    expect((report?.init.headers as Record<string, string>).Authorization).toBe('Bearer reader-token');
    expect(JSON.parse(String(report?.init.body)).detections?.length).toBeGreaterThan(0);
    await protection.stop();
  });

  // The middleware templates call `protection.fetchGuard()(request)` on every request, so delivery must not
  // depend on the caller holding on to one returned guard.
  it.each([
    ['one guard reused', false],
    ['a fresh fetchGuard() per request, as the templates call it', true],
  ])('on a frozen host, delivers a buffered detect-only detection on a later request once it goes stale (%s)', async (_label, freshPerRequest) => {
    const cwd = mkdtempSync(join(tmpdir(), 'ps-reader-'));
    dirs.push(cwd);
    vi.stubEnv('PATCHSTACK_API_KEY', '');
    vi.stubEnv('PATCHSTACK_PULSE_AUTH', '');
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/token')) {
        return new Response(JSON.stringify({ access_token: 'reader-token', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (String(url).includes('/detections/')) return new Response('{}', { status: 202 });
      // Dry-run: the rule detects without blocking.
      return new Response(JSON.stringify({ firewall: [{ id: 'detect-rule', phase: 'request', rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: 'live-attack' } }] }], whitelists: [], whitelist_keys: {}, enforcement: 'dry-run' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const protection: any = await createProtection({
      siteUuid: '550e8400-e29b-41d4-a716-446655440000',
      pulseRulesUrl: 'https://x.test/monitor/pulse',
      cwd, cacheDir: join(cwd, '.patchstack'),
      rules: { firewall: [], whitelists: [], whitelist_keys: {}, _patchstack: { rules_reader: READER } } as never,
      reportDetections: true,
      // Simulate a freeze-between-requests host: the background flush effectively never runs, and a
      // detection on the request seam goes stale almost at once.
      detectionFlushMs: 10 * 60_000,
      detectionStaleMs: 10,
    });
    const reused = protection.fetchGuard();
    const guardFn = (request: Request) => (freshPerRequest ? protection.fetchGuard() : reused)(request);

    const delivered = () => calls
      .filter((c) => c.url.includes('/detections/'))
      .flatMap((c) => JSON.parse(String(c.init.body)).detections ?? []).length;

    // The request that records the detection does NOT deliver it — a detect-only match returns null and the
    // buffer is fresh, exactly as a live server would leave it for the background flush.
    expect(await guardFn(new Request('https://app.test/search?q=live-attack'))).toBeNull();
    expect(delivered(), 'buffered on the request that recorded it').toBe(0);

    // The freeze: wall-clock passes with no background flush.
    await new Promise((resolve) => setTimeout(resolve, 30));

    // A later request finds the buffer stale and flushes it — no stop(), no timer.
    await guardFn(new Request('https://app.test/'));
    expect(delivered(), 'delivered by the later request once stale').toBeGreaterThan(0);

    await protection.stop();
  });

  it('on an edge host, delivers the block report via ctx.waitUntil before the runtime is frozen', async () => {
    const { protection, calls } = await guard({ rules_reader: READER });
    expect(protection.detectionReporting).toBe('on-unverified');

    // A Cloudflare-style execution context: the host runs the fetch handler as fetch(request, env, ctx)
    // and freezes the isolate once the response resolves, so background work must go through waitUntil.
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
    const env = {};

    const response = await protection.fetch(() => new Response('ok'))(
      new Request('https://app.test/search?q=live-attack'),
      env,
      ctx,
    );
    expect(response.status).toBe(403);

    // The report rides the context: the host is handed a promise to await before it freezes the isolate,
    // which is what keeps the in-flight POST from being cancelled (the 499 this fixes).
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    const report = calls.find((c) => c.url.includes('/detections/'));
    expect(report).toBeDefined();
    expect((report?.init.headers as Record<string, string>).Authorization).toBe('Bearer reader-token');
    await protection.stop();
  });

  it('reports the live deployment to /live on the first request it serves', async () => {
    const { protection, calls } = await guard({ rules_reader: READER });
    expect(protection.detectionReporting).toBe('on-unverified');

    await protection.fetchGuard()(new Request('https://my-live-app.example.com/'));

    const live = calls.find((c) => c.url.includes('/live/'));
    expect(live).toBeDefined();
    expect(JSON.parse(String(live?.init.body))).toMatchObject({ origin: 'https://my-live-app.example.com' });
    expect((live?.init.headers as Record<string, string>).Authorization).toBe('Bearer reader-token');
    await protection.stop();
  });

  it('names the build it runs in the live report when its rules file carries the checksum', async () => {
    const { protection, calls } = await guard({ rules_reader: READER, manifest_checksum: 'a1b2c3d4e5f6' });

    await protection.fetchGuard()(new Request('https://my-live-app.example.com/'));

    const live = calls.find((c) => c.url.includes('/live/'));
    expect(JSON.parse(String(live?.init.body))).toEqual({ origin: 'https://my-live-app.example.com', checksum: 'a1b2c3d4e5f6' });
    await protection.stop();
  });

  it('names the map its rules file is stamped with in the live report — the same id the rules fetch presents', async () => {
    const stamp = 'c0ffee'.repeat(10) + 'beef';
    const { protection, calls } = await guard({ rules_reader: READER, manifest_checksum: 'a1b2c3d4e5f6', build_id: stamp.toUpperCase() });

    await protection.fetchGuard()(new Request('https://my-live-app.example.com/'));

    const rules = calls.find((c) => c.url.includes('/rules/'));
    expect((rules?.init.headers as Record<string, string>)['X-Patchstack-Build']).toBe(stamp);
    const live = calls.find((c) => c.url.includes('/live/'));
    expect(JSON.parse(String(live?.init.body))).toEqual({ origin: 'https://my-live-app.example.com', checksum: 'a1b2c3d4e5f6', build_id: stamp });
    await protection.stop();
  });

  it('leaves a malformed build stamp out of the live report', async () => {
    const { protection, calls } = await guard({ rules_reader: READER, manifest_checksum: 'a1b2c3d4e5f6', build_id: 'not-a-build-id' });

    await protection.fetchGuard()(new Request('https://my-live-app.example.com/'));

    const live = calls.find((c) => c.url.includes('/live/'));
    expect(JSON.parse(String(live?.init.body))).toEqual({ origin: 'https://my-live-app.example.com', checksum: 'a1b2c3d4e5f6' });
    await protection.stop();
  });

  it('reports the forwarded public host, not the internal one, behind a reverse proxy', async () => {
    const { protection, calls } = await guard({ rules_reader: READER });

    // A reverse-proxied SSR deploy: the server bound a loopback port, and the public address rides the
    // forwarded headers. The live report must name the public host, or the platform never sees the deploy.
    await protection.fetchGuard()(new Request('http://127.0.0.1:8080/', {
      headers: { 'x-forwarded-host': 'lifestyle-886500.hostingersite.com', 'x-forwarded-proto': 'https' },
    }));

    const live = calls.find((c) => c.url.includes('/live/'));
    expect(live).toBeDefined();
    expect(JSON.parse(String(live?.init.body))).toMatchObject({ origin: 'https://lifestyle-886500.hostingersite.com' });
    await protection.stop();
  });

  it.each(['express', 'node'] as const)('reports the live deployment from the %s middleware too', async (seam) => {
    const { protection, calls } = await guard({ rules_reader: READER, build_id: 'd'.repeat(64) });

    // A Node server behind a proxy: the request carries a path, and the public address rides the headers.
    const req = {
      method: 'GET',
      url: '/',
      originalUrl: '/',
      headers: { host: '127.0.0.1:3000', 'x-forwarded-host': 'my-live-app.example.com', 'x-forwarded-proto': 'https' },
      query: {},
      body: {},
      socket: { remoteAddress: '10.0.0.1' },
      on() { return this; },
    };
    const res = { statusCode: 200, setHeader() {}, getHeader() {}, end() {}, on() { return this; }, once() { return this; }, emit() { return true; } };
    await new Promise<void>((resolve) => protection[seam]()(req, res, () => resolve()));
    await vi.waitFor(() => expect(calls.some((c) => c.url.includes('/live/'))).toBe(true));

    const live = calls.find((c) => c.url.includes('/live/'));
    expect(JSON.parse(String(live?.init.body))).toEqual({ origin: 'https://my-live-app.example.com', build_id: 'd'.repeat(64) });
    expect((live?.init.headers as Record<string, string>).Authorization).toBe('Bearer reader-token');
    await protection.stop();
  });

  it('reports /live on the reader even when managed rules have not resolved (screening on the bundle)', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ps-reader-'));
    dirs.push(cwd);
    vi.stubEnv('PATCHSTACK_API_KEY', '');
    vi.stubEnv('PATCHSTACK_PULSE_AUTH', '');
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/token')) {
        return new Response(JSON.stringify({ access_token: 'reader-token', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // The managed-rules fetch fails, so the guard keeps screening on the bundle it shipped with — exactly
      // what a keyless app whose rules have not landed looks like: protected, but not on managed rules.
      if (String(url).includes('/rules/')) return new Response('upstream error', { status: 503 });
      return new Response('{}', { status: 202, headers: { 'Content-Type': 'application/json' } });
    }));
    const protection: any = await createProtection({
      siteUuid: '550e8400-e29b-41d4-a716-446655440000',
      pulseRulesUrl: 'https://x.test/monitor/pulse',
      cwd, cacheDir: join(cwd, '.patchstack'),
      rules: { firewall: [], whitelists: [], whitelist_keys: {}, _patchstack: { rules_reader: READER } } as never,
      reportDetections: true,
    });

    // Detection reporting is off (no managed rules to attribute an event to) ...
    expect(protection.detectionReporting).not.toBe('on-unverified');
    await protection.fetchGuard()(new Request('https://live.example.com/'));

    // ... but the deployment still reports it is live, authenticated on the reader credential — a running
    // guard IS deployed whether or not its managed rules have resolved.
    const live = calls.find((c) => c.url.includes('/live/'));
    expect(live).toBeDefined();
    expect(JSON.parse(String(live?.init.body))).toMatchObject({ origin: 'https://live.example.com' });
    expect((live?.init.headers as Record<string, string>).Authorization).toBe('Bearer reader-token');
    await protection.stop();
  });

  it('ignores a reader that is not in the issued form', async () => {
    const { protection, calls } = await guard({ rules_reader: 'not-a-reader-1' });

    expect(calls.some((c) => c.url.endsWith('/token'))).toBe(false);
    protection.stop();
  });

  it('uses the site credential instead whenever one resolves', async () => {
    vi.stubEnv('PATCHSTACK_PULSE_AUTH', 'site-own-secret-value-long-enough-0001-77');
    const cwd = mkdtempSync(join(tmpdir(), 'ps-reader-'));
    dirs.push(cwd);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(String(url).endsWith('/token') ? { access_token: 't', expires_in: 3600 } : { firewall: [], whitelists: [], whitelist_keys: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const protection: any = await createProtection({
      siteUuid: '550e8400-e29b-41d4-a716-446655440000', pulseRulesUrl: 'https://x.test/monitor/pulse', cwd, cacheDir: join(cwd, '.patchstack'),
      rules: { firewall: [], whitelists: [], whitelist_keys: {}, _patchstack: { rules_reader: READER } } as never,
    });

    const exchange = calls.find((c) => c.url.endsWith('/token'));
    expect(JSON.parse(String(exchange?.init.body)).client_id).toBe('77');
    protection.stop();
  });
});

// A copy of the app registered a site of its own and kept that site's key beside this site's UUID: the key is
// valid, and every request it makes for this site is refused.
describe('a guard whose key this site refuses, shipped with a rules reader', () => {
  // `answers`: the status for a request made with the key, and with the reader. 200 serves it.
  async function guardWithKey(refusal: number, answers = { key: refusal, reader: 200 }) {
    vi.stubEnv('PATCHSTACK_PULSE_AUTH', 'other-projects-secret-long-enough-0001-77');
    const cwd = mkdtempSync(join(tmpdir(), 'ps-reader-'));
    dirs.push(cwd);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/token')) {
        const reader = String(JSON.parse(String(init.body)).client_secret).startsWith('rr_');
        return new Response(JSON.stringify({ access_token: reader ? 'reader-token' : 'key-token', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const bearer = (init.headers as Record<string, string> | undefined)?.Authorization;
      const status = bearer === 'Bearer key-token' ? answers.key : answers.reader;
      if (status !== 200) return new Response('{"error":"refused"}', { status });
      if (String(url).includes('/rules/')) {
        return new Response(JSON.stringify({ firewall: [{ id: 'live-rule', phase: 'request', action: 'block', rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: 'live-attack' } }] }], whitelists: [], whitelist_keys: {}, enforcement: 'block' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 202, headers: { 'Content-Type': 'application/json' } });
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    warn.mockClear();
    const protection: any = await createProtection({
      siteUuid: '550e8400-e29b-41d4-a716-446655440000', pulseRulesUrl: 'https://x.test/monitor/pulse', cwd, cacheDir: join(cwd, '.patchstack'),
      rules: { firewall: [], whitelists: [], whitelist_keys: {}, _patchstack: { rules_reader: READER } } as never,
      reportDetections: true,
    });
    return { protection, calls, warn };
  }

  it.each([403, 401])('goes on with the reader when the key is refused with %i', async (refusal) => {
    const { protection, calls, warn } = await guardWithKey(refusal);

    expect(warn.mock.calls.flat().join(' ')).toContain('refused for site 550e8400-e29b-41d4-a716-446655440000');
    const rules = calls.filter((c) => c.url.includes('/rules/')).at(-1);
    expect((rules?.init.headers as Record<string, string>).Authorization).toBe('Bearer reader-token');
    expect(protection.detectionReporting).toBe('on-unverified');
    expect(await protection.fetchGuard()(new Request('https://my-live-app.example.com/?q=live-attack'))).toMatchObject({ status: 403 });

    const live = calls.find((c) => c.url.includes('/live/'));
    expect((live?.init.headers as Record<string, string>).Authorization).toBe('Bearer reader-token');
    await protection.stop();
  });

  it.each([403, 401])('goes on with the reader when the key is refused with %i while the app runs', async (refusal) => {
    const answers = { key: 200, reader: 200 };
    const { protection, calls, warn } = await guardWithKey(200, answers);
    const sentWith = (path: string) => calls.filter((c) => c.url.includes(path)).map((c) => (c.init.headers as Record<string, string>).Authorization);
    expect(protection.detectionReporting).toBe('on');
    expect(sentWith('/rules/')).toEqual(['Bearer key-token']);

    answers.key = refusal;
    calls.length = 0;
    expect(await protection.refresh()).toMatchObject({ ok: true, origin: 'api' });
    expect(warn.mock.calls.flat().filter((line) => String(line).includes('refused for site'))).toHaveLength(1);
    expect(sentWith('/rules/').at(-1)).toBe('Bearer reader-token');
    expect(protection.detectionReporting).toBe('on-unverified');

    calls.length = 0;
    expect(await protection.fetchGuard()(new Request('https://my-live-app.example.com/?q=live-attack'))).toMatchObject({ status: 403 });
    expect(new Set([...sentWith('/live/'), ...sentWith('/detections/')])).toEqual(new Set(['Bearer reader-token']));
    expect(sentWith('/detections/').length).toBeGreaterThan(0);
    await protection.refresh();
    expect(sentWith('/rules/')).toEqual(['Bearer reader-token']);
    await protection.stop();
  });

  it('keeps the key and its rules where the reader is refused as well, and goes on with the key once it is let in', async () => {
    const answers = { key: 200, reader: 200 };
    const { protection, calls } = await guardWithKey(200, answers);
    Object.assign(answers, { key: 403, reader: 403 });
    calls.length = 0;
    const asked = () => calls.splice(0).filter((c) => c.url.includes('/rules/')).length;
    expect(await protection.refresh()).toMatchObject({ ok: false, origin: 'cache' });
    expect(asked()).toBe(2);
    expect(await protection.fetchGuard()(new Request('https://app.test/?q=live-attack'))).toMatchObject({ status: 403 });
    Object.assign(answers, { key: 200 });
    expect(await protection.refresh()).toMatchObject({ ok: true });
    expect(asked()).toBe(1);
    await protection.stop();
  });

  it('keeps the key through an outage, which says nothing about whose key it is', async () => {
    const { protection, calls, warn } = await guardWithKey(503);

    expect(warn.mock.calls.flat().join(' ')).not.toContain('refused for site');
    expect(calls.some((c) => (c.init.headers as Record<string, string> | undefined)?.Authorization === 'Bearer reader-token')).toBe(false);
    await protection.stop();
  });
});

// Nitro (and srvx) call the app's fetch with the request alone and put the host's `waitUntil` on the
// request itself; a host can also offer none at all. The block report must reach Patchstack either way.
describe('delivering a block report on a host that passes no execution context argument', () => {
  const reported = (calls: Array<{ url: string }>) => calls.some((c) => c.url.includes('/detections/'));

  it('hands it to waitUntil on the request (Nitro)', async () => {
    const { protection, calls } = await guard({ rules_reader: READER });
    const pending: Promise<unknown>[] = [];
    const request = Object.assign(new Request('https://app.test/search?q=live-attack'), { waitUntil: (p: Promise<unknown>) => { pending.push(p); } });

    const response = await protection.fetch(() => new Response('ok'))(request);
    expect(response.status).toBe(403);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(reported(calls)).toBe(true);
    await protection.stop();
  });

  it('hands it to the Cloudflare context Nitro keeps on the request', async () => {
    const { protection, calls } = await guard({ rules_reader: READER });
    const pending: Promise<unknown>[] = [];
    const context = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
    const request = Object.assign(new Request('https://app.test/search?q=live-attack'), { runtime: { cloudflare: { context } } });

    expect((await protection.fetch(() => new Response('ok'))(request)).status).toBe(403);
    await Promise.all(pending);
    expect(pending).toHaveLength(1);
    expect(reported(calls)).toBe(true);
    await protection.stop();
  });

  it('delivers it before answering when the host offers no waitUntil at all', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ps-reader-'));
    dirs.push(cwd);
    vi.stubEnv('PATCHSTACK_API_KEY', '');
    vi.stubEnv('PATCHSTACK_PULSE_AUTH', '');
    // A slow detections endpoint, in place before the guard starts: the report is only delivered once its
    // response has come back.
    let delivered = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/token')) return Response.json({ access_token: 'reader-token', expires_in: 3600 });
      if (String(url).includes('/detections/')) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        delivered = true;
        return new Response('{}', { status: 202 });
      }
      return Response.json({ firewall: [{ id: 'live-rule', phase: 'request', action: 'block', rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: 'live-attack' } }] }], whitelists: [], whitelist_keys: {}, enforcement: 'block' });
    }));
    const protection: any = await createProtection({
      siteUuid: '550e8400-e29b-41d4-a716-446655440000',
      pulseRulesUrl: 'https://x.test/monitor/pulse',
      cwd,
      cacheDir: join(cwd, '.patchstack'),
      rules: { firewall: [], whitelists: [], whitelist_keys: {}, _patchstack: { rules_reader: READER } } as never,
      reportDetections: true,
    });
    delivered = false;

    const response = await protection.fetch(() => new Response('ok'))(new Request('https://app.test/search?q=live-attack'));
    expect(response.status).toBe(403);
    // Delivered by the time the 403 is handed back: nothing is left in flight for the host to cut off.
    expect(delivered).toBe(true);
    await protection.stop();
  });
});

// A Next.js middleware calls `fetchGuard` with the request alone, and on Vercel the function is frozen
// once the route answers: a detect-only report queued for a later flush would never be sent.
describe('a detect-only report from fetchGuard on a host with waitUntil', () => {
  const key = Symbol.for('@vercel/request-context');
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[key];
  });

  it('is handed to the host and delivered, without waiting for a later request', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ps-reader-'));
    dirs.push(cwd);
    vi.stubEnv('PATCHSTACK_API_KEY', '');
    vi.stubEnv('PATCHSTACK_PULSE_AUTH', '');
    vi.stubEnv('PATCHSTACK_MODE', '');
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).endsWith('/token')) return Response.json({ access_token: 'reader-token', expires_in: 3600 });
      if (String(url).includes('/detections/')) return new Response('{}', { status: 202 });
      return Response.json({ firewall: [{ id: 'live-rule', phase: 'request', action: 'block', rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: 'live-attack' } }] }], whitelists: [], whitelist_keys: {}, enforcement: 'dry-run' });
    }));
    const lines: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((line: string) => { lines.push(line); });
    const protection: any = await createProtection({
      siteUuid: '550e8400-e29b-41d4-a716-446655440000',
      pulseRulesUrl: 'https://x.test/monitor/pulse',
      cwd,
      cacheDir: join(cwd, '.patchstack'),
      rules: { firewall: [], whitelists: [], whitelist_keys: {}, _patchstack: { rules_reader: READER } } as never,
      reportDetections: true,
    });
    const kept: Promise<unknown>[] = [];
    (globalThis as Record<symbol, unknown>)[key] = { get: () => ({ waitUntil: (work: Promise<unknown>) => { kept.push(work); } }) };

    expect(await protection.fetchGuard()(new Request('https://app.test/search?q=live-attack'))).toBeNull();
    expect(kept).toHaveLength(1);
    await Promise.all(kept);
    expect(calls.some((url) => url.includes('/detections/'))).toBe(true);

    // The log line says what happened: a match that did not block, from a rule with no category.
    const line = lines.find((l) => l.includes('rule=live-rule'));
    expect(line).toContain('DETECT (dry-run)');
    expect(line).toContain('category=custom');
    expect(line).toContain('Matched by Patchstack WAF rule: live-rule');
    expect(line).not.toContain('Blocked');
    await protection.stop();
  });
});
