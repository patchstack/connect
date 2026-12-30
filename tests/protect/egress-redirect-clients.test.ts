import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import got14 from 'got-14';
import got15 from 'got-15';
import got16 from 'got-16';
import * as undici6 from 'undici-6';
import * as undici7 from 'undici-7';
import { installEgressGuard } from '../../src/protect/egress.js';

// Released clients that follow a redirect themselves, each sending X-API-Key and a configured header to
// a server that redirects to another origin. The guard takes both off there; the client itself does not.

const servers: http.Server[] = [];
const seen: Array<{ at: string; key?: string; secret?: string }> = [];
let A = 0;
let B = 0;
let release: () => void = () => {};

const listen = (name: string) =>
  new Promise<number>((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/redir') {
        // The Location's UTF-8 bytes as they are, the way a server sends a path that is not ASCII.
        res.writeHead(302, { location: Buffer.from(url.searchParams.get('to')!, 'utf8').toString('latin1') });
        return res.end('moved');
      }
      seen.push({ at: `${name}${url.pathname}`, key: req.headers['x-api-key'] as string | undefined, secret: req.headers['x-secret'] as string | undefined });
      res.end('ok');
    });
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    servers.push(server);
  });

// The same loopback server by another name: another origin.
const lookup = (_host: string, options: any, cb: any) => {
  if (typeof options === 'function') cb = options;
  if (options?.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
  else cb(null, '127.0.0.1', 4);
};
const start = (to: string) => `http://127.0.0.1:${A}/redir?to=${encodeURIComponent(to)}`;
const headers = { 'x-api-key': 'K', 'x-secret': 'S' };

beforeAll(async () => {
  A = await listen('A');
  B = await listen('B');
  release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false, redirectSensitiveHeaders: ['x-secret'] });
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

describe.each([
  ['got 14', got14],
  ['got 15', got15],
  ['got 16', got16],
])('%s, which makes the next request after an await from 15 on', (_name, got: any) => {
  it('takes the credentials off a redirect to another origin', async () => {
    await got(start(`http://localhost:${B}/land`), { headers, dnsLookup: lookup, retry: { limit: 0 } }).text();
    expect(seen).toEqual([{ at: 'B/land', key: undefined, secret: undefined }]);
  });

  it.each(['/land#', '/land#frag', '/land?x=1#', '/l\u00e4nd'])('takes them off where the Location is %s', async (path) => {
    await got(start(`http://localhost:${B}${path}`), { headers, dnsLookup: lookup, retry: { limit: 0 } }).text();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ key: undefined, secret: undefined });
  });

  it('keeps them on a redirect to the same origin', async () => {
    await got(start(`http://127.0.0.1:${A}/land`), { headers, retry: { limit: 0 } }).text();
    expect(seen).toEqual([{ at: 'A/land', key: 'K', secret: 'S' }]);
  });
});

describe.each([
  ['undici 6', undici6],
  ['undici 7', undici7],
])('%s request through the redirect interceptor', (_name, undici: any) => {
  const dispatcher = () => new undici.Agent().compose(undici.interceptors.redirect({ maxRedirections: 3 }));

  it('takes the credentials off a redirect to another origin', async () => {
    const { body } = await undici.request(start(`http://localhost:${B}/land`), { headers, dispatcher: dispatcher() });
    await body.text();
    expect(seen).toEqual([{ at: 'B/land', key: undefined, secret: undefined }]);
  });

  it('keeps them on a redirect to the same origin', async () => {
    const { body } = await undici.request(start(`http://127.0.0.1:${A}/land`), { headers, dispatcher: dispatcher() });
    await body.text();
    expect(seen).toEqual([{ at: 'A/land', key: 'K', secret: 'S' }]);
  });
});
