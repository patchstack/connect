import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { installEgressGuard } from '../../src/protect/egress.js';
import { listeningServerRegistry } from '../../src/protect/egress-node.js';

// `X-API-Key` is a credential header, taken off a redirect to another origin by default, as
// `Authorization`, `Cookie` and `Proxy-Authorization` are, with no `redirectSensitiveHeaders` configured.
// The same origin keeps it.

// The servers here stand in for other machines, so the guard must not take them for this process's own.
const listHandles = (process as any)._getActiveHandles;
const listening = listeningServerRegistry();
const recorded = listening.servers;
beforeAll(() => {
  (process as any)._getActiveHandles = () => [];
  listening.servers = new (class extends Set<unknown> { add() { return this; } })();
});

const servers: http.Server[] = [];
const seen: Array<{ at: string; key?: string; authorization?: string }> = [];
let A = 0;
let B = 0;
let release: () => void = () => {};

const listen = (handler: http.RequestListener) =>
  new Promise<number>((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    servers.push(server);
  });

beforeAll(async () => {
  B = await listen((req, res) => {
    seen.push({ at: `B${req.url}`, key: req.headers['x-api-key'] as string | undefined, authorization: req.headers.authorization });
    res.end('ok');
  });
  A = await listen((req, res) => {
    if (req.url === '/cross') return res.writeHead(302, { location: `http://localhost:${B}/land` }).end();
    if (req.url === '/same') return res.writeHead(302, { location: '/land' }).end();
    seen.push({ at: `A${req.url}`, key: req.headers['x-api-key'] as string | undefined, authorization: req.headers.authorization });
    res.end('ok');
  });
});
afterAll(() => {
  for (const server of servers) server.close();
  (process as any)._getActiveHandles = listHandles;
  listening.servers = recorded;
});
afterEach(() => {
  release();
  release = () => {};
  seen.length = 0;
});

const lookup = (_host: string, options: any, cb: any) => {
  if (typeof options === 'function') cb = options;
  if (options?.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
  else cb(null, '127.0.0.1', 4);
};

// A client that follows the redirect from inside its response listener and takes only `Authorization`
// off another host itself, keeping every other header.
function follow(url: string, headers: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const send = (current: string, sent: Record<string, string>, hop: number) => {
      const target = new URL(current);
      const req = http.request({ hostname: target.hostname, port: target.port, path: target.pathname, headers: sent, lookup, agent: false }, (res) => {
        res.resume();
        const location = res.headers.location;
        if (!location || hop > 3) {
          res.on('end', () => resolve());
          return;
        }
        const next = new URL(location, current).href;
        const { authorization: _dropped, ...rest } = sent;
        send(next, new URL(next).host !== target.host ? rest : sent, hop + 1);
      });
      req.on('error', reject);
      req.end();
    };
    send(url, headers, 0);
  });
}

describe('X-API-Key on a redirect, with no names configured', () => {
  it('node:http: taken off a redirect to another origin', async () => {
    release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
    await follow(`http://127.0.0.1:${A}/cross`, { 'x-api-key': 'K3Y' });
    expect(seen).toEqual([{ at: 'B/land', key: undefined, authorization: undefined }]);
  });

  it('node:http: taken off beside Authorization', async () => {
    release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
    await follow(`http://127.0.0.1:${A}/cross`, { authorization: 'Bearer T', 'x-api-key': 'K3Y' });
    expect(seen).toEqual([{ at: 'B/land', key: undefined, authorization: undefined }]);
  });

  it('node:http: kept on a redirect to the same origin', async () => {
    release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
    await follow(`http://127.0.0.1:${A}/same`, { authorization: 'Bearer T', 'x-api-key': 'K3Y' });
    expect(seen).toEqual([{ at: 'A/land', key: 'K3Y', authorization: 'Bearer T' }]);
  });

  it('fetch: taken off a redirect to another origin', async () => {
    release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
    await fetch(`http://127.0.0.1:${A}/cross`, { headers: { 'x-api-key': 'K3Y', authorization: 'Bearer T' } }).then((r) => r.text());
    expect(seen).toEqual([{ at: 'B/land', key: undefined, authorization: undefined }]);
  });

  it('fetch: kept on a redirect to the same origin', async () => {
    release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
    await fetch(`http://127.0.0.1:${A}/same`, { headers: { 'x-api-key': 'K3Y', authorization: 'Bearer T' } }).then((r) => r.text());
    expect(seen).toEqual([{ at: 'A/land', key: 'K3Y', authorization: 'Bearer T' }]);
  });
});
