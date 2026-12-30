import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { installEgressGuard } from '../../src/protect/egress.js';
import { listeningServerRegistry, selfCallTest } from '../../src/protect/egress-node.js';

// A call to this process's own server is the application calling itself (Next.js proxies a rewrite to
// its own port on localhost), and is never refused, while loopback on any other port still is. Credentials
// still come off a redirect that leaves for another origin.

const servers: http.Server[] = [];
const seen: Array<{ at: string; authorization?: string }> = [];
let A = 0;
let B = 0;
let FREE = 0;
let release: () => void = () => {};

const listen = (handler: http.RequestListener) =>
  new Promise<number>((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    servers.push(server);
  });

const loopback = (host: string | null) => host !== null && /^(127\.|localhost$|::1$|\[::1\]$)/.test(host);

beforeAll(async () => {
  A = await listen((req, res) => {
    if (req.url === '/away') return res.writeHead(302, { location: `http://localhost:${B}/land` }).end();
    seen.push({ at: `A${req.url}`, authorization: req.headers.authorization });
    res.end('A');
  });
  B = await listen((req, res) => {
    seen.push({ at: `B${req.url}`, authorization: req.headers.authorization });
    res.end('B');
  });
  // A port nothing in this process listens on.
  const spare = http.createServer();
  FREE = await new Promise<number>((resolve) => spare.listen(0, '127.0.0.1', () => resolve((spare.address() as AddressInfo).port)));
  await new Promise((resolve) => spare.close(resolve));
});

afterAll(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

afterEach(() => {
  release();
  release = () => {};
  seen.length = 0;
});

const guard = async () => {
  release = await installEgressGuard({ shouldBlock: (_url: string, host: string | null) => loopback(host), dnsScreen: false });
};

const get = (url: string, headers: Record<string, string> = {}) =>
  new Promise<string>((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });

describe('calls to the application itself', () => {
  it('lets a call to this process\'s own server through, by loopback address or name', async () => {
    await guard();
    expect(await get(`http://127.0.0.1:${A}/self`)).toBe('A');
    expect(await get(`http://localhost:${A}/self`)).toBe('A');
    expect(await (await fetch(`http://127.0.0.1:${A}/self`)).text()).toBe('A');
    expect(await (await fetch(`http://localhost:${A}/self`)).text()).toBe('A');
  });

  it('still refuses loopback on a port this process does not listen on', async () => {
    await guard();
    await expect(get(`http://127.0.0.1:${FREE}/`)).rejects.toThrow(/Patchstack blocked an outbound request/);
    await expect(fetch(`http://localhost:${FREE}/`)).rejects.toThrow(/Patchstack blocked an outbound request/);
  });

  it('still takes credentials off a redirect from the application to another origin', async () => {
    await guard();
    const response = await fetch(`http://127.0.0.1:${A}/away`, { headers: { authorization: 'Bearer T0KEN' } });
    expect(await response.text()).toBe('B');
    expect(seen).toEqual([{ at: 'B/land', authorization: undefined }]);
  });
});

describe('selfCallTest', () => {
  const handles = (process as any)._getActiveHandles;
  const serving = (address: string, port: number) => ({ listening: true, address: () => ({ address, port, family: 'IPv4' }) });
  const os = { networkInterfaces: () => ({ eth0: [{ address: '10.1.2.3' }], lo: [{ address: '127.0.0.1' }] }), hostname: () => 'app-host' };
  afterEach(() => {
    (process as any)._getActiveHandles = handles;
  });

  it('counts the bound address, loopback, the machine\'s own addresses and hostname on a server\'s port', () => {
    (process as any)._getActiveHandles = () => [serving('::', 3000), { listening: false, address: () => ({ address: '::', port: 4000 }) }, {}];
    const self = selfCallTest(os)!;
    expect(self('http://localhost:3000/a', 'localhost')).toBe(true);
    expect(self('http://[::1]:3000/a', '::1')).toBe(true);
    expect(self('http://10.1.2.3:3000/a', '10.1.2.3')).toBe(true);
    expect(self('http://app-host:3000/a', 'app-host')).toBe(true);
    // The resolved address of a name is what is judged where it was resolved.
    expect(self('http://app-host:3000/a', '10.1.2.3')).toBe(true);
    expect(self('http://10.1.2.4:3000/a', '10.1.2.4')).toBe(false);
    expect(self('http://localhost:3001/a', 'localhost')).toBe(false);
    expect(self('http://localhost:4000/a', 'localhost')).toBe(false);
    expect(self('http://localhost/a', 'localhost')).toBe(false);
    expect(self('http://169.254.169.254:3000/a', '169.254.169.254')).toBe(false);
  });

  it('counts a server bound to one address only at that address, or at loopback when it is loopback', () => {
    (process as any)._getActiveHandles = () => [serving('127.0.0.1', 3000), serving('10.1.2.3', 443)];
    const self = selfCallTest(os)!;
    expect(self('http://127.0.0.1:3000/', '127.0.0.1')).toBe(true);
    expect(self('http://localhost:3000/', 'localhost')).toBe(true);
    expect(self('http://10.1.2.3:3000/', '10.1.2.3')).toBe(false);
    expect(self('https://10.1.2.3/', '10.1.2.3')).toBe(true);
    expect(self('https://localhost/', 'localhost')).toBe(false);
  });

  it('counts nothing where the runtime cannot list its servers', () => {
    (process as any)._getActiveHandles = undefined;
    expect(selfCallTest(os)).toBeNull();
  });
});

describe('the servers this process listens on', () => {
  const handles = (process as any)._getActiveHandles;
  afterEach(() => {
    (process as any)._getActiveHandles = handles;
  });

  it('are listed once, when the guard starts, however many calls reach this machine', async () => {
    let passes = 0;
    (process as any)._getActiveHandles = function (this: unknown, ...args: unknown[]) {
      passes++;
      return handles.apply(process, args);
    };
    await guard();
    expect(passes).toBe(1);
    for (let i = 0; i < 25; i++) expect(await get(`http://127.0.0.1:${A}/self`)).toBe('A');
    for (let i = 0; i < 25; i++) await expect(get(`http://127.0.0.1:${FREE}/`)).rejects.toThrow(/Patchstack blocked an outbound request/);
    expect(passes).toBe(1);
  });

  it('count a server that starts listening after the guard, on a port chosen for it, until it closes', async () => {
    let passes = 0;
    (process as any)._getActiveHandles = function (this: unknown, ...args: unknown[]) {
      passes++;
      return handles.apply(process, args);
    };
    await guard();
    const late = http.createServer((_req, res) => res.end('late'));
    const port = await new Promise<number>((resolve) => late.listen(0, '127.0.0.1', () => resolve((late.address() as AddressInfo).port)));
    expect(await get(`http://127.0.0.1:${port}/`)).toBe('late');
    expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe('late');
    late.closeAllConnections();
    await new Promise((resolve) => late.close(resolve));
    await expect(get(`http://127.0.0.1:${port}/`)).rejects.toThrow(/Patchstack blocked an outbound request/);
    // Listening again, on every interface this time, counts again.
    const again = await new Promise<number>((resolve) => late.listen(port, '::', () => resolve((late.address() as AddressInfo).port)));
    expect(await get(`http://localhost:${again}/`)).toBe('late');
    late.closeAllConnections();
    await new Promise((resolve) => late.close(resolve));
    expect(passes).toBe(1);
  });

  it('stop counting a server found when the guard started once it closes', async () => {
    const early = http.createServer((_req, res) => res.end('early'));
    const port = await new Promise<number>((resolve) => early.listen(0, '127.0.0.1', () => resolve((early.address() as AddressInfo).port)));
    // As though it listened before the guard could watch: only the pass over the handles finds it.
    const registry = listeningServerRegistry();
    registry.servers.delete(early);
    await guard();
    expect(await get(`http://127.0.0.1:${port}/`)).toBe('early');
    early.closeAllConnections();
    await new Promise((resolve) => early.close(resolve));
    await expect(get(`http://127.0.0.1:${port}/`)).rejects.toThrow(/Patchstack blocked an outbound request/);
  });

  it('do not count a server on a unix socket', async () => {
    const path = `${tmpdir()}/patchstack-egress-${process.pid}.sock`;
    const local = http.createServer((_req, res) => res.end('socket'));
    await guard();
    await new Promise<void>((resolve) => local.listen(path, () => resolve()));
    expect(listeningServerRegistry().servers.has(local)).toBe(true);
    await expect(get(`http://127.0.0.1:${FREE}/`)).rejects.toThrow(/Patchstack blocked an outbound request/);
    await new Promise((resolve) => local.close(resolve));
    expect(listeningServerRegistry().servers.has(local)).toBe(false);
  });

  it('count a server whose own listening callback, added before listen(), calls it', async () => {
    await guard();
    for (const form of ['event', 'callback'] as const) {
      const early = http.createServer((_req, res) => res.end('early'));
      const answered = new Promise<string>((resolve, reject) => {
        const call = () => get(`http://127.0.0.1:${(early.address() as AddressInfo).port}/`).then(resolve, reject);
        if (form === 'event') {
          early.on('listening', call);
          early.listen(0, '127.0.0.1');
        } else {
          early.listen(0, '127.0.0.1', call);
        }
      });
      expect(await answered, form).toBe('early');
      early.closeAllConnections();
      await new Promise((resolve) => early.close(resolve));
    }
  });

  it('are watched while any guard runs, and the last guard to leave takes the watching out', async () => {
    const proto = (await import('node:net')).Server.prototype;
    const original = proto.listen;
    const registry = listeningServerRegistry();
    const first = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
    const second = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
    expect(proto.listen).not.toBe(original);
    expect(registry.users).toBe(2);
    const tracked = http.createServer((_req, res) => res.end('t'));
    await new Promise<void>((resolve) => tracked.listen(0, '127.0.0.1', () => resolve()));
    const listeners = tracked.listenerCount('listening');
    const closers = tracked.listenerCount('close');
    first();
    // One guard left: still watched.
    expect(proto.listen).not.toBe(original);
    expect(registry.servers.has(tracked)).toBe(true);
    second();
    expect(proto.listen).toBe(original);
    expect(registry.users).toBe(0);
    expect(registry.servers.size).toBe(0);
    expect(tracked.listenerCount('listening')).toBe(listeners - 1);
    expect(tracked.listenerCount('close')).toBeLessThan(closers);
    // A guard started again watches again.
    const again = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
    expect(proto.listen).not.toBe(original);
    const later = http.createServer((_req, res) => res.end('l'));
    await new Promise<void>((resolve) => later.listen(0, '127.0.0.1', () => resolve()));
    expect(registry.servers.has(later)).toBe(true);
    again();
    expect(proto.listen).toBe(original);
    for (const server of [tracked, later]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('fall back to a pass over the handles on each call where servers cannot be watched', () => {
    const registry = listeningServerRegistry();
    const watching = registry.watching;
    registry.watching = false;
    let passes = 0;
    (process as any)._getActiveHandles = () => {
      passes++;
      return [{ listening: true, address: () => ({ address: '127.0.0.1', port: 3000, family: 'IPv4' }) }];
    };
    try {
      const self = selfCallTest({ networkInterfaces: () => ({}), hostname: () => 'h' }, {})!;
      expect(self('http://localhost:3000/', 'localhost')).toBe(true);
      expect(self('http://localhost:3000/', 'localhost')).toBe(true);
      expect(passes).toBe(3);
    } finally {
      registry.watching = watching;
    }
  });
});

describe('a redirect answered through a framework\'s fetch', () => {
  it('follows it even when cancelling the redirect\'s body waits on another reader', async () => {
    const original = globalThis.fetch;
    const kept: ReadableStream[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/first')) {
        // As a framework caching the response does: the caller gets one branch, the cache keeps the other.
        const [given, cached] = new Response('moved').body!.tee();
        kept.push(cached);
        return new Response(given, { status: 302, headers: { location: 'https://second.example.test/land' } });
      }
      return new Response('landed');
    }) as typeof fetch;
    try {
      release = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false });
      const response = await fetch('https://first.example.test/first');
      expect(await response.text()).toBe('landed');
    } finally {
      release();
      release = () => {};
      globalThis.fetch = original;
    }
  });
});
