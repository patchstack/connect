import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import diagnostics from 'node:diagnostics_channel';
import type { AddressInfo } from 'node:net';
import { installEgressGuard } from '../../src/protect/egress.js';

// undici follows a redirect itself, in the `undici` package's fetch and its redirect handler, and in a
// fetch saved before the guard wrapped the global one. The guard reads those requests on undici's
// diagnostics channels and takes off the credentials a redirect to another origin may not carry, as it
// does for node:http clients. scripts/undici-redirects.mjs runs the same against each undici release line.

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
  vi.useRealTimers();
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

  it('keeps them on a redirect to the same origin', async () => {
    await savedFetch(redirect(urlA(), `${urlA()}/land`), { headers: credentials }).then((r) => r.text());
    expect(seen).toEqual([{ at: 'A/land', key: 'K', authorization: 'Bearer T', cookie: 'sid=S' }]);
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

  it("takes them off a request fetch's redirect step makes, until the next turn", () => {
    redirected(['x-api-key', 'K'], 'http://b.test/land', () => {});
    function httpRedirectFetch() {
      return made('http://b.test', '/land', ['x-api-key', 'K']);
    }
    expect(httpRedirectFetch().headers).toEqual([]);
  });

  it("takes them off a request a marked redirect step makes, whatever the step's name", () => {
    redirected(['x-api-key', 'K'], 'http://b.test/land', () => {});
    // What a bundle minified after the build plugins marked the step holds: no name left to read.
    const step = (globalThis as any)[Symbol.for('@patchstack/connect.undiciRedirectStep')];
    expect(typeof step).toBe('function');
    const a = () => made('http://b.test', '/land', ['x-api-key', 'K']);
    expect(step(a, undefined, []).headers).toEqual([]);
    expect(step.running).toBe(0);
    // Outside the step, a request of the application's own to the same Location keeps its headers.
    redirected(['x-api-key', 'K'], 'http://b.test/land', () => {});
    expect(a().headers).toEqual(['x-api-key', 'K']);
    // A step that throws leaves the count where it was.
    expect(() => step(() => { throw new Error('x'); }, undefined, [])).toThrow('x');
    expect(step.running).toBe(0);
  });

  it("leaves one fetch's redirect step makes once the redirect is no longer in hand", () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    redirected(['x-api-key', 'K'], 'http://b.test/land', () => {});
    vi.setSystemTime(Date.now() + 5_000);
    function httpRedirectFetch() {
      return made('http://b.test', '/land', ['x-api-key', 'K']);
    }
    expect(httpRedirectFetch().headers).toEqual(['x-api-key', 'K']);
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
