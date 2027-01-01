import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PulseRuleClient } from '../../src/protect/engine/pulse-client.js';
import { startRefresh } from '../../src/protect/rules/refresh.js';
import { requestRefresh } from '../../src/protect/rules/request-refresh.js';

// A hosted function is frozen between requests: its clocks jump, its timers all fire on the thaw, and a
// fetch that was under way gets no answer.
const RULES = { firewall: [], whitelists: [], whitelist_keys: {} };
const answer = () => new Response(JSON.stringify(RULES), { status: 200, headers: { 'content-type': 'application/json' } });
const silent = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

let shift = 0;
beforeEach(() => {
  vi.useFakeTimers();
  shift = 0;
  const mono = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => mono() + shift);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
/** The process stands still for `ms`, then runs on. */
const freeze = async (ms: number) => {
  shift += ms;
  await vi.advanceTimersByTimeAsync(250);
};
const client = (options = {}) => new PulseRuleClient({ siteUuid: 'abc', baseUrl: 'https://x.test/pulse', timeoutMs: 5000, ...options });

describe('a rule fetch in a process that stands still', () => {
  it('is made again at once after the thaw', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => (++calls === 1 ? silent(init.signal!) : Promise.resolve(answer()))));
    const rules = client().getRules();
    await vi.advanceTimersByTimeAsync(500);
    await freeze(60_000);
    await expect(rules).resolves.toMatchObject({ success: true });
    expect(calls).toBe(2);
  });

  it('says it was interrupted where the second one is too, and does not say so of a slow service', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => silent(init.signal!)));
    const frozen = client().getRules();
    await freeze(60_000);
    await freeze(60_000);
    await expect(frozen).resolves.toMatchObject({ success: false, interrupted: true });
    const slow = client().getRules();
    await vi.advanceTimersByTimeAsync(5000);
    const result = await slow;
    expect(result).toMatchObject({ success: false, error: 'Request timed out' });
    expect(result.interrupted).toBeUndefined();
  });

  it('keeps one attempt at boot, through one standstill of an app busy starting', async () => {
    let release!: (response: Response) => void;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => Promise.race([silent(init.signal!), new Promise<Response>((resolve) => { release = resolve; })]));
    vi.stubGlobal('fetch', fetchMock);
    const rules = client({ boot: true }).getRules();
    await freeze(3_000);
    release(answer());
    await expect(rules).resolves.toMatchObject({ success: true });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('an interrupted refresh', () => {
  it('does not delay the next one a request starts', async () => {
    let clock = 0;
    const tick = vi.fn(async () => ({ ok: false, interrupted: true }));
    const refresher = requestRefresh(tick, { intervalMs: 1000, timeoutMs: 100, now: () => clock } as any);
    clock = 1500;
    await refresher.check()?.promise;
    await refresher.check()?.promise;
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('is due with the next request after a boot that got no answer', () => {
    const refresher = requestRefresh(async () => ({ ok: true }), { intervalMs: 60_000, timeoutMs: 100 } as any);
    expect(refresher.check()).toBeNull();
    refresher.expire();
    expect(refresher.check()).not.toBeNull();
  });

  it('does not make the poll back off', async () => {
    const times = async (status: object) => {
      const tick = vi.fn(async () => status);
      const stop = startRefresh(tick, { refreshMs: 1000 } as any) as any;
      await vi.advanceTimersByTimeAsync(20_000);
      (typeof stop === 'function' ? stop : stop?.stop)?.();
      return tick.mock.calls.length;
    };
    expect(await times({ ok: false, interrupted: true })).toBeGreaterThan(await times({ ok: false }));
  });
});
