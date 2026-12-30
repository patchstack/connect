import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';
import { serialise } from '../../src/protect/rules/refresh.js';

/**
 * Every way a guard can be asked to refresh — the poll loop, recovery, `refresh()`, a push — runs one
 * refresh at a time, so the rules in force are always those of the refresh that started last.
 */

const URL_OPT = 'https://x.test/monitor/pulse';
const CREDENTIAL = 'a-credential-long-enough-to-be-accepted-1234';
const SITE = '44444444-4444-4444-8444-444444444444';
const SECRET = 'a-refresh-secret-for-tests';

const rule = (id: string) => ({ id, rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: id } }] });
const bundle = (...ids: string[]) => ({ firewall: ids.map(rule), whitelists: [], whitelist_keys: {} });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('refresh triggers', () => {
  it('never let a slower, older refresh undo a newer one', async () => {
    // Rule fetches in order: boot; a slow one that answers with the rules as they were; then one that
    // carries a rule published since.
    let releaseSlow!: () => void;
    const slowReleased = new Promise<void>((resolve) => (releaseSlow = resolve));
    const answers: Array<() => Promise<Response>> = [
      async () => new Response(JSON.stringify(bundle('base')), { status: 200, headers: { etag: '"1"' } }),
      async () => {
        await slowReleased;
        return new Response(JSON.stringify(bundle('base')), { status: 200, headers: { etag: '"2"' } });
      },
      async () => new Response(JSON.stringify(bundle('base', 'published-later')), { status: 200, headers: { etag: '"3"' } }),
    ];
    let fetches = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!String(url).includes('/rules/')) return new Response('{}', { status: 200 });
        const answer = answers[Math.min(fetches, answers.length - 1)]!;
        fetches += 1;
        return answer();
      }),
    );

    const p: any = await createProtection({
      siteUuid: SITE,
      pulseAuth: CREDENTIAL,
      pulseRulesUrl: URL_OPT,
      refreshSecret: SECRET,
      reportManifest: false,
      mode: 'block',
      onError: () => {},
    });
    const ids = () => p.rules.request.map((r: any) => r.id).sort();

    const slow = p.refresh();
    await new Promise((resolve) => setTimeout(resolve, 10)); // the slow fetch is now in flight
    const pushed = p.refreshHandler()(new Request('https://app.test/refresh', { method: 'POST', headers: { 'x-patchstack-refresh': SECRET } }));
    // The older answer arrives well after a push could have finished on its own — which is exactly the
    // order that lets it land last when the two run side by side.
    setTimeout(releaseSlow, 100);

    expect(await (await pushed).json()).toEqual({ refreshed: true });
    await slow;
    expect(ids()).toEqual(['base', 'published-later']);
    expect(fetches).toBe(3);
    p.stop();
  });
});

describe('the serialiser on its own', () => {
  it('runs one tick at a time, and a call made during one gets a tick that starts after it', async () => {
    const events: string[] = [];
    let n = 0;
    const releases: Array<() => void> = [];
    const tick = serialise(async () => {
      const id = ++n;
      events.push(`start ${id}`);
      await new Promise<void>((resolve) => releases.push(resolve));
      events.push(`end ${id}`);
      return { ok: true, id };
    });

    const first = tick();
    await Promise.resolve();
    const second = tick();
    const third = tick();
    expect(second).toBe(third); // shared: a burst costs one extra tick, not one each

    releases.shift()!();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    releases.shift()!();

    expect(await second).toEqual({ ok: true, id: 2 });
    expect(events).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
  });

  it('still runs the next tick when the one before it failed', async () => {
    let n = 0;
    const tick = serialise(async () => {
      n += 1;
      if (n === 1) throw new Error('first fails');
      return { ok: true };
    });

    const first = tick();
    const second = tick();

    await expect(first).rejects.toThrow('first fails');
    expect(await second).toEqual({ ok: true });
  });
});

// A framework that renders inside an async context and holds open a fetch made there, as Next.js does in a
// prerender: a refresh started in one, or one whose fetch never settles at all, does not stop later ones.
describe('a rule refresh whose fetch is held open', () => {
  const answering = (id: string) => new Response(JSON.stringify(bundle('base', id)), { status: 200, headers: { etag: `"${id}"` } });

  it('started inside a render, on a guard built there, fetches from outside it', async () => {
    const { AsyncLocalStorage } = await import('node:async_hooks');
    vi.stubGlobal('AsyncLocalStorage', AsyncLocalStorage);
    vi.resetModules();
    const fresh = await import('../../src/protect/runtime.js');
    const render = new AsyncLocalStorage<{ type: string }>();
    let next = 'boot';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!String(url).includes('/rules/')) return new Response('{}', { status: 200 });
      if (render.getStore()?.type === 'prerender') return new Promise<Response>(() => {});
      return answering(next);
    }));
    vi.stubGlobal('AsyncLocalStorage', undefined);
    const options = { siteUuid: SITE, pulseAuth: CREDENTIAL, pulseRulesUrl: URL_OPT, reportManifest: false, mode: 'block', refreshMs: 0, onError: () => {} };
    const p: any = await fresh.createProtection(options as never);
    const ids = () => p.rules.request.map((r: any) => r.id).sort();
    next = 'from-render';
    await render.run({ type: 'prerender' }, () => p.refresh());
    expect(ids()).toEqual(['base', 'from-render']);
    next = 'later';
    await p.refresh();
    expect(ids()).toEqual(['base', 'later']);
    await p.stop();
  });

  it('that never settles frees the refresh once its time is up, and the next one runs', async () => {
    let next = 'boot';
    let hold = false;
    let heldOnce!: () => void;
    const holding = new Promise<void>((resolve) => (heldOnce = resolve));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!String(url).includes('/rules/')) return new Response('{}', { status: 200 });
      if (hold) {
        hold = false;
        heldOnce();
        return new Promise<Response>(() => {});
      }
      return answering(next);
    }));
    const p: any = await createProtection({ siteUuid: SITE, pulseAuth: CREDENTIAL, pulseRulesUrl: URL_OPT, reportManifest: false, mode: 'block', refreshMs: 0, onError: () => {} } as never);
    const ids = () => p.rules.request.map((r: any) => r.id).sort();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      hold = true;
      const held = p.refresh();
      await holding;
      next = 'after';
      const after = p.refresh();
      await vi.advanceTimersByTimeAsync(61_000);
      await held;
      await after;
      expect(ids()).toEqual(['after', 'base']);
    } finally {
      vi.useRealTimers();
      await p.stop();
    }
  });

  it('given up on, and settling after a newer one, puts back neither its rules nor its tag', async () => {
    let releaseSlow!: () => void;
    const slowReleased = new Promise<void>((resolve) => (releaseSlow = resolve));
    let heldOnce!: () => void;
    const holding = new Promise<void>((resolve) => (heldOnce = resolve));
    const answers: Array<() => Promise<Response>> = [
      async () => new Response(JSON.stringify(bundle('base')), { status: 200, headers: { etag: '"1"' } }),
      async () => {
        heldOnce();
        await slowReleased;
        return new Response(JSON.stringify(bundle('base')), { status: 200, headers: { etag: '"2"' } });
      },
      async () => new Response(JSON.stringify(bundle('base', 'published-later')), { status: 200, headers: { etag: '"3"' } }),
    ];
    let fetches = 0;
    const tags: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      if (!String(url).includes('/rules/')) return new Response('{}', { status: 200 });
      tags.push(init?.headers?.['If-None-Match'] ?? null);
      const answer = answers[Math.min(fetches, answers.length - 1)]!;
      fetches += 1;
      return answer(); // the abort is ignored
    }));
    const p: any = await createProtection({ siteUuid: SITE, pulseAuth: CREDENTIAL, pulseRulesUrl: URL_OPT, reportManifest: false, mode: 'block', refreshMs: 0, onError: () => {} } as never);
    const ids = () => p.rules.request.map((r: any) => r.id).sort();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const slow = p.refresh();
      await holding;
      await vi.advanceTimersByTimeAsync(61_000);
      await slow;
      await p.refresh();
      expect(ids()).toEqual(['base', 'published-later']);
      releaseSlow();
      await vi.advanceTimersByTimeAsync(100);
      expect(ids()).toEqual(['base', 'published-later']);
      // The next request revalidates against the newer refresh's tag, not the abandoned one's.
      await p.refresh();
      expect(tags.at(-1)).toBe('"3"');
    } finally {
      vi.useRealTimers();
      await p.stop();
    }
  });
});
