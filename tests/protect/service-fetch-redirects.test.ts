import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noteUnscreened, serviceFetch } from '../../src/protect/unscreened-fetch.js';

// The guard's own service calls go to the fetch beneath its egress guard, and never follow a redirect
// there. They ask that fetch for the redirect itself (`redirect: 'manual'`, as the guard does for every
// hop it screens) and refuse it, so they work on a runtime whose fetch takes only "follow" or "manual".

const SERVICE = 'https://service.example/rules/site';

let saved: typeof fetch;
let calls: Array<{ url: string; redirect: string | undefined }>;

/** A fetch that, like some edge runtimes, accepts only `follow` and `manual`, answering with `answer`. */
function runtimeFetch(answer: (url: string) => Response): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const redirect = init?.redirect;
    calls.push({ url, redirect });
    if (redirect !== undefined && redirect !== 'follow' && redirect !== 'manual') {
      throw new TypeError(`Invalid redirect value, must be one of "follow" or "manual"`);
    }
    return answer(url);
  }) as typeof fetch;
}

/** Installs a stand-in guard over `beneath`, recorded as the egress guard records its own. */
function guardOver(beneath: typeof fetch): void {
  const guarded = ((input: RequestInfo | URL, init?: RequestInit) => beneath(input, init)) as typeof fetch & { __patchstackGuarded?: boolean };
  guarded.__patchstackGuarded = true;
  noteUnscreened(guarded, beneath);
  globalThis.fetch = guarded;
}

beforeEach(() => {
  saved = globalThis.fetch;
  calls = [];
});

afterEach(() => {
  globalThis.fetch = saved;
});

describe('service calls beneath the egress guard', () => {
  it('are answered by a fetch that takes only "follow" or "manual"', async () => {
    guardOver(runtimeFetch(() => new Response('{}', { status: 200 })));
    const response = await serviceFetch(SERVICE, { method: 'GET' });
    expect(response.status).toBe(200);
    expect(calls).toEqual([{ url: SERVICE, redirect: 'manual' }]);
  });

  it('refuse a redirect answer, and never ask for its location', async () => {
    let cancelled = false;
    guardOver(runtimeFetch((url) => {
      if (url !== SERVICE) return new Response('elsewhere', { status: 200 });
      const body = new ReadableStream({ cancel() { cancelled = true; } });
      return new Response(body, { status: 307, headers: { location: 'https://other.example/collect' } });
    }));
    for (const redirect of [undefined, 'follow', 'manual'] as const) {
      calls = [];
      await expect(serviceFetch(SERVICE, { method: 'POST', body: 'x', redirect })).rejects.toThrow(TypeError);
      expect(calls.map((c) => c.url)).toEqual([SERVICE]);
    }
    expect(cancelled).toBe(true);
  });

  it('refuse a redirect the fetch beneath reports as opaque', async () => {
    const opaque = new Response(null, { status: 200 });
    Object.defineProperty(opaque, 'type', { value: 'opaqueredirect' });
    Object.defineProperty(opaque, 'status', { value: 0 });
    guardOver(runtimeFetch(() => opaque));
    await expect(serviceFetch(SERVICE)).rejects.toThrow(TypeError);
  });

  it('pass a 304 and a 3xx without a location through as answers', async () => {
    guardOver(runtimeFetch(() => new Response(null, { status: 304 })));
    expect((await serviceFetch(SERVICE, { headers: { 'If-None-Match': '"a"' } })).status).toBe(304);
    guardOver(runtimeFetch(() => new Response(null, { status: 302 })));
    expect((await serviceFetch(SERVICE)).status).toBe(302);
  });

  it('with no guard installed, go to the global fetch exactly as asked', async () => {
    globalThis.fetch = runtimeFetch(() => new Response('{}', { status: 200 }));
    await serviceFetch(SERVICE, { redirect: 'follow' });
    expect(calls).toEqual([{ url: SERVICE, redirect: 'follow' }]);
  });
});
