import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'node:url';
import type { AddressInfo } from 'node:net';
import { installEgressGuard } from '../../src/protect/egress.js';
import { credentialMayFollow, listeningServerRegistry } from '../../src/protect/egress-node.js';

// The servers in this file stand in for other machines (an internal service, a metadata endpoint), so the
// guard must not take them for this process's own server, which it never refuses (see selfCallTest).
const listHandles = (process as any)._getActiveHandles;
const listening = listeningServerRegistry();
const recorded = listening.servers;
beforeAll(() => {
  (process as any)._getActiveHandles = () => [];
  // Servers started here are not recorded as this process's own either.
  listening.servers = new (class extends Set<unknown> { add() { return this; } })();
});
afterAll(() => {
  (process as any)._getActiveHandles = listHandles;
  listening.servers = recorded;
});

// A client built on node:http follows a redirect by sending a new request to its Location. Where that is
// another site, the credentials the first request carried are taken off, as fetch takes them off; to the
// same origin they go on untouched.

const servers: http.Server[] = [];
const seen: Array<{ at: string; authorization?: string; cookie?: string }> = [];
let A = 0;
let B = 0;
let C = 0;
let HA = 0;
let HB = 0;
let release: () => void = () => {};

const listen = (handler: http.RequestListener) =>
  new Promise<number>((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    servers.push(server);
  });

/**
 * A throwaway self-signed certificate, made for the run and removed after it rather than committed.
 * `openssl` is needed to run this file: without it the HTTPS tests fail rather than skip.
 */
let tls: { key: Buffer; cert: Buffer };
const listenTls = (handler: http.RequestListener) =>
  new Promise<number>((resolve) => {
    const server = https.createServer(tls, handler).listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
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
      '/sub': `http://other.github.io:${A}/land`,
      '/pipe': `http://localhost:${B}/la|nd?q='|`,
      '/tls': `https://127.0.0.1:${HA}/down`,
    };
    if (to[req.url!]) {
      res.writeHead(302, { location: to[req.url!] });
      return res.end();
    }
    // Any 3xx with a Location: follow-redirects (and so axios) follows every one, 304 included.
    if (req.url!.startsWith('/status/')) {
      res.writeHead(Number(req.url!.slice(8)), { location: `http://localhost:${B}/land` });
      return res.end();
    }
    // A Location given as is, so the test can send what no URL builder would.
    if (req.url!.startsWith('/to?')) {
      res.writeHead(302, { location: decodeURIComponent(req.url!.slice(4)).replaceAll('{B}', String(B)) });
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
  const dir = mkdtempSync(join(tmpdir(), 'egress-redirect-tls-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    tls = { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  HA = await listenTls((req, res) => {
    const to: Record<string, string> = {
      '/same': `https://127.0.0.1:${HA}/land`,
      '/cross': `https://localhost:${HB}/land`,
      '/down': `http://127.0.0.1:${C}/land`,
    };
    if (to[req.url!]) {
      res.writeHead(302, { location: to[req.url!] });
      return res.end();
    }
    seen.push({ at: `HA${req.url}`, authorization: req.headers.authorization, cookie: req.headers.cookie });
    res.end('ok');
  });
  HB = await listenTls((req, res) => {
    seen.push({ at: `HB${req.url}`, authorization: req.headers.authorization, cookie: req.headers.cookie });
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

// Before Node 24 the guard keeps no async context: a redirect not yet followed waits two seconds for a
// request to its Location, wherever that request is made. A test of a request made outside the listeners
// waits that out there; on Node 24 and later the context tells them apart and there is nothing to wait for.
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
const pastFollowWindow = () => (NODE_MAJOR >= 24 ? Promise.resolve() : new Promise<void>((resolve) => setTimeout(resolve, 2100)));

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

  it('takes them off whatever 3xx the redirect answers with, the uncommon ones too', async () => {
    await guard();
    for (const status of [300, 301, 304, 305, 306, 399]) await follow(`http://127.0.0.1:${A}/status/${status}`, credentials);
    expect(seen).toEqual(Array.from({ length: 6 }, () => ({ at: 'B/land', authorization: undefined, cookie: undefined })));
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

  it('applies the configured credential origins and the redirect rules together: a header either removes stays off', async () => {
    // With no configuration, a cookie follows to the same host on another port.
    await guard();
    await follow(`http://127.0.0.1:${A}/port`, credentials);
    release();
    // Configured to the first origin alone, it does not; Authorization, not configured, still follows the
    // redirect rules and is taken off on another origin.
    release = await installEgressGuard({
      shouldBlock: () => false, dnsScreen: false, egressCredentialOrigins: { cookie: [`http://127.0.0.1:${A}`] },
    });
    await follow(`http://127.0.0.1:${A}/port`, credentials);
    await follow(`http://127.0.0.1:${A}/same`, credentials);
    expect(seen).toEqual([
      { at: 'C/land', authorization: undefined, cookie: 'sid=S3SSION' },
      { at: 'C/land', authorization: undefined, cookie: undefined },
      { at: 'A/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' },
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
    await pastFollowWindow();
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

  it('holds a redirect for what its listeners run later too, as got 15 and later follows', async () => {
    await guard();
    await new Promise<void>((resolve) => {
      http.get({ host: '127.0.0.1', port: A, path: '/cross', headers: { authorization: 'Bearer T0KEN' } }, (res) => {
        res.resume();
        setTimeout(() => {
          http.get({ host: 'localhost', port: B, path: '/land', headers: { authorization: 'Bearer T0KEN' }, lookup }, (r) => r.resume().on('end', resolve));
        }, 5);
      });
    });
    expect(seen).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
  });

  it('leaves a request made outside the listeners to the application', async () => {
    await guard();
    await new Promise<void>((resolve) => {
      http.get({ host: '127.0.0.1', port: A, path: '/cross', headers: { authorization: 'Bearer T0KEN' } }, (res) => {
        res.resume().on('end', resolve);
      });
    });
    await pastFollowWindow();
    await new Promise<void>((resolve) => {
      http.get({ host: 'localhost', port: B, path: '/land', headers: { authorization: 'Bearer T0KEN' }, lookup }, (r) => r.resume().on('end', resolve));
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

  // A client that builds the next request first and sets its headers on it before sending.
  const followBySetHeader = (from: string, set: (req: http.ClientRequest, to: URL) => void) =>
    new Promise<void>((resolve, reject) => {
      const first = http.get(from, { headers: credentials }, (res) => {
        res.resume();
        const to = new URL(res.headers.location!, from);
        const req = http.request({ hostname: to.hostname, port: to.port, path: to.pathname, lookup, agent: false }, (r) => r.resume().on('end', resolve));
        set(req, to);
        req.on('error', reject);
        req.end();
      });
      first.on('error', reject);
    });

  it('takes credentials set with setHeader off the redirect followed, to another origin', async () => {
    await guard();
    await followBySetHeader(`http://127.0.0.1:${A}/cross`, (req) => {
      req.setHeader('Cookie', 'sid=S3SSION');
      req.setHeader('Authorization', 'Bearer T0KEN');
    });
    await followBySetHeader(`http://127.0.0.1:${A}/cross`, (req) => {
      req.setHeaders(new Headers({ cookie: 'sid=S3SSION', authorization: 'Bearer T0KEN' }));
      req.appendHeader('cookie', 'more=1');
    });
    // Set by an agent while the request is built, not given in its options.
    class CookieAgent extends http.Agent {
      addRequest(req: http.ClientRequest, options: any) {
        req.setHeader('cookie', 'sid=S3SSION');
        return (http.Agent.prototype as any).addRequest.call(this, req, options);
      }
    }
    await new Promise<void>((resolve) => {
      http.get(`http://127.0.0.1:${A}/cross`, { headers: credentials }, (res) => {
        res.resume();
        const agent = new CookieAgent();
        http.request({ host: 'localhost', port: B, path: '/land', lookup, agent }, (r) => r.resume().on('end', () => { agent.destroy(); resolve(); })).end();
      });
    });
    expect(seen).toEqual([
      { at: 'B/land', authorization: undefined, cookie: undefined },
      // A cookie the first request did not send is the new host's own, appended there by a cookie jar.
      { at: 'B/land', authorization: undefined, cookie: 'more=1' },
      { at: 'B/land', authorization: undefined, cookie: undefined },
    ]);
  });

  it('takes a credential off by name: a changed value goes no further to another origin', async () => {
    await guard();
    await new Promise<void>((resolve) => {
      http.get(`http://127.0.0.1:${A}/cross`, { headers: credentials }, (res) => {
        res.resume();
        http.get({ host: 'localhost', port: B, path: '/land', headers: { authorization: 'Bearer CHANGED', cookie: 'sid=CHANGED' }, lookup }, (r) => r.resume().on('end', resolve));
      });
    });
    await followBySetHeader(`http://127.0.0.1:${A}/cross`, (req) => req.setHeader('authorization', 'Bearer CHANGED'));
    // Headers given as a list.
    await new Promise<void>((resolve) => {
      http.get(`http://127.0.0.1:${A}/cross`, { headers: credentials }, (res) => {
        res.resume();
        http.get({ host: 'localhost', port: B, path: '/land', headers: ['Host', `localhost:${B}`, 'Cookie', 'sid=CHANGED'], lookup }, (r) => r.resume().on('end', resolve));
      });
    });
    expect(seen).toEqual([
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
    ]);
  });

  it('keeps credentials set with setHeader, changed or not, on a redirect to the same origin', async () => {
    await guard();
    await followBySetHeader(`http://127.0.0.1:${A}/same`, (req) => {
      req.setHeader('cookie', 'sid=S3SSION');
      req.setHeader('authorization', 'Bearer T0KEN');
    });
    await followBySetHeader(`http://127.0.0.1:${A}/same`, (req) => {
      req.setHeader('cookie', 'sid=CHANGED');
      req.setHeader('authorization', 'Bearer CHANGED');
    });
    expect(seen).toEqual([
      { at: 'A/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' },
      { at: 'A/land', authorization: 'Bearer CHANGED', cookie: 'sid=CHANGED' },
    ]);
  });

  it('takes both credentials off a hop to a host under the first one\'s', async () => {
    await guard();
    await follow(`http://github.io:${A}/sub`, credentials);
    expect(seen).toEqual([{ at: 'A/land', authorization: undefined, cookie: undefined }]);
  });

  // A client with a cookie jar: each hop sends the Cookie header given for it, the others as they came.
  const followWithCookies = (url: string, cookies: Array<string | string[] | undefined>, headers: Record<string, any> = {}) =>
    new Promise<void>((resolve, reject) => {
      const send = (current: string, hop: number) => {
        const target = new URL(current);
        const cookie = cookies[Math.min(hop, cookies.length - 1)];
        const req = http.request({ hostname: target.hostname, port: target.port, path: target.pathname, headers: { ...headers, ...(cookie === undefined ? {} : { cookie }) }, lookup, agent: false }, (res) => {
          res.resume();
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hop < 5) send(new URL(res.headers.location, current).href, hop + 1);
          else res.on('end', () => resolve());
        });
        req.on('error', reject);
        req.end();
      };
      send(url, 0);
    });

  it('takes off a cookie the first request sent, by name, and keeps one a cookie jar adds for another host', async () => {
    await guard();
    await followWithCookies(`http://127.0.0.1:${A}/cross`, ['a=1; b=2', 'a=9; jar=x']);
    // Only cookies the first request sent: no Cookie header is left.
    await followWithCookies(`http://127.0.0.1:${A}/cross`, ['a=1; b=2', 'b=3;a=9']);
    // Names compare exactly, pairs are trimmed, and a pair without `=` is a name.
    await followWithCookies(`http://127.0.0.1:${A}/cross`, ['a; B=2', ' a=9 ;  b=1;B=7; A=8 ']);
    // As a list of values, and with the headers given as a list.
    await followWithCookies(`http://127.0.0.1:${A}/cross`, ['a=1', ['a=9', 'jar=x', 'a=2; other=y']]);
    await new Promise<void>((resolve) => {
      http.get(`http://127.0.0.1:${A}/cross`, { headers: { cookie: 'a=1; b=2' } }, (res) => {
        res.resume();
        http.get({ host: 'localhost', port: B, path: '/land', headers: ['Host', `localhost:${B}`, 'Cookie', 'a=9; jar=x', 'Authorization', 'Bearer T0KEN'], lookup }, (r) => r.resume().on('end', resolve));
      });
    });
    expect(seen).toEqual([
      { at: 'B/land', authorization: undefined, cookie: 'jar=x' },
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: 'b=1; A=8' },
      { at: 'B/land', authorization: undefined, cookie: 'jar=x; other=y' },
      { at: 'B/land', authorization: 'Bearer T0KEN', cookie: 'jar=x' },
    ]);
  });

  it('keeps every cookie on a hop to the same host, on any port', async () => {
    await guard();
    await followWithCookies(`http://127.0.0.1:${A}/same`, ['a=1; b=2', 'a=9; jar=x']);
    await followWithCookies(`http://127.0.0.1:${A}/port`, ['a=1; b=2', 'a=9; b=2; jar=x']);
    expect(seen).toEqual([
      { at: 'A/land', authorization: undefined, cookie: 'a=9; jar=x' },
      { at: 'C/land', authorization: undefined, cookie: 'a=9; b=2; jar=x' },
    ]);
  });

  it('takes off, along a chain, every cookie an earlier request sent to a host the next one is not on', async () => {
    await guard();
    // A sends `a`; B, another host, gets a jar's `b` and not `a`; C, on A's host, gets neither: `a` was
    // taken off on the way and stays off, and `b` was B's.
    await followWithCookies(`http://127.0.0.1:${A}/chain`, ['a=1', 'a=1; b=2', 'a=1; b=2; c=3']);
    expect(seen).toEqual([{ at: 'C/land', authorization: undefined, cookie: 'c=3' }]);
  });

  it('takes the first request\'s cookies out of a Cookie set with setHeader, setHeaders, appendHeader or by an agent', async () => {
    await guard();
    const from = (cookie: string, set: (req: http.ClientRequest) => void) =>
      new Promise<void>((resolve, reject) => {
        const first = http.get(`http://127.0.0.1:${A}/cross`, { headers: { cookie } }, (res) => {
          res.resume();
          const req = http.request({ hostname: 'localhost', port: B, path: '/land', lookup, agent: false }, (r) => r.resume().on('end', resolve));
          set(req);
          req.on('error', reject);
          req.end();
        });
        first.on('error', reject);
      });
    await from('a=1; b=2', (req) => req.setHeader('Cookie', 'a=9; jar=x'));
    await from('a=1; b=2', (req) => req.setHeader('Cookie', 'a=9; b=2'));
    // Set again with only the first request's cookies: none is left.
    await from('a=1', (req) => {
      req.setHeader('Cookie', 'jar=x');
      req.setHeader('Cookie', 'a=1');
    });
    await from('a=1', (req) => req.setHeaders(new Headers({ cookie: 'a=1; jar=x' })));
    await from('a=1', (req) => {
      req.setHeader('cookie', 'a=1');
      req.appendHeader('cookie', 'jar=x');
    });
    class CookieAgent extends http.Agent {
      addRequest(req: http.ClientRequest, options: any) {
        req.setHeader('cookie', 'a=1; jar=x');
        return (http.Agent.prototype as any).addRequest.call(this, req, options);
      }
    }
    await new Promise<void>((resolve) => {
      http.get(`http://127.0.0.1:${A}/cross`, { headers: { cookie: 'a=1' } }, (res) => {
        res.resume();
        const agent = new CookieAgent();
        http.request({ host: 'localhost', port: B, path: '/land', lookup, agent }, (r) => r.resume().on('end', () => { agent.destroy(); resolve(); })).end();
      });
    });
    expect(seen.map((r) => r.cookie)).toEqual(['jar=x', undefined, undefined, 'jar=x', 'jar=x', 'jar=x']);
  });

  it('removes the whole Cookie where the configured credential origins say so, a jar\'s cookies included', async () => {
    release = await installEgressGuard({
      shouldBlock: () => false, dnsScreen: false, egressCredentialOrigins: { cookie: [`http://127.0.0.1:${A}`] },
    });
    await followWithCookies(`http://127.0.0.1:${A}/cross`, ['a=1', 'a=9; jar=x']);
    expect(seen).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
  });

  // The first request sends `first(url)` as its headers, the one sent from its listener `next(to)`.
  type HeaderList = Record<string, string> | string[] | string[][];
  const hopWith = (from: string, first: (at: URL) => HeaderList, next: (to: URL) => HeaderList) =>
    new Promise<void>((resolve, reject) => {
      const at = new URL(from);
      const req = http.get({ hostname: at.hostname, port: at.port, path: at.pathname, headers: first(at) as any, lookup }, (res) => {
        res.resume();
        const to = new URL(res.headers.location!, from);
        http.get({ hostname: to.hostname, port: to.port, path: to.pathname, headers: next(to) as any, lookup }, (r) => r.resume().on('end', resolve)).on('error', reject);
      });
      req.on('error', reject);
    });
  const flat = (at: URL) => ['Host', at.host, 'Authorization', 'Bearer T0KEN', 'Cookie', 'sid=S3SSION'];
  const nested = (at: URL) => [['Host', at.host], ['Authorization', 'Bearer T0KEN'], ['Cookie', 'sid=S3SSION']];
  const object = () => ({ authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' });

  it('records the credentials of a first request whose headers are a flat or a nested list', async () => {
    await guard();
    await hopWith(`http://127.0.0.1:${A}/cross`, flat, object);
    await hopWith(`http://127.0.0.1:${A}/cross`, nested, object);
    await hopWith(`http://127.0.0.1:${A}/same`, flat, object);
    await hopWith(`http://127.0.0.1:${A}/same`, nested, object);
    expect(seen).toEqual([
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'A/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' },
      { at: 'A/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' },
    ]);
  });

  it('takes the credentials out of a followed request whose headers are a nested list', async () => {
    await guard();
    await hopWith(`http://127.0.0.1:${A}/cross`, object, nested);
    await hopWith(`http://127.0.0.1:${A}/cross`, nested, nested);
    await hopWith(`http://127.0.0.1:${A}/cross`, flat, flat);
    await hopWith(`http://127.0.0.1:${A}/same`, object, nested);
    expect(seen).toEqual([
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'A/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' },
    ]);
  });

  // Each hop over the module its URL's scheme names, given a hostname, port and path and no protocol;
  // with a list of headers, the hop's own (a cookie jar's Cookie, say), the last one for the hops after.
  const followTls = (url: string, headers: Record<string, string> | Array<Record<string, string>>) =>
    new Promise<void>((resolve, reject) => {
      const send = (current: string, hop: number) => {
        const target = new URL(current);
        const client = target.protocol === 'https:' ? https : http;
        const sent = Array.isArray(headers) ? headers[Math.min(hop, headers.length - 1)] : headers;
        const req = client.request({ hostname: target.hostname, port: target.port, path: target.pathname, headers: sent, lookup, agent: false, rejectUnauthorized: false }, (res) => {
          res.resume();
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hop < 5) send(new URL(res.headers.location, current).href, hop + 1);
          else res.on('end', () => resolve());
        });
        req.on('error', reject);
        req.end();
      };
      send(url, 0);
    });

  it('reads a node:https request given no protocol as https', async () => {
    await guard();
    const both = { authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' };
    await followTls(`https://127.0.0.1:${HA}/cross`, both);
    await followTls(`https://127.0.0.1:${HA}/same`, both);
    expect(seen).toEqual([
      { at: 'HB/land', authorization: undefined, cookie: undefined },
      { at: 'HA/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' },
    ]);
  });

  it('keeps the first request to send a cookie name as its owner: a jar\'s pair of that name later changes neither owner nor its being taken off', async () => {
    await guard();
    // `a` is first sent over http to 127.0.0.1, which owns it. Over https on that host the jar sends its
    // own `a`; the hop back to http on that host is judged from the owner, http, so `a` goes on.
    await followTls(`http://127.0.0.1:${A}/tls`, [{ cookie: 'a=1' }, { cookie: 'a=2' }, { cookie: 'a=3; c=1' }]);
    // Taken off on the way through another host, `a` stays off at the owner's host, whatever pair of that
    // name the jar holds on the way; `b`, first sent to that other host, is owned there.
    await followTls(`http://127.0.0.1:${A}/chain`, [{ cookie: 'a=1' }, { cookie: 'a=2; b=2' }, { cookie: 'a=3; b=3; c=3' }]);
    expect(seen).toEqual([
      { at: 'C/land', authorization: undefined, cookie: 'a=3; c=1' },
      { at: 'C/land', authorization: undefined, cookie: 'c=3' },
    ]);
  });

  it('takes the credentials off a request in the listeners whose origin cannot be worked out, and still finds the redirect followed', async () => {
    await guard();
    await new Promise<void>((resolve, reject) => {
      http.get(`http://127.0.0.1:${A}/cross`, { headers: credentials }, (res) => {
        res.resume();
        let left = 2;
        const done = (r: http.IncomingMessage) => r.resume().on('end', () => --left === 0 && resolve());
        // No URL holds this host, and the lookup still answers for it.
        http.get({ hostname: 'not a host', port: B, path: '/odd', headers: { authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' }, lookup }, done).on('error', reject);
        http.get({ hostname: 'localhost', port: B, path: '/land', headers: { authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' }, lookup }, done).on('error', reject);
      });
    });
    expect(seen.sort((x, y) => x.at.localeCompare(y.at))).toEqual([
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/odd', authorization: undefined, cookie: undefined },
    ]);
  });

  // Sends the first request with credentials, and from its response listener the follow-up to `next`, as
  // a client whose own parser read the Location that way would.
  const followTo = (location: string, next: string) =>
    new Promise<void>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: A, path: `/to?${encodeURIComponent(location)}`, headers: { authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' } }, (res) => {
        res.resume();
        const url = new URL(next.replaceAll('{B}', String(B)));
        http.get({ host: url.hostname, port: url.port, path: url.pathname, headers: { authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' }, lookup }, (r) => r.resume().on('end', resolve)).on('error', reject);
      }).on('error', reject);
    });

  it('reads a Location as the legacy resolver does too: a scheme with no slashes, in any case, still names a host', async () => {
    await guard();
    for (const location of ['HTTP:localhost:{B}/land', 'Http:localhost:{B}/land', 'http:localhost:{B}/land', 'HTTP:user@localhost:{B}/land', ' \\\\localhost:{B}/land', '/\\localhost:{B}/land']) {
      seen.length = 0;
      await followTo(location, 'http://localhost:{B}/land');
      expect(seen, location).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
    }
  });

  it('reads a Location with tabs in it as either parser does', async () => {
    await guard();
    for (const location of ['//local\thost:{B}/land', '\thttp://localhost:{B}/land', 'ht\ttp://localhost:{B}/land']) {
      seen.length = 0;
      await followTo(location, 'http://localhost:{B}/land');
      expect(seen, JSON.stringify(location)).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
    }
  });

  it('takes the credentials off a request to another origin after a Location the URL parser refuses, and keeps them to their own', async () => {
    await guard();
    for (const location of ['http://localhost:{B}:99999/land', '//localhost:99999999/land', 'http://a b/land']) {
      seen.length = 0;
      await followTo(location, 'http://localhost:{B}/land');
      expect(seen, location).toEqual([{ at: 'B/land', authorization: undefined, cookie: undefined }]);
    }
    seen.length = 0;
    await followTo('http://a b/land', `http://127.0.0.1:${A}/land`);
    expect(seen).toEqual([{ at: 'A/land', authorization: 'Bearer T0KEN', cookie: 'sid=S3SSION' }]);
  });

  it('works out where a request went only when a redirect answers it', async () => {
    await guard();
    // Counts the URLs made while the request is made and while its response is handed on.
    const Real = globalThis.URL;
    let made = 0;
    class Counting extends Real {
      constructor(...args: ConstructorParameters<typeof URL>) {
        super(...args);
        made++;
      }
    }
    const counted = <T>(run: () => T): T => {
      globalThis.URL = Counting as typeof URL;
      try {
        return run();
      } finally {
        globalThis.URL = Real;
      }
    };
    const get = (path: string) =>
      new Promise<void>((resolve, reject) => {
        const req = counted(() => http.get({ host: '127.0.0.1', port: A, path, headers: credentials }, (res) => res.resume().on('end', resolve)));
        const emit = req.emit;
        req.emit = function (this: http.ClientRequest, ...args: any[]) {
          return counted(() => emit.apply(this, args as any));
        } as typeof req.emit;
        req.on('error', reject);
      });
    await pastFollowWindow();
    await get('/land');
    expect(made).toBe(0);
    // The count sees the work a redirect needs.
    await get('/cross');
    expect(made).toBeGreaterThan(0);
  });

  it('judges a redirect by where its request was made to go, whatever the caller changes later', async () => {
    await guard();
    const url = new URL(`http://127.0.0.1:${A}/cross`);
    const options = { host: '127.0.0.1', port: A, path: '/cross', headers: { authorization: 'Bearer T0KEN' } as Record<string, string> | string[], lookup };
    const listed = ['Host', `127.0.0.1:${A}`, 'Authorization', 'Bearer T0KEN'];
    const next = (resolve: () => void) => (res: http.IncomingMessage) => {
      res.resume();
      http.get({ host: 'localhost', port: B, path: '/land', headers: { authorization: 'Bearer T0KEN' }, lookup }, (r) => r.resume().on('end', resolve));
    };
    // The options, a URL, and a list of headers, each changed once the request is made.
    await new Promise<void>((resolve) => {
      http.get(options, next(resolve));
      Object.assign(options, { host: 'localhost', port: B });
    });
    await new Promise<void>((resolve) => {
      http.get(url, { headers: { authorization: 'Bearer T0KEN' }, lookup }, next(resolve));
      url.host = `localhost:${B}`;
    });
    await new Promise<void>((resolve) => {
      http.get({ host: '127.0.0.1', port: A, path: '/cross', headers: listed, lookup }, next(resolve));
      listed.length = 2;
    });
    expect(seen).toEqual([
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
      { at: 'B/land', authorization: undefined, cookie: undefined },
    ]);
  });

  it('lets Authorization follow to the same origin only, and a cookie to the same host on any port', () => {
    const may = (name: string, from: string, to: string) => credentialMayFollow(name, from, to);
    // The same origin: both follow.
    expect(may('authorization', 'https://api.test/', 'https://api.test/x')).toBe(true);
    expect(may('cookie', 'https://api.test/', 'https://api.test/x')).toBe(true);
    // A host under the first one's: both taken off.
    expect(may('authorization', 'https://github.io/', 'https://other.github.io/')).toBe(false);
    expect(may('cookie', 'https://github.io/', 'https://other.github.io/')).toBe(false);
    expect(may('x-api-key', 'https://api.test/', 'https://eu.api.test/x')).toBe(false);
    expect(may('proxy-authorization', 'http://proxy.test:3128', 'http://eu.proxy.test:3128')).toBe(false);
    // http to https on the same host: Authorization taken off, the cookie kept.
    expect(may('authorization', 'http://api.test/', 'https://api.test/x')).toBe(false);
    expect(may('x-api-key', 'http://api.test/', 'https://api.test/x')).toBe(false);
    expect(may('cookie', 'http://api.test/', 'https://api.test/x')).toBe(true);
    // Another port: Authorization taken off, the cookie kept.
    expect(may('authorization', 'https://api.test/', 'https://api.test:8443/x')).toBe(false);
    expect(may('cookie', 'https://api.test/', 'https://api.test:8443/x')).toBe(true);
    expect(may('cookie', 'http://localhost:3000/', 'http://localhost:4000/')).toBe(true);
    // https to http: everything taken off, on the same host too.
    expect(may('authorization', 'https://api.test/', 'http://api.test/x')).toBe(false);
    expect(may('cookie', 'https://api.test/', 'http://api.test/x')).toBe(false);
    expect(may('proxy-authorization', 'https://proxy.test', 'http://proxy.test')).toBe(false);
    expect(may('cookie', 'https://a.example.test/', 'http://b.example.test/')).toBe(false);
    // Another host.
    expect(may('authorization', 'https://api.test/', 'https://other.test/x')).toBe(false);
    expect(may('authorization', 'https://a.example.test/', 'https://b.example.test/')).toBe(false);
    expect(may('cookie', 'https://a.example.test/', 'https://b.example.test/')).toBe(false);
    expect(may('cookie', 'https://example.test/', 'https://www.example.test/')).toBe(false);
    expect(may('cookie', 'https://a.example.co.uk/', 'https://b.example.co.uk/')).toBe(false);
    expect(may('cookie', 'https://bucket.s3.amazonaws.com/', 'https://other.s3.amazonaws.com/')).toBe(false);
    expect(may('cookie', 'https://example.test/', 'https://badexample.test/')).toBe(false);
    expect(may('cookie', 'http://10.0.0.1/', 'http://10.0.0.2/')).toBe(false);
    expect(may('authorization', 'http://10.0.0.1/', 'http://110.0.0.1/')).toBe(false);
  });
});
