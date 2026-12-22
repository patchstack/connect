import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { connect as netConnect, Socket, type AddressInfo } from 'node:net';
import { installEgressGuard } from '../../src/protect/egress.js';
import { createProtection } from '../../src/protect/runtime.js';

// The connections an outbound call opens are screened where they connect, through a resolver that hands
// the socket the addresses it checked: a name cannot resolve to a public address for the screen and to an
// internal one for the socket. With `sockets`, every connection is screened.

const internal = (host: string | null) => /^(?:127\.|10\.|169\.254\.|192\.168\.)/.test(String(host)) || host === '::1';

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const each of cleanup.reverse()) await each();
  cleanup = [];
});

async function server(): Promise<{ port: number; hits: () => number } | null> {
  let hits = 0;
  const s: Server = createServer((_req, res) => {
    hits++;
    res.end('ok');
  });
  const bound = await new Promise<boolean>((resolve) => {
    s.once('error', () => resolve(false));
    try {
      s.listen(0, '127.0.0.1', () => resolve(true));
    } catch {
      resolve(false);
    }
  });
  if (!bound) return null;
  cleanup.push(() => new Promise((r) => s.close(() => r(undefined))));
  return { port: (s.address() as AddressInfo).port, hits: () => hits };
}

describe('egress screening at connect', () => {
  it('pins a fetch to the addresses it screened: a second answer from DNS never reaches the socket', async (ctx) => {
    const target = await server();
    if (!target) return ctx.skip();
    // The name resolves to a public address first and to a loopback one after: rebinding.
    let answers = 0;
    const lookup = (_h: string, _o: unknown, cb: (err: null, list: Array<{ address: string; family: number }>) => void) =>
      cb(null, [{ address: answers++ === 0 ? '93.184.216.34' : '127.0.0.1', family: 4 }]);
    const blocked: string[] = [];
    cleanup.push(await installEgressGuard({ shouldBlock: (_u: string, host: string | null) => internal(host), onBlock: ({ host }: { host: string | null }) => blocked.push(String(host)), lookup }));
    await expect(fetch(`http://rebind.test:${target.port}/`)).rejects.toThrow();
    expect(blocked).toContain('127.0.0.1');
    expect(target.hits()).toBe(0);
  });

  it('never counts a refused address as checked for another call in flight, where the calls share a record', async (ctx) => {
    const target = await server();
    if (!target) return ctx.skip();
    // A call that stays in flight throughout, to a host the guard lets through.
    let release: () => void = () => {};
    let arrived: () => void = () => {};
    const reached = new Promise<void>((r) => { arrived = r; });
    const slow: Server = createServer((_req, res) => { release = () => res.end('ok'); arrived(); });
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise((r) => { release(); slow.close(() => r(undefined)); }));
    // rebind.test answers loopback, then a public address, then loopback again.
    const sequence = ['127.0.0.1', '93.184.216.34', '127.0.0.1'];
    let answer = 0;
    const lookup = (h: string, _o: unknown, cb: (err: null, list: Array<{ address: string; family: number }>) => void) =>
      cb(null, [{ address: h === 'rebind.test' ? sequence[Math.min(answer++, 2)]! : '127.0.0.1', family: 4 }]);
    cleanup.push(await installEgressGuard({ shouldBlock: (_u: string, host: string | null) => internal(host), lookup, allowHosts: ['allowed.test'] }));
    // The calls in flight share one record, as they do before Node 24.
    const registry = (globalThis as Record<symbol, { context?: unknown }>)[Symbol.for('patchstack.connect.egress-guard')]!;
    const context = registry.context;
    registry.context = null;
    cleanup.push(() => { registry.context = context; });
    const inFlight = fetch(`http://allowed.test:${(slow.address() as AddressInfo).port}/`).catch(() => null);
    await reached;
    await expect(fetch(`http://rebind.test:${target.port}/`)).rejects.toThrow(/Patchstack blocked/);
    await expect(fetch(`http://rebind.test:${target.port}/`)).rejects.toThrow();
    expect(target.hits()).toBe(0);
    release();
    await inFlight;
  });

  it('says where it could not hand a connection its screening resolver', async () => {
    const skips: Array<{ reason: string; detail: { host?: string } }> = [];
    cleanup.push(await installEgressGuard({ shouldBlock: () => false, onSkip: (s: never) => skips.push(s), sockets: true, lookup: (_h: string, _o: unknown, cb: (e: null, a: string, f: number) => void) => cb(null, '93.184.216.34', 4) }));
    // Options that cannot be copied (a field only a copy reads): the connection goes on as it came, and
    // the skip is said.
    const options = { host: 'unreadable.test', port: 9, get [Symbol('unreadable')](): string { throw new Error('unreadable option'); } };
    // On a socket of its own: `net.connect` copies its options before the guard runs.
    const socket = new Socket();
    socket.on('error', () => {});
    socket.connect(options as never);
    socket.destroy();
    expect(skips).toContainEqual(expect.objectContaining({ reason: 'screen-failed', detail: { host: 'unreadable.test' } }));
  });

  it('screens a raw connection only for a guard that asked for every connection', async (ctx) => {
    const target = await server();
    if (!target) return ctx.skip();
    const open = () =>
      new Promise<string>((resolve) => {
        const socket = netConnect({ host: '127.0.0.1', port: target.port }, () => {
          socket.destroy();
          resolve('connected');
        });
        socket.on('error', (err) => resolve(String(err.message)));
      });
    const release = await installEgressGuard({ shouldBlock: (_u: string, host: string | null) => internal(host) });
    expect(await open()).toBe('connected');
    release();
    cleanup.push(await installEgressGuard({ shouldBlock: (_u: string, host: string | null) => internal(host), sockets: true }));
    expect(await open()).toMatch(/Patchstack blocked/);
  });

  it('turn on with delivered egress rules, and stay off without them or when switched off', async (ctx) => {
    const target = await server();
    if (!target) return ctx.skip();
    const native = globalThis.fetch;
    const rule = { id: 'egress-internal', phase: 'egress', category: 'ssrf', action: 'block', rule_v2: [{ parameter: 'egress.host', match: { type: 'internal_host' } }] };

    const none = await createProtection({ rules: { firewall: [] }, mode: 'block', cache: false, reportDetections: false } as never);
    expect(globalThis.fetch).toBe(native);
    await none.stop();

    const off = await createProtection({ rules: { firewall: [rule] }, mode: 'block', egress: false, cache: false, reportDetections: false } as never);
    expect(globalThis.fetch).toBe(native);
    await off.stop();

    // Rules bundled with the app never turn it on, the opt-in included: only the live service's do.
    const bundled = await createProtection({ rules: { firewall: [rule], experimental_egress_enable: true }, mode: 'block', cache: false, reportDetections: false } as never);
    expect(globalThis.fetch).toBe(native);
    await bundled.stop();

    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const liveWith = async (body: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const cacheDir = mkdtempSync(join(tmpdir(), 'ps-egress-optin-'));
      const fetchImpl = async (url: string) => {
        if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
        return new Response(JSON.stringify({ whitelists: [], whitelist_keys: {}, ...body }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const protection: any = await createProtection({
        siteUuid: '11111111-2222-4333-8444-555555555555', pulseAuth: 'the-secret-987', pulseRulesUrl: 'https://x.test/monitor/pulse',
        ruleFetchImpl: fetchImpl, fetchImpl, reportDetections: false, cacheDir, mode: 'block', refreshMs: 0, ...extra,
      } as never);
      return { protection, done: async () => { await protection.stop(); rmSync(cacheDir, { recursive: true, force: true }); } };
    };

    // An upgrade whose delivered rules carry egress rules but not the opt-in leaves fetch alone.
    const noFlag = await liveWith({ firewall: [rule] });
    expect(globalThis.fetch).toBe(native);
    await noFlag.done();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const live = await liveWith({ firewall: [rule], experimental_egress_enable: true });
    expect(globalThis.fetch).not.toBe(native);
    expect(warn.mock.calls.filter(([m]) => /outbound calls are now screened/.test(String(m)))).toHaveLength(1);
    await expect(fetch(`http://127.0.0.1:${target.port}/`)).rejects.toThrow(/Patchstack blocked/);
    expect(target.hits()).toBe(0);
    await live.done();
    expect(globalThis.fetch).toBe(native);

    // egress: false wins over the opt-in.
    const refused = await liveWith({ firewall: [rule], experimental_egress_enable: true }, { egress: false });
    expect(globalThis.fetch).toBe(native);
    await refused.done();
    warn.mockRestore();
  });

  it('GHSA-cjq9: an image fetched from a name that resolves to a metadata address is refused', async () => {
    const lookup = (_h: string, _o: unknown, cb: (err: null, list: Array<{ address: string; family: number }>) => void) => cb(null, [{ address: '169.254.169.254', family: 4 }]);
    cleanup.push(await installEgressGuard({ shouldBlock: (_u: string, host: string | null) => internal(host), lookup }));
    // The optimiser fetches the `url` it was given, as Next.js's `fetchExternalImage` does.
    const fetchExternalImage = (href: string) => fetch(href);
    await expect(fetchExternalImage('http://images.site.test/a.png')).rejects.toThrow(/Patchstack blocked/);
  });

  it('GHSA-jr5f: an absolute URL that replaces the base URL of an HTTP client is screened where it connects', async () => {
    const lookup = (_h: string, _o: unknown, cb: (err: null, list: Array<{ address: string; family: number }>) => void) => cb(null, [{ address: '10.0.0.5', family: 4 }]);
    cleanup.push(await installEgressGuard({ shouldBlock: (_u: string, host: string | null) => internal(host), lookup }));
    const http: any = await import('node:http');
    // An axios-like client: a request path that is an absolute URL is sent there, not under its base URL.
    const request = (base: string, path: string) => new URL(path, base).href;
    const err = await new Promise<unknown>((resolve) => {
      const req = (http.default ?? http).request(request('https://api.site.test/', 'http://internal.site.test/admin'));
      req.on('error', resolve);
      req.end();
    });
    expect(String(err)).toMatch(/Patchstack blocked.*10\.0\.0\.5/);
  });

  it('asks about each address of a call once, and leaves the connections its callbacks open alone', async (ctx) => {
    const target = await server();
    if (!target) return ctx.skip();
    const asked: string[] = [];
    const lookup = (_h: string, _o: unknown, cb: (err: null, list: Array<{ address: string; family: number }>) => void) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
    cleanup.push(await installEgressGuard({
      shouldBlock: (_u: string, host: string | null) => {
        asked.push(String(host));
        return host === '127.0.0.1' ? false : internal(host);
      },
      lookup,
    }));
    expect(await (await fetch(`http://pinned.test:${target.port}/`)).text()).toBe('ok');
    expect(asked.filter((h) => h === '127.0.0.1')).toHaveLength(1);
    // A connection an HTTP response callback opens (a database client, say) is not one of the call's.
    const http: any = await import('node:http');
    const inCallback = await new Promise<string>((resolve) => {
      (http.default ?? http).get(`http://127.0.0.1:${target.port}/`, (res: any) => {
        res.resume();
        res.on('end', () => {
          const socket = netConnect({ host: 'localhost', port: target.port }, () => {
            socket.destroy();
            resolve('connected');
          });
          socket.on('error', (err) => resolve(String(err.message)));
        });
      });
    });
    expect(inCallback).toBe('connected');
  });

  it('install and release with the rules a refresh delivers', async () => {
    const native = globalThis.fetch;
    const rule = { id: 'egress-internal', phase: 'egress', category: 'ssrf', action: 'block', rule_v2: [{ parameter: 'egress.host', match: { type: 'internal_host' } }] };
    let firewall: unknown[] = [];
    const fetchImpl = async (url: string) => {
      if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      return new Response(JSON.stringify({ firewall, whitelists: [], whitelist_keys: {}, experimental_egress_enable: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-egress-live-'));
    try {
      const protection: any = await createProtection({
        siteUuid: '11111111-2222-4333-8444-555555555555', pulseAuth: 'the-secret-987', pulseRulesUrl: 'https://x.test/monitor/pulse',
        ruleFetchImpl: fetchImpl, fetchImpl, reportDetections: false, cacheDir, mode: 'block', refreshMs: 3_600_000,
      } as never);
      expect(globalThis.fetch).toBe(native);
      firewall = [rule];
      await protection.refresh();
      await new Promise((r) => setTimeout(r, 50));
      expect(globalThis.fetch).not.toBe(native);
      firewall = [];
      await protection.refresh();
      expect(globalThis.fetch).toBe(native);
      // Stopped while an install is still on its way: released as it lands, and stop() waits for it.
      firewall = [rule];
      const refreshing = protection.refresh();
      await refreshing;
      await protection.stop();
      expect(globalThis.fetch).toBe(native);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
