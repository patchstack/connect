import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { createProtection } from '../../src/protect/runtime.js';

// Fetch checks a request's integrity metadata against the response that ends the redirect chain, not
// against a redirect along the way. Following redirects on the caller's behalf must keep that.

const BODY = 'final body';
const sri = (alg: string, text = BODY, encoding: 'base64' | 'base64url' = 'base64') =>
  `${alg}-${createHash(alg).update(text).digest(encoding)}`;

const nativeFetch = globalThis.fetch;
let protection: any;
let server: Server;
let base: string;
let slowStarted: () => void = () => {};

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/slow') {
      // Sends part of the body, then holds the rest back until the client goes away.
      res.write('partial');
      slowStarted();
      req.on('close', () => res.destroy());
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/final' });
      res.end('redirect body');
      return;
    }
    if (req.url === '/twice') {
      res.writeHead(307, { location: '/redirect' });
      res.end();
      return;
    }
    if (req.url === '/replay') {
      res.writeHead(307, { location: '/echo' });
      res.end();
      return;
    }
    if (req.url === '/echo') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => res.end(`echo ${Buffer.concat(chunks).toString()}`));
      return;
    }
    if (req.url === '/empty') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.end(BODY);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  protection?.uninstallEgress?.();
  protection?.stop?.();
  protection = undefined;
  globalThis.fetch = nativeFetch;
});

const guard = async () => {
  protection = await createProtection({ egress: true, mode: 'block', allowHosts: ['127.0.0.1'] });
  expect(globalThis.fetch).not.toBe(nativeFetch);
};

// The outcome of a call: the body it resolved with, or the class of the error it rejected with.
async function outcome(call: () => Promise<Response>) {
  try {
    const response = await call();
    return { body: await response.text(), status: response.status, redirected: response.redirected };
  } catch (error) {
    return { error: (error as Error).constructor.name };
  }
}

// Runs a call natively and under the guard, and expects the same outcome.
async function sameAsNative(path: string, init: RequestInit) {
  const native = await outcome(() => nativeFetch(base + path, init));
  await guard();
  const guarded = await outcome(() => fetch(base + path, init));
  expect(guarded).toEqual(native);
  return guarded;
}

describe('egress redirect following keeps integrity on the final response', () => {
  it('accepts the final body hash through a redirect', async () => {
    expect(await sameAsNative('/redirect', { integrity: sri('sha256') })).toEqual({
      body: BODY,
      status: 200,
      redirected: true,
    });
  });

  it('accepts the final body hash through more than one redirect, from a Request', async () => {
    await guard();
    const response = await fetch(new Request(`${base}/twice`, { integrity: sri('sha384') }));
    expect(await response.text()).toBe(BODY);
    expect(response.redirected).toBe(true);
    expect(response.url).toBe(`${base}/final`);
  });

  it('rejects a final body that does not match, with a TypeError', async () => {
    expect(await sameAsNative('/redirect', { integrity: sri('sha256', 'redirect body') })).toEqual({
      error: 'TypeError',
    });
    await expect(fetch(new Request(`${base}/twice`, { integrity: sri('sha256', 'other') }))).rejects.toThrow(TypeError);
    // A digest of the redirect's own body is not a digest of the response that ends the chain.
    await expect(
      fetch(new Request(`${base}/redirect`, { integrity: sri('sha256', 'redirect body') })),
    ).rejects.toThrow(TypeError);
  });

  it('checks integrity after replaying a body that can be read only once', async () => {
    await guard();
    const streamed = (text: string) =>
      new Request(`${base}/replay`, {
        method: 'POST',
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        }),
        duplex: 'half',
        integrity: sri('sha256', 'echo payload'),
      } as any);
    const response = await fetch(streamed('payload'));
    expect(await response.text()).toBe('echo payload');
    expect(response.redirected).toBe(true);
    await expect(fetch(streamed('other'))).rejects.toThrow(TypeError);
  });

  it('checks integrity on a response that does not redirect', async () => {
    expect(await sameAsNative('/final', { integrity: sri('sha512') })).toMatchObject({ body: BODY });
    expect(await outcome(() => fetch(`${base}/final`, { integrity: 'sha256-AAAA' }))).toEqual({ error: 'TypeError' });
  });

  it('rejects a response without a body when integrity is set', async () => {
    expect(await sameAsNative('/empty', { integrity: sri('sha256', '') })).toEqual({ error: 'TypeError' });
  });

  it('uses only the strongest algorithm named', async () => {
    // A matching sha256 does not count when a sha512 is named and none of the sha512 digests matches.
    expect(await sameAsNative('/redirect', { integrity: `${sri('sha256')} sha512-AAAA` })).toEqual({
      error: 'TypeError',
    });
    await expect(fetch(`${base}/redirect`, { integrity: `sha256-AAAA ${sri('sha384')}` })).resolves.toBeTruthy();
    // Any one digest of the strongest algorithm is enough.
    const multiple = await fetch(`${base}/redirect`, { integrity: `sha512-AAAA ${sri('sha512')}` });
    expect(await multiple.text()).toBe(BODY);
  });

  it('reads base64url digests and digests without padding', async () => {
    for (const integrity of [sri('sha256', BODY, 'base64url'), sri('sha256').replace(/=+$/, '')]) {
      expect(await sameAsNative('/redirect', { integrity })).toMatchObject({ body: BODY });
      protection?.uninstallEgress?.();
      protection?.stop?.();
      globalThis.fetch = nativeFetch;
    }
  });

  it('ignores the options of a token', async () => {
    // Node 20 and 22 reject a token with options; Node 24 and the SRI specification ignore them.
    await guard();
    const response = await fetch(`${base}/redirect`, { integrity: `${sri('sha256')}?option` });
    expect(await response.text()).toBe(BODY);
  });

  it('checks nothing when no token names a known algorithm', async () => {
    expect(await sameAsNative('/redirect', { integrity: 'md5-AAAA sha1-AAAA nonsense' })).toMatchObject({
      body: BODY,
    });
  });

  it('leaves integrity to the underlying fetch when the caller manages redirects', async () => {
    // Native `manual` checks the redirect's own body.
    expect(
      await sameAsNative('/redirect', { redirect: 'manual', integrity: sri('sha256', 'redirect body') }),
    ).toMatchObject({ body: 'redirect body', status: 302 });
    expect(await outcome(() => fetch(`${base}/redirect`, { redirect: 'manual', integrity: sri('sha256') }))).toEqual({
      error: 'TypeError',
    });
  });

  it('rejects with the abort reason when the call is aborted while the body is checked', async () => {
    await guard();
    const controller = new AbortController();
    const reason = new Error('stopped');
    const started = new Promise<void>((resolve) => (slowStarted = resolve));
    const pending = fetch(`${base}/slow`, { integrity: sri('sha256'), signal: controller.signal });
    await started;
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });
});

describe('egress redirect following keeps the options of a caller Request', () => {
  it('sends every hop with the Request cache, credentials, keepalive and mode options', async () => {
    const calls: Array<{ url: string; init: any }> = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      calls.push({ url: typeof input === 'string' ? input : input.url, init });
      return calls.length === 1
        ? new Response(null, { status: 302, headers: { location: '/next' } })
        : new Response('ok');
    }) as any;
    protection = await createProtection({ egress: true, mode: 'block' });

    const request = new Request('http://203.0.113.10/start', {
      cache: 'no-store',
      credentials: 'omit',
      keepalive: true,
      mode: 'same-origin',
      integrity: sri('sha256', 'ok'),
    });
    const response = await fetch(request);
    expect(await response.text()).toBe('ok');
    expect(calls[1].init).toMatchObject({
      cache: 'no-store',
      credentials: 'omit',
      keepalive: true,
      mode: 'same-origin',
      integrity: '',
      redirect: 'manual',
    });
    expect(calls[0].init).toMatchObject({ integrity: '', redirect: 'manual' });
  });

  it('leaves the default values of a Request out of every hop', async () => {
    const calls: Array<{ init: any }> = [];
    globalThis.fetch = (async (_input: any, init?: any) => {
      calls.push({ init });
      return calls.length === 1
        ? new Response(null, { status: 302, headers: { location: '/next' } })
        : new Response('ok');
    }) as any;
    protection = await createProtection({ egress: true, mode: 'block' });

    await fetch(new Request('http://203.0.113.10/start'));
    for (const key of ['cache', 'credentials', 'keepalive', 'mode', 'integrity']) {
      expect(calls[1].init).not.toHaveProperty(key);
    }
  });

  it('keeps the referrer of a Request on every hop of a real redirect', async () => {
    const referers: Array<string | undefined> = [];
    const echo = createServer((req, res) => {
      referers.push(req.headers.referer);
      if (req.url === '/start') {
        res.writeHead(302, { location: '/next' });
        res.end();
        return;
      }
      res.end('ok');
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${(echo.address() as { port: number }).port}`;
      const request = () => new Request(`${origin}/start`, { referrer: `${origin}/from` });
      // Node 20 and 22 send it on both hops; Node 24 copies a Request without it and sends none.
      expect(await (await nativeFetch(request())).text()).toBe('ok');
      const native = referers.splice(0);
      expect(native).toHaveLength(2);
      await guard();
      expect(await (await fetch(request())).text()).toBe('ok');
      expect(referers).toEqual(native);
      // An init with no member set is no init at all.
      referers.length = 0;
      await fetch(request(), { signal: undefined });
      expect(referers).toEqual(native);
    } finally {
      echo.closeAllConnections();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });

  it('refuses to follow a same-origin request to another origin, as native fetch does', async () => {
    const other = createServer((_req, res) => res.end('other'));
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const away = createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${(other.address() as { port: number }).port}/` });
      res.end();
    });
    await new Promise<void>((resolve) => away.listen(0, '127.0.0.1', resolve));
    try {
      const start = `http://127.0.0.1:${(away.address() as { port: number }).port}/`;
      const native = await outcome(() => nativeFetch(start, { mode: 'same-origin' }));
      expect(native).toEqual({ error: 'TypeError' });
      await guard();
      expect(await outcome(() => fetch(start, { mode: 'same-origin' }))).toEqual(native);
      expect(await outcome(() => fetch(new Request(start, { mode: 'same-origin' })))).toEqual(native);
      expect(await outcome(() => fetch(`${base}/redirect`, { mode: 'same-origin' }))).toMatchObject({ body: BODY });
    } finally {
      for (const each of [other, away]) {
        each.closeAllConnections();
        await new Promise<void>((resolve) => each.close(() => resolve()));
      }
    }
  });

  it('lets init options override those of the Request on every hop', async () => {
    const calls: Array<{ init: any }> = [];
    globalThis.fetch = (async (_input: any, init?: any) => {
      calls.push({ init });
      return calls.length === 1
        ? new Response(null, { status: 302, headers: { location: '/next' } })
        : new Response('ok');
    }) as any;
    protection = await createProtection({ egress: true, mode: 'block' });

    await fetch(new Request('http://203.0.113.10/start', { cache: 'no-store' }), { cache: 'reload' });
    expect(calls[1].init).toMatchObject({ cache: 'reload' });
  });
});
