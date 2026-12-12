import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPulseToken } from '../../src/pulse-token.js';
import { createLiveReporter, publicOriginOf } from '../../src/protect/live-report.js';

/** A request-shaped object whose headers answer from a plain map (keys lower-cased). */
const req = (url: string, headers: Record<string, string> = {}) =>
  ({ url, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null } }) as unknown as Request;

/** A transport that answers the token exchange and records each live report. */
function transport(status = 202, reply: string | null | ((body: Record<string, unknown>) => string | null) = '{}') {
  const posts: Array<{ url: string; body: Record<string, unknown>; signal?: AbortSignal | null }> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
    const target = String(url);
    if (target.endsWith('/token')) {
      return new Response(JSON.stringify({ access_token: 'jwt', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const body = JSON.parse(String(init.body));
    posts.push({ url: target, body, signal: init.signal });
    const text = typeof reply === 'function' ? reply(body) : reply;
    return new Response(text, { status, headers: text === null ? {} : { 'content-type': 'application/json' } });
  });
  return { fetchImpl, posts };
}

const reporter = (fetchImpl: unknown, over: Record<string, unknown> = {}) =>
  createLiveReporter({
    siteUuid: '550e8400-e29b-41d4-a716-446655440000',
    pulseAuth: `${'s'.repeat(40)}-7`,
    baseUrl: 'https://x.test/monitor/pulse',
    fetchImpl: fetchImpl as typeof fetch,
    ...over,
  });

describe('createLiveReporter', () => {
  beforeEach(() => clearPulseToken());
  afterEach(() => { clearPulseToken(); vi.restoreAllMocks(); });

  it('reports the serving origin to /live/<uuid> once, then not again while the acknowledgement is fresh', async () => {
    const { fetchImpl, posts } = transport();
    const r = reporter(fetchImpl);

    await r.note('https://my-app.example.com');
    await r.note('https://my-app.example.com');

    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('https://x.test/monitor/pulse/live/550e8400-e29b-41d4-a716-446655440000');
    expect(posts[0].body).toEqual({ origin: 'https://my-app.example.com' });
  });

  it('includes the build checksum when given one', async () => {
    const { fetchImpl, posts } = transport();
    await reporter(fetchImpl).note('https://my-app.example.com', '42a12620d1ab');
    expect(posts[0].body).toEqual({ origin: 'https://my-app.example.com', checksum: '42a12620d1ab' });
  });

  it('sends the guard\'s build id, in canonical form, alongside the existing fields', async () => {
    const { fetchImpl, posts } = transport();
    await reporter(fetchImpl, { buildId: ` ${'AB'.repeat(32)} ` }).note('https://my-app.example.com', '42a12620d1ab');
    expect(posts[0].body).toEqual({ origin: 'https://my-app.example.com', checksum: '42a12620d1ab', build_id: 'ab'.repeat(32) });
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['short', 'ab'.repeat(31)],
    ['long', 'ab'.repeat(33)],
    ['not hex', 'zz'.repeat(32)],
    ['not a string', 42],
    ['carrying a line break', `${'ab'.repeat(32)}\nX-Injected: 1`],
  ])('omits a %s build id and leaves the report otherwise unchanged', async (_label, buildId) => {
    const { fetchImpl, posts } = transport();
    await reporter(fetchImpl, { buildId }).note('https://my-app.example.com', '42a12620d1ab');
    expect(posts[0].body).toEqual({ origin: 'https://my-app.example.com', checksum: '42a12620d1ab' });
  });

  it('does nothing without a credential or a site', async () => {
    const { fetchImpl, posts } = transport();
    await createLiveReporter({ siteUuid: '', pulseAuth: 'x', fetchImpl: fetchImpl as typeof fetch }).note('https://a.test');
    await createLiveReporter({ siteUuid: 'u', pulseAuth: '', fetchImpl: fetchImpl as typeof fetch }).note('https://a.test');
    expect(posts).toHaveLength(0);
  });

  it('skips local/loopback origins', async () => {
    const { fetchImpl, posts } = transport();
    const r = reporter(fetchImpl);
    for (const origin of ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://app.local']) await r.note(origin);
    expect(posts).toHaveLength(0);
  });

  it('retries on a later call after a failed delivery, not on every call', async () => {
    const { fetchImpl, posts } = transport(503);
    const r = reporter(fetchImpl);
    await r.note('https://my-app.example.com'); // fails (503), sets a cooldown
    await r.note('https://my-app.example.com'); // within cooldown → no attempt
    expect(posts).toHaveLength(1);
  });
});

describe('createLiveReporter: the service acknowledges the build it stored', () => {
  const BUILD = 'ab'.repeat(32);
  const ORIGIN = 'https://my-app.example.com';
  const MINUTE = 60_000;
  let now = 1_000_000;

  beforeEach(() => {
    clearPulseToken();
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => { clearPulseToken(); vi.restoreAllMocks(); });

  /** Call note() once a minute for `minutes` minutes, the way steady traffic would. */
  async function traffic(r: ReturnType<typeof reporter>, minutes: number) {
    for (let i = 0; i < minutes; i++) {
      now += MINUTE;
      await r.note(ORIGIN);
    }
  }

  it('is done when the service echoes this guard\'s build_id', async () => {
    const { fetchImpl, posts } = transport(202, (body) => JSON.stringify({ build_id: body.build_id }));
    const r = reporter(fetchImpl, { buildId: BUILD.toUpperCase() });
    await r.note(ORIGIN);
    await traffic(r, 120);
    expect(posts).toHaveLength(1);
    expect(r.due(ORIGIN)).toBe(false);
  });

  it('retries a 202 that says the build was not stored, after a cooldown, until it is acknowledged', async () => {
    let stored = false;
    const { fetchImpl, posts } = transport(202, (body) => JSON.stringify(stored ? { build_id: body.build_id } : { build_id: null, retry: true }));
    const r = reporter(fetchImpl, { buildId: BUILD });

    await r.note(ORIGIN);
    await r.note(ORIGIN); // same instant: no second attempt
    expect(posts).toHaveLength(1);

    now += MINUTE - 1;
    expect(r.due(ORIGIN)).toBe(false);
    now += 1;
    stored = true;
    await r.note(ORIGIN);
    expect(posts).toHaveLength(2);

    await traffic(r, 120);
    expect(posts).toHaveLength(2);
  });

  it.each([
    ['null build_id', JSON.stringify({ build_id: null })],
    ['another build_id', JSON.stringify({ build_id: 'cd'.repeat(32) })],
    ['malformed build_id', JSON.stringify({ build_id: 'not-a-build' })],
    ['retry with the same build_id', JSON.stringify({ build_id: 'ab'.repeat(32), retry: true })],
  ])('does not count a 2xx with %s as acknowledged', async (_label, reply) => {
    const { fetchImpl, posts } = transport(202, reply);
    const r = reporter(fetchImpl, { buildId: BUILD });
    await r.note(ORIGIN);
    now += MINUTE;
    await r.note(ORIGIN);
    expect(posts).toHaveLength(2);
  });

  it.each([
    ['no body', null],
    ['an empty body', ''],
    ['a JSON object without build_id', '{}'],
    ['a JSON object with other fields', JSON.stringify({ status: 'ok' })],
    ['a body that is not JSON', 'Accepted'],
    ['a JSON array', '[]'],
  ])('treats a 2xx with %s as an older service that stored it', async (_label, reply) => {
    const { fetchImpl, posts } = transport(202, reply);
    const r = reporter(fetchImpl, { buildId: BUILD });
    await r.note(ORIGIN);
    await traffic(r, 60);
    expect(posts).toHaveLength(1);
  });

  it('is done on a 2xx for a guard with no build id, unless the service asks for a retry', async () => {
    const plain = transport(202, JSON.stringify({ build_id: null }));
    const r1 = reporter(plain.fetchImpl);
    await r1.note(ORIGIN);
    await traffic(r1, 60);
    expect(plain.posts).toHaveLength(1);

    clearPulseToken();
    const retry = transport(202, JSON.stringify({ build_id: null, retry: true }));
    const r2 = reporter(retry.fetchImpl);
    await r2.note(ORIGIN);
    now += MINUTE;
    await r2.note(ORIGIN);
    expect(retry.posts).toHaveLength(2);
  });

  it('backs off from one minute, doubling to a 30-minute cap, and rests after a bounded number of attempts', async () => {
    const { fetchImpl, posts } = transport(503);
    const r = reporter(fetchImpl, { buildId: BUILD });
    const sentAt: number[] = [];
    const start = now;
    await r.note(ORIGIN);
    sentAt.push(0);
    // A day of traffic, one request a second's worth of chances compressed to one per minute.
    for (let i = 0; i < 24 * 60; i++) {
      now += MINUTE;
      const before = posts.length;
      await r.note(ORIGIN);
      if (posts.length > before) sentAt.push((now - start) / MINUTE);
    }
    const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]!);
    expect(gaps).toEqual([1, 2, 4, 8, 16, 30, 30, 30, 30, 30, 30]);
    expect(posts).toHaveLength(12);
    expect(r.due(ORIGIN)).toBe(false);
  });

  it('keeps each origin\'s backoff its own', async () => {
    let fail = true;
    const { fetchImpl, posts } = transport(202, (body) => JSON.stringify(fail ? { build_id: null, retry: true } : { build_id: body.build_id }));
    const r = reporter(fetchImpl, { buildId: BUILD });
    await r.note(ORIGIN);
    now += MINUTE;
    await r.note(ORIGIN);
    now += 2 * MINUTE;
    fail = false;
    await r.note(ORIGIN);
    expect(posts).toHaveLength(3);
    fail = true;
    now += MINUTE;
    await r.note('https://www.my-app.example.com');
    now += MINUTE;
    await r.note('https://www.my-app.example.com');
    expect(posts).toHaveLength(5);
  });

  it('does not let forged hosts the service will not verify spend the real origin\'s attempts', async () => {
    const { fetchImpl, posts } = transport(202, (body) =>
      JSON.stringify(body.origin === ORIGIN ? { build_id: body.build_id } : { build_id: null, retry: true }));
    const r = reporter(fetchImpl, { buildId: BUILD });
    // A forged host, timed to land just after each cooldown, for as long as it keeps getting attempts.
    for (let i = 0; i < 24 * 60; i++) {
      now += MINUTE;
      await r.note('https://forged.example.net');
    }
    expect(posts).toHaveLength(12);
    now += MINUTE;
    await r.note(ORIGIN);
    expect(posts).toHaveLength(13);
    expect(posts[12]!.body.origin).toBe(ORIGIN);
    expect(r.due(ORIGIN)).toBe(false);
  });

  it('sends at most one report a minute across origins, and tracks at most 16 origins', async () => {
    const { fetchImpl, posts } = transport(503);
    const r = reporter(fetchImpl, { buildId: BUILD });
    await r.note('https://h0.example.net');
    await r.note('https://h1.example.net'); // same minute: refused
    expect(posts).toHaveLength(1);
    for (let i = 1; i < 40; i++) {
      now += MINUTE;
      await r.note(`https://h${i}.example.net`);
    }
    expect(new Set(posts.map((p) => p.body.origin)).size).toBe(16);
    expect(r.due('https://h99.example.net')).toBe(false);
  });

  describe('refreshing the acknowledgement', () => {
    const DAY = 24 * 60 * MINUTE;
    const echo = (body: Record<string, unknown>) => JSON.stringify({ build_id: body.build_id });

    it('sends an acknowledged origin again on the first request once the acknowledgement is 24 hours old', async () => {
      const { fetchImpl, posts } = transport(202, echo);
      const r = reporter(fetchImpl, { buildId: BUILD });
      await r.note(ORIGIN);
      expect(posts).toHaveLength(1);

      now += DAY - 1;
      expect(r.due(ORIGIN)).toBe(false);
      await r.note(ORIGIN);
      expect(posts).toHaveLength(1);

      now += 1;
      expect(r.due(ORIGIN)).toBe(true);
      await r.note(ORIGIN);
      expect(posts).toHaveLength(2);
      expect(posts[1]!.body).toEqual({ origin: ORIGIN, build_id: BUILD });

      // The refresh was acknowledged, so the clock starts again from it.
      now += DAY - 1;
      await r.note(ORIGIN);
      expect(posts).toHaveLength(2);
      now += 1;
      await r.note(ORIGIN);
      expect(posts).toHaveLength(3);
    });

    it('sends nothing for an acknowledged origin while no request arrives', async () => {
      const { fetchImpl, posts } = transport(202, echo);
      const r = reporter(fetchImpl, { buildId: BUILD });
      await r.note(ORIGIN);
      now += 3 * DAY;
      expect(posts).toHaveLength(1);
      await r.note(ORIGIN);
      expect(posts).toHaveLength(2);
    });

    it('retries a refresh the service does not acknowledge through the same backoff and budget', async () => {
      let stored = true;
      const { fetchImpl, posts } = transport(202, (body) => (stored ? echo(body) : JSON.stringify({ build_id: null, retry: true })));
      const r = reporter(fetchImpl, { buildId: BUILD });
      await r.note(ORIGIN);
      now += DAY;
      stored = false;
      const start = now;
      const sentAt: number[] = [];
      for (let i = 0; i < 12 * 60; i++) {
        const before = posts.length;
        await r.note(ORIGIN);
        if (posts.length > before) sentAt.push((now - start) / MINUTE);
        now += MINUTE;
      }
      const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]!);
      expect(sentAt[0]).toBe(0);
      expect(gaps).toEqual([1, 2, 4, 8, 16, 30, 30, 30, 30, 30, 30]);
      expect(posts).toHaveLength(13);
      expect(r.due(ORIGIN)).toBe(false);
    });

    it('starts the backoff over after a refresh that succeeds on a retry', async () => {
      let stored = true;
      const { fetchImpl, posts } = transport(202, (body) => (stored ? echo(body) : JSON.stringify({ build_id: null, retry: true })));
      const r = reporter(fetchImpl, { buildId: BUILD });
      await r.note(ORIGIN);
      now += DAY;
      stored = false;
      await r.note(ORIGIN); // refresh, not stored
      now += MINUTE;
      await r.note(ORIGIN); // retry, not stored
      now += 2 * MINUTE;
      stored = true;
      await r.note(ORIGIN); // retry, stored
      expect(posts).toHaveLength(4);
      now += DAY;
      stored = false;
      await r.note(ORIGIN);
      expect(posts).toHaveLength(5);
      now += MINUTE; // a one-minute cooldown again, not the four it had reached
      await r.note(ORIGIN);
      expect(posts).toHaveLength(6);
    });

    it('gives an origin that used up its attempts a fresh budget 24 hours after the last one', async () => {
      let status = 503;
      const posts: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
        if (String(url).endsWith('/token')) {
          return new Response(JSON.stringify({ access_token: 'jwt', expires_in: 3600 }), { status: 200 });
        }
        posts.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ build_id: BUILD }), { status });
      });
      const r = reporter(fetchImpl, { buildId: BUILD });
      let lastAt = 0;
      for (let i = 0; i < 6 * 60; i++) {
        const before = posts.length;
        await r.note(ORIGIN);
        if (posts.length > before) lastAt = now;
        now += MINUTE;
      }
      expect(posts).toHaveLength(12);

      now = lastAt + DAY - 1;
      expect(r.due(ORIGIN)).toBe(false);
      await r.note(ORIGIN);
      expect(posts).toHaveLength(12);

      now = lastAt + DAY;
      await r.note(ORIGIN);
      expect(posts).toHaveLength(13);
      // A fresh budget: the cooldown is back to one minute, and twelve more attempts are allowed.
      for (let i = 0; i < 6 * 60; i++) {
        now += MINUTE;
        await r.note(ORIGIN);
      }
      expect(posts).toHaveLength(24);

      // And it ends like any other acknowledgement once the service stores it.
      status = 202;
      now += DAY;
      await r.note(ORIGIN);
      expect(posts).toHaveLength(25);
      await traffic(r, 120);
      expect(posts).toHaveLength(25);
    });

    it.each([
      ['an ignored report', 202, JSON.stringify({ status: 'ignored' }), BUILD],
      ['a legacy 2xx with no body', 202, null, BUILD],
      ['a legacy 2xx {}', 200, '{}', BUILD],
      ['a 2xx for a guard with no build id', 202, JSON.stringify({ build_id: null }), undefined],
    ])('refreshes after %s too', async (_label, status, reply, buildId) => {
      const { fetchImpl, posts } = transport(status, reply);
      const r = reporter(fetchImpl, { buildId });
      await r.note(ORIGIN);
      await traffic(r, 24 * 60 - 1);
      expect(posts).toHaveLength(1);
      now += MINUTE;
      await r.note(ORIGIN);
      expect(posts).toHaveLength(2);
    });

    it('still sends at most one report a minute when several refreshes fall due together', async () => {
      const { fetchImpl, posts } = transport(202, echo);
      const r = reporter(fetchImpl, { buildId: BUILD });
      const hosts = ['https://a.example.com', 'https://b.example.com', 'https://c.example.com'];
      for (const h of hosts) {
        await r.note(h);
        now += MINUTE;
      }
      expect(posts).toHaveLength(3);
      now += DAY;
      for (const h of hosts) await r.note(h);
      expect(posts).toHaveLength(4);
      now += MINUTE - 1;
      for (const h of hosts) await r.note(h);
      expect(posts).toHaveLength(4);
      now += 1;
      for (const h of hosts) await r.note(h);
      expect(posts).toHaveLength(5);
      now += MINUTE;
      for (const h of hosts) await r.note(h);
      expect(posts.map((p) => p.body.origin).slice(3)).toEqual(hosts);
    });

    it('sends one refresh when overlapping requests find it due together', async () => {
      const { fetchImpl, posts } = transport(202, echo);
      const r = reporter(fetchImpl, { buildId: BUILD });
      await r.note(ORIGIN);
      now += DAY;
      await Promise.all([r.note(ORIGIN), r.note(ORIGIN), r.note(ORIGIN)]);
      expect(posts).toHaveLength(2);
    });

    it('keeps the real origin refreshing on time while forged hosts come back for more rounds', async () => {
      const { fetchImpl, posts } = transport(202, (body) =>
        body.origin === ORIGIN ? echo(body) : JSON.stringify({ build_id: null, retry: true }));
      const r = reporter(fetchImpl, { buildId: BUILD });
      await r.note(ORIGIN);
      const forged = Array.from({ length: 15 }, (_, i) => `https://forged${i}.example.net`);
      const realAt: number[] = [0];
      const start = now;
      // Three days: forged hosts on every minute, the real origin on every minute after them.
      for (let i = 0; i < 3 * 24 * 60; i++) {
        now += MINUTE;
        for (const h of forged) await r.note(h);
        const before = posts.length;
        await r.note(ORIGIN);
        if (posts.length > before) realAt.push((now - start) / MINUTE);
      }
      // The forged hosts got a second round each…
      expect(posts.filter((p) => p.body.origin !== ORIGIN).length).toBeGreaterThan(15 * 12);
      // …and the real origin still refreshed once a day, at most a few minutes late, its own cooldown untouched.
      const gaps = realAt.slice(1).map((t, i) => t - realAt[i]!);
      expect(gaps).toHaveLength(3);
      for (const gap of gaps) {
        expect(gap).toBeGreaterThanOrEqual(24 * 60);
        expect(gap).toBeLessThanOrEqual(24 * 60 + 16);
      }
    });

    it('keeps tracking at most 16 origins after they are acknowledged', async () => {
      const { fetchImpl, posts } = transport(202, echo);
      const r = reporter(fetchImpl, { buildId: BUILD });
      for (let i = 0; i < 16; i++) {
        await r.note(`https://h${i}.example.net`);
        now += MINUTE;
      }
      now += DAY;
      expect(r.due('https://new.example.net')).toBe(false);
      await r.note('https://new.example.net');
      expect(posts).toHaveLength(16);
      expect(r.due('https://h0.example.net')).toBe(true);
    });
  });

  it('accepts an echoed build_id in upper case', async () => {
    const { fetchImpl, posts } = transport(202, JSON.stringify({ build_id: BUILD.toUpperCase() }));
    const r = reporter(fetchImpl, { buildId: BUILD });
    await r.note(ORIGIN);
    await traffic(r, 60);
    expect(posts).toHaveLength(1);
  });

  it('does not count a reply past 16 KiB as acknowledged', async () => {
    const { fetchImpl, posts } = transport(202, JSON.stringify({ build_id: BUILD, pad: 'x'.repeat(17 * 1024) }));
    const r = reporter(fetchImpl, { buildId: BUILD });
    await r.note(ORIGIN);
    now += MINUTE;
    await r.note(ORIGIN);
    expect(posts).toHaveLength(2);
  });

  it('reads a reply whose body is not a web stream (a custom transport)', async () => {
    const posts: unknown[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (String(url).endsWith('/token')) {
        return new Response(JSON.stringify({ access_token: 'jwt', expires_in: 3600 }), { status: 200 });
      }
      posts.push(init.body);
      return { ok: true, status: 202, headers: new Headers(), body: {}, text: async () => '' } as unknown as Response;
    });
    const r = reporter(fetchImpl, { buildId: BUILD });
    await r.note(ORIGIN);
    await traffic(r, 60);
    expect(posts).toHaveLength(1);
  });

  it('schedules no timer and bounds each attempt with an abort signal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
    try {
      const { fetchImpl, posts } = transport(503);
      const r = reporter(fetchImpl, { buildId: BUILD });
      await r.note(ORIGIN);
      expect(vi.getTimerCount()).toBe(0);
      expect(posts[0]!.signal).toBeInstanceOf(AbortSignal);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('publicOriginOf', () => {
  it('uses request.url when there is no proxy in front', () => {
    expect(publicOriginOf(req('https://my-app.example.com/path?q=1'))).toBe('https://my-app.example.com');
  });

  it('prefers the forwarded host over an internal request.url (a reverse-proxied SSR deploy)', () => {
    // What a React Router server behind a proxy that does not trust `X-Forwarded-*` sees: the app bound a
    // loopback port, while the address the visitor used rides the forwarded headers the proxy set.
    const request = new Request('http://127.0.0.1:8080/', {
      headers: { 'x-forwarded-host': 'lifestyle-886500.hostingersite.com', 'x-forwarded-proto': 'https' },
    });
    expect(publicOriginOf(request)).toBe('https://lifestyle-886500.hostingersite.com');
  });

  it('takes the client-most value of a forwarded-host chain and defaults the scheme to https', () => {
    expect(publicOriginOf(req('http://10.0.0.5/', { 'x-forwarded-host': 'app.example.com, internal-lb' })))
      .toBe('https://app.example.com');
  });

  it('reads an RFC 7239 Forwarded header when that is what the proxy sets', () => {
    expect(publicOriginOf(req('http://127.0.0.1/', { forwarded: 'for=203.0.113.1;host=shop.example.com;proto=https' })))
      .toBe('https://shop.example.com');
  });

  it('falls back to the Host header when no forwarded host is present', () => {
    expect(publicOriginOf(req('http://127.0.0.1:3000/', { host: 'published.example.com' })))
      .toBe('http://published.example.com');
  });

  it('falls back to request.url when the request carries no usable headers', () => {
    expect(publicOriginOf({ url: 'https://plain.example.com/' } as unknown as Request)).toBe('https://plain.example.com');
  });

  it('still yields a loopback origin the reporter then skips, rather than inventing one', () => {
    // publicOriginOf names what it sees; isLocalHost in note() is what refuses to report it.
    expect(publicOriginOf(req('http://localhost:3000/'))).toBe('http://localhost:3000');
  });
});
