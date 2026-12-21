import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { parse } from 'node:url';
import type { AddressInfo } from 'node:net';
import { credentialMayFollow, installEgressGuard } from '../../src/protect/egress.js';

// A client built on node:http follows a redirect by sending a new request to its Location. Where that is
// another site, the credentials the first request carried are taken off, as fetch takes them off; to the
// same origin they go on untouched.

const servers: http.Server[] = [];
const seen: Array<{ at: string; authorization?: string; cookie?: string }> = [];
let A = 0;
let B = 0;
let C = 0;
let release: () => void = () => {};

const listen = (handler: http.RequestListener) =>
  new Promise<number>((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    servers.push(server);
  });

beforeAll(async () => {
  A = await listen((req, res) => {
    const to: Record<string, string> = {
      '/same': `http://127.0.0.1:${A}/land`,
      '/cross': `http://localhost:${B}/land`,
      '/chain': `http://localhost:${B}/bounce`,
      '/home': `http://localhost:${B}/home`,
      '/sibling': `http://b.example.test:${B}/land`,
      '/port': `http://127.0.0.1:${C}/land`,
      '/pipe': `http://localhost:${B}/la|nd?q='|`,
    };
    if (to[req.url!]) {
      res.writeHead(302, { location: to[req.url!] });
      return res.end();
    }
    seen.push({ at: `A${req.url}`, authorization: req.headers.authorization, cookie: req.headers.cookie });
    res.end('ok');
  });
  B = await listen((req, res) => {
    if (req.url === '/bounce') {
      res.writeHead(307, { location: `http://127.0.0.1:${C}/land` });
      return res.end();
    }
    if (req.url === '/home') {
      res.writeHead(307, { location: `http://127.0.0.1:${A}/land` });
      return res.end();
    }
    seen.push({ at: `B${req.url}`, authorization: req.headers.authorization, cookie: req.headers.cookie });
    res.end('ok');
  });
  C = await listen((req, res) => {
    seen.push({ at: `C${req.url}`, authorization: req.headers.authorization, cookie: req.headers.cookie });
    res.end('ok');
  });
});

afterAll(() => {
  for (const server of servers) server.close();
});

afterEach(() => {
  release();
  release = () => {};
  seen.length = 0;
});

const guard = async () => {
  release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
};

// Every name resolves here, so two names can be two sites on this machine.
const lookup = (_host: string, options: any, cb: any) => {
  if (typeof options === 'function') cb = options;
  if (options?.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
  else cb(null, '127.0.0.1', 4);
};

/**
 * Follow redirects as node-fetch 2.6.6 does: from inside the response listener, every hop sends the
 * headers of the first, as arrays, to the next Location, its path built with the legacy parser.
 * `strip` drops credentials where the client itself would (got, on another host).
 */
function follow(url: string, headers: Record<string, any>, strip = false): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const send = (current: string, sent: Record<string, any>, hop: number) => {
      const target = parse(current);
      const req = http.request({ protocol: target.protocol, hostname: target.hostname, port: target.port, path: target.path, headers: sent, lookup, agent: false }, (response) => {
        response.resume();
        const location = response.headers.location;
        if (!location || hop >= 5 || !response.statusCode || response.statusCode < 300 || response.statusCode >= 400) {
          response.on('end', () => resolve());
          return;
        }
        // The legacy parser leaves these for the request to encode, as node-fetch's `resolve_url` does.
        const next = new URL(location, current).href.replace(/%7C/gi, '|').replace(/%27/g, "'");
        let rest = sent;
        if (strip && new URL(next).host !== new URL(current).host) {
          const { authorization: _a, cookie: _c, ...others } = sent;
          rest = others;
        }
        send(next, rest, hop + 1);
      });
      req.on('error', reject);
      req.end();
    };
    send(url, headers, 0);
  });
}

const credentials = { authorization: ['Bearer T0KEN'], cookie: ['sid=S3SSION'] };

describe('credentials on redirects a node:http client follows itself', () => {
  it('takes them off a redirect to another site, as fetch does', async () => {
    await guard();
    await follow(`http://127.0.0.1:${A}/cross`, credentials);
    expect(seen).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
  });

  it('leaves them on a redirect to the same origin', async () => {
    await guard();
    await follow(`http://127.0.0.1:${A}/same`, credentials);
    expect(seen).toEqual([{ at: 'A/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' }]);
  });

  it('keeps them off along a chain, back at the origin they were sent to too', async () => {
    await guard();
    // A → another site → the first host on another port: another origin, still off.
    await follow(`http://127.0.0.1:${A}/chain`, credentials);
    await follow(`http://127.0.0.1:${A}/port`, credentials);
    // A → another site → A again: once taken off, they stay off, as fetch does.
    await follow(`http://127.0.0.1:${A}/home`, credentials);
    // A cookie is not tied to a port: straight to the first host on another port it still goes; once
    // taken off on the way through another site, it stays off.
    expect(seen).toEqual([
      { at: 'C/land', authorization: undefined, cookie: undefined },
      { at: 'C/land', authorization: undefined, cookie: 'sid=S3SSION' },
      { at: 'A/land', authorization: undefined, cookie: undefined },
    ]);
  });

  it('changes nothing a client already strips, and keeps a cookie from a sibling host', async () => {
    await guard();
    await follow(`http://127.0.0.1:${A}/cross`, credentials, true);
    // b.example.test may be another tenant of a shared domain: without the public suffix list a cookie
    // stays with its host.
    await follow(`http://a.example.test:${A}/sibling`, { cookie: 'sid=J4R', authorization: 'Bearer T0KEN' });
    expect(seen).toEqual([
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
    ]);
  });

  it('strips whatever the Location\'s path holds, every spelling of a name, and auth', async () => {
    await guard();
    await follow(`http://127.0.0.1:${A}/pipe`, credentials);
    await follow(`http://127.0.0.1:${A}/cross`, { Authorization: 'Bearer T0KEN', authorization: 'Bearer T0KEN' });
    expect(seen).toEqual([
      { at: 'B/la%7Cnd?q=%27%7C', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
    ]);
    seen.length = 0;
    // `auth` becomes the Authorization header: taken off as one.
    await new Promise<void>((resolve) => {
      http.get({ host: '127.0.0.1', port: A, path: '/cross', auth: 'user:pass' }, (res) => {
        res.resume();
        const options = { host: 'localhost', port: B, path: '/land', auth: 'user:pass', lookup };
        http.get(options, (r) => r.resume().on('end', resolve));
        expect(options.auth).toBe('user:pass');
      });
    });
    expect(seen).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
  });

  it('never changes a request made outside the redirect\'s listeners, nor the caller\'s options', async () => {
    await guard();
    // A client that stripped the credentials itself; then the app asks for the Location directly.
    await follow(`http://127.0.0.1:${A}/cross`, credentials, true);
    const headers = { authorization: 'Bearer T0KEN' };
    const options = { host: 'localhost', port: B, path: '/land', headers, lookup };
    await new Promise<void>((resolve) => http.get(options, (res) => res.resume().on('end', resolve)));
    expect(seen).toEqual([
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: 'Bearer T0KEN', cookie: undefined },
    ]);
    // Inside the listener, a request with the same credential is the redirect followed; the caller's
    // object is copied, never changed.
    seen.length = 0;
    const own = { authorization: 'Bearer T0KEN' };
    await new Promise<void>((resolve) => {
      http.get({ host: '127.0.0.1', port: A, path: '/cross', headers: own }, (res) => {
        res.resume();
        const next = { host: 'localhost', port: B, path: '/land', headers: own, lookup };
        http.get(next, (r) => r.resume().on('end', resolve));
        expect(next.headers).toBe(own);
      });
    });
    expect(own).toEqual({ authorization: 'Bearer T0KEN' });
    expect(seen).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
  });

  it('follows a redirect through a forward proxy, which carries the URL in its path', async () => {
    await guard();
    // A proxy on C's port that forwards each request to the URL in its path.
    const proxy = http.createServer((req, res) => {
      const target = new URL(req.url!);
      const upstream = http.request({ hostname: '127.0.0.1', port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    try {
      await new Promise<void>((resolve, reject) => {
        const send = (url: string) => {
          const req = http.request({ host: '127.0.0.1', port, path: url, headers: credentials, agent: false }, (res) => {
            res.resume();
            if (res.statusCode === 302) send(new URL(res.headers.location!, url).href);
            else res.on('end', resolve);
          });
          req.on('error', reject);
          req.end();
        };
        send(`http://127.0.0.1:${A}/cross`);
      });
    } finally {
      proxy.close();
    }
    expect(seen).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
  });

  it('keeps Proxy-Authorization on a redirect through the same proxy: it is the proxy\'s', async () => {
    await guard();
    const heard: Array<string | undefined> = [];
    const proxy = http.createServer((req, res) => {
      heard.push(req.headers['proxy-authorization'] as string | undefined);
      const target = new URL(req.url!);
      const upstream = http.request({ hostname: '127.0.0.1', port: target.port, path: target.pathname + target.search, method: req.method }, (r) => {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    try {
      await new Promise<void>((resolve, reject) => {
        const send = (url: string, host: string) => {
          const req = http.request({ host, port, path: url, headers: { 'proxy-authorization': 'Basic UFJPWFk=' }, agent: false, lookup }, (res) => {
            res.resume();
            // The cross-origin hop through the same proxy, then one through the same proxy by another name.
            if (res.statusCode === 302 && host === '127.0.0.1' && url.includes('/cross')) send(new URL(res.headers.location!, url).href, '127.0.0.1');
            else res.on('end', resolve);
          });
          req.on('error', reject);
          req.end();
        };
        send(`http://127.0.0.1:${A}/cross`, '127.0.0.1');
      });
    } finally {
      proxy.close();
    }
    expect(heard).toEqual(['Basic UFJPWFk=', 'Basic UFJPWFk=']);
  });

  it('holds a redirect only while its listeners run: a request sent later from them is the application\'s', async () => {
    await guard();
    await new Promise<void>((resolve) => {
      http.get({ host: '127.0.0.1', port: A, path: '/cross', headers: { authorization: 'Bearer T0KEN' } }, (res) => {
        res.resume();
        setTimeout(() => {
          http.get({ host: 'localhost', port: B, path: '/land', headers: { authorization: 'Bearer T0KEN' }, lookup }, (r) => r.resume().on('end', resolve));
        }, 5);
      });
    });
    expect(seen).toEqual([{ at: 'B/land', authorization: 'Bearer T0KEN', cookie: undefined }]);
  });

  it('takes one request in the listeners as the redirect followed: a second one there is the application\'s', async () => {
    await guard();
    await new Promise<void>((resolve) => {
      http.get({ host: '127.0.0.1', port: A, path: '/cross', headers: { authorization: 'Bearer T0KEN' } }, (res) => {
        res.resume();
        let left = 2;
        const done = (r: http.IncomingMessage) => r.resume().on('end', () => --left === 0 && resolve());
        http.get({ host: 'localhost', port: B, path: '/land', headers: { authorization: 'Bearer T0KEN' }, lookup }, done);
        http.get({ host: 'localhost', port: B, path: '/land', headers: { authorization: 'Bearer T0KEN' }, lookup }, done);
      });
    });
    expect(seen).toHaveLength(2);
    expect(seen.map((r) => r.authorization).sort()).toEqual(['Bearer T0KEN', undefined]);
  });

  it('does nothing once the guard is released', async () => {
    await guard();
    release();
    release = () => {};
    await follow(`http://127.0.0.1:${A}/cross`, credentials);
    expect(seen).toEqual([{ at: 'B/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' }]);
  });

  it('lets a credential follow to the same origin, an upgrade to https, or a host under its own', () => {
    const may = (name: string, from: string, to: string) => credentialMayFollow(name, from, to);
    expect(may('authorization', 'https://api.test/', 'https://api.test/x')).toBe(true);
    expect(may('authorization', 'http://api.test/', 'https://api.test/x')).toBe(true);
    expect(may('authorization', 'https://api.test/', 'https://eu.api.test/x')).toBe(true);
    expect(may('authorization', 'https://api.test/', 'http://api.test/x')).toBe(false);
    expect(may('authorization', 'https://api.test/', 'https://api.test:8443/x')).toBe(false);
    expect(may('authorization', 'https://api.test/', 'https://other.test/x')).toBe(false);
    expect(may('authorization', 'https://a.example.test/', 'https://b.example.test/')).toBe(false);
    expect(may('cookie', 'https://a.example.test/', 'https://b.example.test/')).toBe(false);
    expect(may('cookie', 'https://example.test/', 'https://www.example.test/')).toBe(true);
    expect(may('cookie', 'http://localhost:3000/', 'http://localhost:4000/')).toBe(true);
    expect(may('cookie', 'https://a.example.co.uk/', 'https://b.example.co.uk/')).toBe(false);
    expect(may('cookie', 'https://x.co.uk/', 'https://y.co.uk/')).toBe(false);
    expect(may('cookie', 'https://a.github.io/', 'https://b.github.io/')).toBe(false);
    expect(may('cookie', 'https://a.example.test/', 'http://b.example.test/')).toBe(false);
    expect(may('cookie', 'https://a.example.test/', 'http://a.example.test/')).toBe(false);
    expect(may('cookie', 'https://bucket.s3.amazonaws.com/', 'https://other.s3.amazonaws.com/')).toBe(false);
    expect(may('cookie', 'https://p1.supabase.co/', 'https://p2.supabase.co/')).toBe(false);
    expect(may('cookie', 'https://a.run.app/', 'https://b.run.app/')).toBe(false);
    expect(may('cookie', 'https://example.test/', 'https://badexample.test/')).toBe(false);
    expect(may('cookie', 'http://10.0.0.1/', 'http://10.0.0.2/')).toBe(false);
    expect(may('authorization', 'http://10.0.0.1/', 'http://110.0.0.1/')).toBe(false);
  });
});
