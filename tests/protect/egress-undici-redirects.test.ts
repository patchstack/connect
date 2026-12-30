import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import diagnostics from 'node:diagnostics_channel';
import type { AddressInfo } from 'node:net';
import { installEgressGuard } from '../../src/protect/egress.js';

// undici follows a redirect itself, in the `undici` package's fetch and its redirect handler, and in a
// fetch saved before the guard wrapped the global one. The guard reads those requests on undici's
// diagnostics channels and takes credentials off: those a redirect to another origin may not carry, as it
// does for node:http clients, behind undici's redirect handler, and every one behind fetch's redirect step.

// Node's own fetch, saved before any guard: it follows redirects inside undici.
const savedFetch = globalThis.fetch;

const servers: http.Server[] = [];
const seen: Array<{ at: string; key?: string; authorization?: string; cookie?: string }> = [];
let A = 0;
let B = 0;
let release: () => void = () => {};

const listen = (name: string) =>
  new Promise<number>((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/redir') {
        res.writeHead(Number(url.searchParams.get('s') ?? 302), { location: url.searchParams.get('to')! });
        return res.end('moved');
      }
      seen.push({ at: `${name}${url.pathname}`, key: req.headers['x-api-key'] as string | undefined, authorization: req.headers.authorization, cookie: req.headers.cookie });
      res.end('ok');
    });
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    servers.push(server);
  });

const urlA = () => `http://127.0.0.1:${A}`;
// The same loopback server by another name: another origin.
const urlB = () => `http://localhost:${B}`;
const redirect = (from: string, to: string, status = 302) => `${from}/redir?s=${status}&to=${encodeURIComponent(to)}`;
const credentials = { 'x-api-key': 'K', authorization: 'Bearer T', cookie: 'sid=S' };

beforeAll(async () => {
  A = await listen('A');
  B = await listen('B');
  release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false, redirectSensitiveHeaders: ['x-api-key'] });
});

afterAll(() => {
  release();
  for (const server of servers) {
    server.close();
    server.closeAllConnections?.();
  }
});

afterEach(() => {
  seen.length = 0;
});

describe('a fetch that follows redirects inside undici', () => {
  it('takes configured credentials off a redirect to another origin', async () => {
    await savedFetch(redirect(urlA(), `${urlB()}/land`), { headers: credentials }).then((r) => r.text());
    expect(seen).toEqual([{ at: 'B/land', key: undefined, authorization: undefined, cookie: undefined }]);
  });

  it('takes them off a 307, which keeps the method and body', async () => {
    await savedFetch(redirect(urlA(), `${urlB()}/land`, 307), { method: 'POST', body: 'x', headers: credentials }).then((r) => r.text());
    expect(seen.map((s) => [s.at, s.key])).toEqual([['B/land', undefined]]);
  });

  it('takes them off a redirect to the same origin too: no channel says which redirect fetch follows', async () => {
    await savedFetch(redirect(urlA(), `${urlA()}/land`), { headers: credentials }).then((r) => r.text());
    expect(seen).toEqual([{ at: 'A/land', key: undefined, authorization: undefined, cookie: undefined }]);
  });

  it('keeps them off when the chain comes back to the first origin', async () => {
    await savedFetch(redirect(urlA(), redirect(urlB(), `${urlA()}/land`)), { headers: credentials }).then((r) => r.text());
    expect(seen.map((s) => [s.at, s.key])).toEqual([['A/land', undefined]]);
  });

  it('leaves a request the application makes itself after redirect: manual', async () => {
    const res = await savedFetch(redirect(urlA(), `${urlB()}/land`), { headers: credentials, redirect: 'manual' });
    await res.text();
    await savedFetch(res.headers.get('location')!, { headers: { 'x-api-key': 'B-KEY' } }).then((r) => r.text());
    expect(seen.map((s) => [s.at, s.key])).toEqual([['B/land', 'B-KEY']]);
  });

  it('leaves a request of its own to the same origin made while a redirect is followed', async () => {
    await Promise.all([
      savedFetch(redirect(urlA(), `${urlB()}/land`), { headers: credentials }).then((r) => r.text()),
      savedFetch(`${urlB()}/own`, { headers: { 'x-api-key': 'B-KEY' } }).then((r) => r.text()),
    ]);
    expect(Object.fromEntries(seen.map((s) => [s.at, s.key]))).toEqual({ 'B/land': undefined, 'B/own': 'B-KEY' });
  });
});

// Requests to the same Location, some redirect: 'manual' and followed by the application with the
// credential it means to send there, some followed by fetch.
describe('redirects to the same Location, followed by the application and by fetch', () => {
  const keys = () => Object.fromEntries(seen.map((s) => [s.at, s.key]));
  const manual = async (from: string, to: string, key: string) => {
    const res = await savedFetch(redirect(from, to), { headers: { 'x-api-key': key }, redirect: 'manual' });
    await res.text();
    await savedFetch(res.headers.get('location')!, { headers: { 'x-api-key': key } }).then((r) => r.text());
  };
  const followed = (from: string, to: string, key: string) =>
    savedFetch(redirect(from, to), { headers: { 'x-api-key': key } }).then((r) => r.text());

  for (const order of ['manual first', 'followed first']) {
    it(`keeps the application's own credential and takes fetch's off, concurrently, ${order}`, async () => {
      for (let round = 0; round < 5; round++) {
        seen.length = 0;
        const runs = [
          () => manual(urlB(), `${urlB()}/m`, 'B-KEY'),
          () => followed(urlA(), `${urlB()}/a`, 'A-KEY'),
          () => manual(urlA(), `${urlB()}/m2`, 'A2-KEY'),
          () => followed(urlB(), `${urlB()}/a2`, 'B2-KEY'),
        ];
        await Promise.all((order === 'manual first' ? runs : runs.reverse()).map((run) => run()));
        expect(keys()).toEqual({ 'B/m': 'B-KEY', 'B/m2': 'A2-KEY', 'B/a': undefined, 'B/a2': undefined });
      }
    });
  }
});

// Requests as undici announces them, in the shapes its release lines hold headers in.
describe('undici requests as announced on its channels', () => {
  const create = diagnostics.channel('undici:request:create');
  const answered = diagnostics.channel('undici:request:headers');
  const location = (to: string) => [Buffer.from('Location'), Buffer.from(to)];

  type Fake = { origin: string; path: string; headers: unknown; onComplete: (trailers?: unknown) => unknown };
  const made = (origin: string, path: string, headers: unknown, onComplete: Fake['onComplete'] = () => {}): Fake => {
    const request = { origin, path, headers, onComplete };
    create.publish({ request });
    return request;
  };
  // A request answered with a redirect, whose answer's end makes `next`.
  const redirected = (headers: unknown, to: string, next: () => void, statusCode = 302) => {
    const request = made('http://a.test', '/start', headers, () => next());
    answered.publish({ request, response: { statusCode, headers: location(to), statusText: '' } });
    return request;
  };

  it('takes credentials off a 5.x request, its headers written as lines', () => {
    let next: Fake | undefined;
    const first = redirected('x-api-key: K\r\naccept: */*\r\ncookie: sid=S\r\n', 'http://b.test/land', () => {
      next = made('http://b.test', '/land', 'x-api-key: K\r\naccept: */*\r\ncookie: sid=S\r\n');
    });
    first.onComplete();
    expect(next!.headers).toBe('accept: */*\r\n');
  });

  it('takes them off a 6.x and 7.x request, its headers a flat list', () => {
    let next: Fake | undefined;
    const first = redirected(['x-api-key', 'K', 'accept', '*/*'], 'http://b.test/land', () => {
      next = made('http://b.test', '/land', ['X-Api-Key', ['K', 'K2'], 'accept', '*/*']);
    });
    first.onComplete();
    expect(next!.headers).toEqual(['accept', '*/*']);
  });

  it('takes them off an 8.x request, whose answer ends in onResponseEnd', () => {
    let next: Fake | undefined;
    const request = { origin: 'http://a.test', path: '/start', headers: ['x-api-key', 'K', 'accept', '*/*'], onResponseEnd: () => {
      next = made('http://b.test', '/land', ['x-api-key', 'K', 'accept', '*/*']);
    } };
    create.publish({ request });
    answered.publish({ request, response: { statusCode: 302, headers: location('http://b.test/land'), statusText: '' } });
    request.onResponseEnd();
    expect(next!.headers).toEqual(['accept', '*/*']);
  });

  it('takes them off a request whose headers are an object', () => {
    let next: Fake | undefined;
    const first = redirected({ 'x-api-key': 'K' }, 'http://b.test/land', () => {
      next = made('http://b.test', '/land', { 'X-API-KEY': 'K', accept: '*/*' });
    });
    first.onComplete();
    expect(next!.headers).toEqual({ accept: '*/*' });
  });

  it('takes them off a 300, which undici follows too, and any other 3xx but 304', () => {
    for (const status of [300, 305, 399]) {
      let next: Fake | undefined;
      const first = redirected(['x-api-key', 'K', 'accept', '*/*'], 'http://b.test/land', () => {
        next = made('http://b.test', '/land', ['x-api-key', 'K', 'accept', '*/*']);
      }, status);
      first.onComplete();
      expect(next!.headers).toEqual(['accept', '*/*']);
    }
    let after: Fake | undefined;
    const notModified = redirected(['x-api-key', 'K'], 'http://b.test/land', () => {
      after = made('http://b.test', '/land', ['x-api-key', 'K']);
    }, 304);
    notModified.onComplete();
    expect(after!.headers).toEqual(['x-api-key', 'K']);
  });

  it('takes off only the cookies the first origin was sent', () => {
    let next: Fake | undefined;
    const first = redirected(['cookie', 'sid=S'], 'http://b.test/land', () => {
      next = made('http://b.test', '/land', ['cookie', 'sid=S; theirs=T']);
    });
    first.onComplete();
    expect(next!.headers).toEqual(['cookie', 'theirs=T']);
  });

  it('keeps them on a redirect to the same origin', () => {
    let next: Fake | undefined;
    const first = redirected(['x-api-key', 'K'], 'http://a.test/land', () => {
      next = made('http://a.test', '/land', ['x-api-key', 'K']);
    });
    first.onComplete();
    expect(next!.headers).toEqual(['x-api-key', 'K']);
  });

  it('leaves a request made outside the redirect step', () => {
    redirected(['x-api-key', 'K'], 'http://b.test/land', () => {});
    const other = made('http://b.test', '/land', ['x-api-key', 'B-KEY']);
    expect(other.headers).toEqual(['x-api-key', 'B-KEY']);
  });

  it("takes every credential off a request fetch's redirect step makes, to the same origin too", () => {
    redirected(['x-api-key', 'K'], 'http://b.test/land', () => {});
    function httpRedirectFetch() {
      return made('http://b.test', '/land', ['x-api-key', 'K', 'cookie', 'sid=S', 'accept', '*/*']);
    }
    expect(httpRedirectFetch().headers).toEqual(['accept', '*/*']);
  });

  it('follows one redirect once: a second request to the Location keeps its headers', () => {
    const nexts: Fake[] = [];
    const first = redirected(['x-api-key', 'K'], 'http://b.test/land', () => {
      nexts.push(made('http://b.test', '/land', ['x-api-key', 'K']));
      nexts.push(made('http://b.test', '/land', ['x-api-key', 'B-KEY']));
    });
    first.onComplete();
    expect(nexts.map((n) => n.headers)).toEqual([[], ['x-api-key', 'B-KEY']]);
  });

  it('leaves a request whose headers it cannot read', () => {
    let next: Fake | undefined;
    const first = redirected(['x-api-key', 'K'], 'http://b.test/land', () => {
      next = made('http://b.test', '/land', 42);
    });
    expect(() => first.onComplete()).not.toThrow();
    expect(next!.headers).toBe(42);
  });
});
