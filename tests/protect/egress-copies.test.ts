import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import diagnostics from 'node:diagnostics_channel';
import type { AddressInfo } from 'node:net';

// Two bundles of the package in one process (an instrumentation bundle and a route bundle), each with
// module state of its own, each installing its egress guard. One fetch guard, one http patch and one
// undici subscription serve both; each call is screened once with both copies' screens; either copy
// stopping leaves the other's screening, and the last one out restores everything. The guard's own calls
// to its service go beneath the guard whichever copy installed it. Node's own fetch stands in for a
// bundled undici: both announce requests on the same process-wide channel names.

type Egress = typeof import('../../src/protect/egress.js');
type Unscreened = typeof import('../../src/protect/unscreened-fetch.js');
async function copy(): Promise<{ egress: Egress; unscreened: Unscreened }> {
  vi.resetModules();
  const egress = await import('../../src/protect/egress.js');
  const unscreened = await import('../../src/protect/unscreened-fetch.js');
  return { egress, unscreened };
}

const nativeFetch = globalThis.fetch;
const servers: http.Server[] = [];
const seen: Array<{ at: string; key?: string }> = [];
let A = 0;
let B = 0;
const listen = (name: string) =>
  new Promise<number>((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/redir') {
        res.writeHead(302, { location: url.searchParams.get('to')! });
        return res.end('moved');
      }
      seen.push({ at: `${name}${url.pathname}`, key: req.headers['x-api-key'] as string | undefined });
      res.end('ok');
    });
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    servers.push(server);
  });
const urlA = () => `http://127.0.0.1:${A}`;
const urlB = () => `http://localhost:${B}`;
const redirect = (from: string, to: string) => `${from}/redir?to=${encodeURIComponent(to)}`;

beforeAll(async () => {
  A = await listen('A');
  B = await listen('B');
});
afterAll(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections?.();
  }
});
// The fetch beneath every guard: invented .test hosts answer here, the loopback servers through Node's fetch.
const beneath = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  if (new URL(url).hostname.endsWith('.test')) {
    seen.push({ at: url });
    return new Response('ok');
  }
  return nativeFetch(input, init);
}) as typeof fetch;
const releases: Array<() => void> = [];
beforeEach(() => {
  globalThis.fetch = beneath;
});
afterEach(() => {
  for (const release of releases.splice(0)) release();
  globalThis.fetch = nativeFetch;
  seen.length = 0;
});

describe('two copies of the egress guard in one process', () => {
  it("screen each fetch once, with both copies' screens", async () => {
    const one = await copy();
    const two = await copy();
    expect(one.egress).not.toBe(two.egress);
    const calls: string[] = [];
    releases.push(await one.egress.installEgressGuard({ shouldBlock: (_u, h) => (calls.push(`1:${h}`), h === 'one.test'), dnsScreen: false }));
    releases.push(await two.egress.installEgressGuard({ shouldBlock: (_u, h) => (calls.push(`2:${h}`), h === 'two.test'), dnsScreen: false }));
    await expect(fetch('http://one.test/')).rejects.toThrow(/Patchstack blocked/);
    await expect(fetch('http://two.test/')).rejects.toThrow(/Patchstack blocked/);
    calls.length = 0;
    await fetch('http://neutral.test/').then((r) => r.text());
    expect(calls.sort()).toEqual(['1:neutral.test', '2:neutral.test']);
  });

  it('subscribe undici channels once', async () => {
    const one = await copy();
    const two = await copy();
    const ch = diagnostics.channel('undici:request:create') as any;
    const before = ch._subscribers?.length ?? 0;
    releases.push(await one.egress.installEgressGuard({ shouldBlock: () => false, dnsScreen: false }));
    releases.push(await two.egress.installEgressGuard({ shouldBlock: () => false, dnsScreen: false }));
    expect((ch._subscribers?.length ?? 0) - before).toBe(1);
  });

  it('strip a cross-origin follow once, through the guard and the fetch saved before it', async () => {
    const one = await copy();
    const two = await copy();
    releases.push(await one.egress.installEgressGuard({ shouldBlock: () => false, dnsScreen: false, redirectSensitiveHeaders: ['x-api-key'] }));
    releases.push(await two.egress.installEgressGuard({ shouldBlock: () => false, dnsScreen: false, redirectSensitiveHeaders: ['x-api-key'] }));
    // The guard keeps a same-origin follow's credential; fetch's redirect step inside undici takes it off.
    for (const [f, same] of [[globalThis.fetch, 'K'], [nativeFetch, undefined]] as const) {
      seen.length = 0;
      await f(redirect(urlA(), `${urlA()}/same`), { headers: { 'x-api-key': 'K' } }).then((r) => r.text());
      await f(redirect(urlA(), `${urlB()}/other`), { headers: { 'x-api-key': 'K' } }).then((r) => r.text());
      expect(seen).toEqual([{ at: 'A/same', key: same }, { at: 'B/other', key: undefined }]);
    }
  });

  it("keep the second copy's screening after the first copy stops", async () => {
    const one = await copy();
    const two = await copy();
    const r1 = await one.egress.installEgressGuard({ shouldBlock: (_u, h) => h === 'one.test', dnsScreen: false, redirectSensitiveHeaders: ['x-api-key'] });
    releases.push(await two.egress.installEgressGuard({ shouldBlock: (_u, h) => h === 'two.test', dnsScreen: false, redirectSensitiveHeaders: ['x-api-key'] }));
    r1();
    r1();
    await expect(fetch('http://two.test/')).rejects.toThrow(/Patchstack blocked/);
    expect(await fetch('http://one.test/').then((r) => r.text())).toBe('ok');
    seen.length = 0;
    await nativeFetch(redirect(urlA(), `${urlB()}/other`), { headers: { 'x-api-key': 'K' } }).then((r) => r.text());
    expect(seen).toEqual([{ at: 'B/other', key: undefined }]);
  });

  it('release every surface once both stop, in either order', async () => {
    const ch = diagnostics.channel('undici:request:create') as any;
    const before = ch._subscribers?.length ?? 0;
    for (const order of [[0, 1], [1, 0]]) {
      const one = await copy();
      const two = await copy();
      const rs = [
        await one.egress.installEgressGuard({ shouldBlock: () => false, dnsScreen: false }),
        await two.egress.installEgressGuard({ shouldBlock: () => false, dnsScreen: false }),
      ];
      for (const i of order) rs[i]!();
      expect(globalThis.fetch).toBe(beneath);
      expect(http.request).not.toHaveProperty('__patchstackGuarded');
      expect(ch._subscribers?.length ?? 0).toBe(before);
    }
  });

  it("send the second copy's service calls beneath the first copy's guard", async () => {
    const one = await copy();
    releases.push(await one.egress.installEgressGuard({ shouldBlock: (_u, h) => h === 'service.test', dnsScreen: false }));
    // The second bundle loads after the first one's guard is over the global fetch, so it finds no fetch
    // of its own beneath it at load.
    const two = await copy();
    releases.push(await two.egress.installEgressGuard({ shouldBlock: () => false, dnsScreen: false }));
    await expect(fetch('http://service.test/app')).rejects.toThrow(/Patchstack blocked/);
    const res = await two.unscreened.serviceFetch('http://service.test/rules');
    expect(await res.text()).toBe('ok');
    expect(seen).toEqual([{ at: 'http://service.test/rules' }]);
  });
});
