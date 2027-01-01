import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPulseToken } from '../../src/pulse-token.js';
import { createDetectionReporter } from '../../src/protect/detections.js';

const RULE = { id: 'r1', rule_v2: [{ parameter: 'post.title', match: { type: 'contains', value: 'x' } }] };

/** A transport that answers the token exchange and records each detections POST, with a settable status. */
function transport(detectionStatus = 202) {
  const posts: Array<Record<string, unknown>> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
    const target = String(url);
    if (target.endsWith('/token')) {
      return new Response(JSON.stringify({ access_token: 'jwt', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    posts.push(JSON.parse(String(init.body)));
    return new Response('{}', { status: detectionStatus, headers: { 'content-type': 'application/json' } });
  });
  return { fetchImpl, posts };
}

const reporter = (fetchImpl: unknown) =>
  createDetectionReporter({ siteUuid: 'site-1', baseUrl: 'https://x.test/monitor/pulse', pulseAuth: 'site-secret-7', fetchImpl: fetchImpl as typeof fetch });

describe('detection reporter settle()', () => {
  beforeEach(() => clearPulseToken());
  afterEach(() => { clearPulseToken(); vi.restoreAllMocks(); });

  it('resolves only after the recorded detection has been delivered', async () => {
    const { fetchImpl, posts } = transport();
    const r = reporter(fetchImpl);
    r.record({ rule: RULE, phase: 'request', mode: 'block', path: '/a' });

    await r.settle();

    expect(posts).toHaveLength(1);
    expect(posts[0].detections).toHaveLength(1);
    expect(r.health().delivered).toBe(1);
  });

  it('resolves immediately, and sends nothing, when there is nothing to report', async () => {
    const { fetchImpl, posts } = transport();
    const r = reporter(fetchImpl);

    await r.settle();

    expect(posts).toHaveLength(0);
  });

  it('does not stop the reporter — a later detection still delivers', async () => {
    const { fetchImpl, posts } = transport();
    const r = reporter(fetchImpl);
    r.record({ rule: RULE, phase: 'request', mode: 'block', path: '/a' });
    await r.settle();
    r.record({ rule: RULE, phase: 'request', mode: 'block', path: '/b' });
    await r.settle();

    expect(posts).toHaveLength(2);
    expect(r.health().delivered).toBe(2);
  });

  it('is bounded: resolves within its budget even if delivery never acknowledges', async () => {
    vi.useFakeTimers();
    // A transport that answers the token but never resolves the detections POST.
    const fetchImpl = vi.fn(async (url: string) =>
      String(url).endsWith('/token')
        ? new Response(JSON.stringify({ access_token: 'jwt', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Promise<Response>(() => {}),
    );
    const r = reporter(fetchImpl);
    r.record({ rule: RULE, phase: 'request', mode: 'block', path: '/a' });

    let settled = false;
    const wait = r.settle(2_000).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(2_001);
    await wait;

    expect(settled).toBe(true);
    vi.useRealTimers();
  });

  it.each([
    ['the attempt', 200],
    ['the wait for its retry', 503],
  ])('sends what is recorded after the host ended %s with the request it began in', async (_name, status) => {
    vi.useFakeTimers();
    const { fetchImpl, posts } = transport();
    let first: string | null = null;
    let cut = true;
    const keys: string[] = [];
    const r = reporter(async (url: string, init: RequestInit = {}) => {
      if (String(url).endsWith('/token')) return fetchImpl(url, init);
      const key = (init.headers as Record<string, string>)['Idempotency-Key']!;
      if (!cut) { keys.push(key); return fetchImpl(url, init); }
      first = key;
      return status === 200 ? new Promise<Response>(() => {}) : new Response('', { status });
    });
    // No timer set in that request ever fires.
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 0) as unknown as typeof setTimeout);
    r.announce('managed');
    for (let i = 0; i < 50; i++) await Promise.resolve();
    timers.mockRestore();
    cut = false;
    expect(r.sending()).toBe(true);

    await vi.advanceTimersByTimeAsync(10_001);
    r.record({ rule: RULE, phase: 'request', mode: 'block', path: '/a' });
    await r.settle();

    // The declaration again, under its own key, then the detection.
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(first);
    expect(posts.at(-1)!.detections).toHaveLength(1);
    expect(r.health().delivered).toBe(1);
    expect(r.sending()).toBe(false);
    vi.useRealTimers();
  });
});
