import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createViteServer, preview as createPreviewServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { createProtection, createVitePlugin } from '../../src/protect/runtime.js';

const localOptions = {
  mode: 'block' as const,
  reportDetections: false,
  reportFirewallLog: false,
  activationCheck: false,
};

// Synthetic policies for the dev-server advisory class: file reads through `/@fs/` with an asset query,
// a Host header the server was not started for, and a WebSocket handshake from another origin.
const policies = [
  {
    id: 'dev-fs-asset-query',
    rule_v2: [{ parameter: 'server.REQUEST_URI', match: { type: 'regex', value: '/^\\/@fs\\/[^?]*\\?(.*[&?])?(raw|url|inline)\\b/i' } }],
  },
  {
    id: 'dev-unexpected-host',
    rule_v2: [{ parameter: 'server.HTTP_HOST', match: { type: 'regex', value: '/rebind\\.example/i' } }],
  },
  {
    id: 'dev-cross-site-websocket',
    rule_v2: [
      { parameter: 'server.HTTP_UPGRADE', match: { type: 'equals', value: 'websocket' }, inclusive: true },
      { match: { type: 'cross_origin' }, inclusive: true },
    ],
  },
];

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function tempRoot() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'patchstack-dev-')));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  return root;
}

type Handshake = { status: number; body: string; protocol?: string };

/** A raw WebSocket handshake: resolves with 101 and the agreed protocol, or with the refusal. */
function handshake(port: number, path: string, headers: Record<string, string>): Promise<Handshake> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
      },
    });
    req.on('upgrade', (res: IncomingMessage, socket: Socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, body: '', protocol: res.headers['sec-websocket-protocol'] as string });
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

function rawGet(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Vite dev server', () => {
  async function startVite(withPlugin: boolean) {
    const root = await tempRoot();
    await writeFile(join(root, 'index.html'), '<script type="module" src="/main.js"></script>');
    await writeFile(join(root, 'main.js'), 'export const message = "module body";\n');
    await writeFile(join(root, 'note.txt'), 'note contents\n');
    const server = await createViteServer({
      root,
      configFile: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      // Host validation off, as on a dev server that predates it, so a Host refusal here is the rule's.
      server: { host: '127.0.0.1', port: 0, allowedHosts: true },
      plugins: withPlugin ? [createVitePlugin({ ...localOptions, rules: { firewall: policies } })] : [],
    });
    cleanups.push(() => server.close());
    await server.listen(0);
    const { port } = server.httpServer!.address() as AddressInfo;
    return { root, server, port };
  }

  it('serves the asset query without a policy (control)', async () => {
    const { root, port } = await startVite(false);
    const raw = await rawGet(port, `/@fs${root}/note.txt?raw`);
    expect(raw.status).toBe(200);
    expect(raw.body).toContain('note contents');
  });

  it('refuses /@fs/ asset queries before Vite serves them, and serves everything else', async () => {
    const { root, port } = await startVite(true);

    for (const query of ['?raw', '?raw??', '?import&raw??', '?url']) {
      const refused = await rawGet(port, `/@fs${root}/note.txt${query}`);
      expect(refused.status, query).toBe(403);
      expect(refused.body, query).not.toContain('note contents');
      expect(JSON.parse(refused.body).rule, query).toBe('dev-fs-asset-query');
    }

    const page = await rawGet(port, '/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('/main.js');
    const module = await rawGet(port, '/main.js');
    expect(module.status).toBe(200);
    expect(module.body).toContain('module body');
    const client = await rawGet(port, '/@vite/client');
    expect(client.status).toBe(200);
    expect(client.body.length).toBeGreaterThan(0);
  });

  it('runs ahead of the middleware Vite installs before plugins', async () => {
    const root = await tempRoot();
    const server = await createViteServer({
      root,
      configFile: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: { host: '127.0.0.1', port: 0 },
      plugins: [createVitePlugin({ ...localOptions, rules: { firewall: policies } })],
    });
    cleanups.push(() => server.close());
    await server.listen(0);
    const { port } = server.httpServer!.address() as AddressInfo;
    // Vite's own host validation would refuse this too; the rule's id shows the guard answered first.
    const refused = await rawGet(port, '/', { host: `rebind.example:${port}` });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).rule).toBe('dev-unexpected-host');
  });

  it('screens a middleware-mode server, which has no HTTP server, and closes it', async () => {
    const root = await tempRoot();
    const server = await createViteServer({
      root,
      configFile: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false },
      plugins: [createVitePlugin({ ...localOptions, rules: { firewall: policies } })],
    });
    expect(server.httpServer).toBeNull();
    const stack = (server.middlewares as unknown as { stack: Array<{ handle: { name?: string } }> }).stack;
    expect(stack.length).toBeGreaterThan(0);
    await server.close();
  });

  it('refuses a request whose Host the server was not started for', async () => {
    const { port } = await startVite(true);
    const refused = await rawGet(port, '/main.js', { host: `rebind.example:${port}` });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).rule).toBe('dev-unexpected-host');
  });

  it('connects same-origin HMR and refuses a cross-site WebSocket handshake', async () => {
    const { server, port } = await startVite(true);
    const token = encodeURIComponent(server.config.webSocketToken);
    const origin = `http://127.0.0.1:${port}`;

    const hmr = await handshake(port, `/?token=${token}`, { origin, host: `127.0.0.1:${port}`, 'sec-websocket-protocol': 'vite-hmr' });
    expect(hmr).toMatchObject({ status: 101, protocol: 'vite-hmr' });

    // A valid token, so the refusal below is the policy's and not Vite's own check.
    const crossSite = await handshake(port, `/?token=${token}`, {
      origin: 'http://other-site.example',
      host: `127.0.0.1:${port}`,
      'sec-websocket-protocol': 'vite-hmr',
    });
    expect(crossSite.status).toBe(403);
    expect(JSON.parse(crossSite.body).rule).toBe('dev-cross-site-websocket');

    const rebound = await handshake(port, `/?token=${token}`, {
      host: `rebind.example:${port}`,
      'sec-websocket-protocol': 'vite-hmr',
    });
    expect(rebound.status).toBe(403);
    expect(JSON.parse(rebound.body).rule).toBe('dev-unexpected-host');
  });

  it('removes the upgrade screen when the server closes', async () => {
    const { server } = await startVite(true);
    const httpServer = server.httpServer as Server;
    expect(Object.hasOwn(httpServer, 'emit')).toBe(true);
    await server.close();
    expect(Object.hasOwn(httpServer, 'emit')).toBe(false);
  });
});

it('screens the Vite preview server', async () => {
  const root = await tempRoot();
  const outDir = join(root, 'dist');
  await mkdir(outDir);
  await writeFile(join(outDir, 'index.html'), '<p>preview page</p>');
  const server = await createPreviewServer({
    root,
    configFile: false,
    logLevel: 'silent',
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0, allowedHosts: true },
    plugins: [createVitePlugin({ ...localOptions, rules: { firewall: policies } })],
  });
  cleanups.push(() => server.close());
  const { port } = server.httpServer.address() as AddressInfo;

  const page = await rawGet(port, '/');
  expect(page.status).toBe(200);
  expect(page.body).toContain('preview page');
  const refused = await rawGet(port, '/', { host: `rebind.example:${port}` });
  expect(refused.status).toBe(403);
  expect(JSON.parse(refused.body).rule).toBe('dev-unexpected-host');
});

describe('screenUpgrades on a plain Node server', () => {
  async function plainServer(options: Record<string, unknown> = {}) {
    const protection = await createProtection({ ...localOptions, rules: { firewall: policies }, ...options });
    cleanups.push(() => protection.stop());
    const server = createServer((_req, res) => res.end('ok'));
    const upgrades: string[] = [];
    server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
      upgrades.push(req.url ?? '');
      socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address() as AddressInfo;
    return { protection, server, port, upgrades };
  }

  it('runs before listeners added before and after it, and refuses without reaching them', async () => {
    const { protection, server, port, upgrades } = await plainServer();
    protection.screenUpgrades(server);
    const late: string[] = [];
    server.on('upgrade', (req: IncomingMessage) => late.push(req.url ?? ''));

    const origin = `http://127.0.0.1:${port}`;
    expect((await handshake(port, '/socket', { origin })).status).toBe(101);
    const refused = await handshake(port, '/socket?refused', { origin: 'http://other-site.example' });
    expect(refused.status).toBe(403);
    expect(upgrades).toEqual(['/socket']);
    expect(late).toEqual(['/socket']);
  });

  it('is installed once per server and can be removed', async () => {
    const { protection, server, port } = await plainServer();
    const remove = protection.screenUpgrades(server);
    expect(protection.screenUpgrades(server)).toBe(remove);
    remove();
    remove();
    expect(Object.hasOwn(server, 'emit')).toBe(false);
    expect((await handshake(port, '/socket', { origin: 'http://other-site.example' })).status).toBe(101);
  });

  it('records a detection once and lets the handshake through in dry-run', async () => {
    const detections: string[] = [];
    const { protection, server, port, upgrades } = await plainServer({
      mode: 'dry-run',
      onDetect: (d: { rule?: { id?: string } }) => detections.push(String(d.rule?.id)),
    });
    protection.screenUpgrades(server);
    protection.screenUpgrades(server);
    expect((await handshake(port, '/socket', { origin: 'http://other-site.example' })).status).toBe(101);
    expect(upgrades).toEqual(['/socket']);
    expect(detections).toEqual(['dev-cross-site-websocket']);
  });

  it('lets the request through and reports when screening fails', async () => {
    const errors: unknown[] = [];
    const protection = await createProtection({ ...localOptions, rules: { firewall: policies }, onError: (e: unknown) => errors.push(e) });
    cleanups.push(() => protection.stop());
    const server = createServer();
    const seen: unknown[] = [];
    server.on('upgrade', (req) => seen.push(req));
    protection.screenUpgrades(server);
    const unreadable = { get headers(): never { throw new Error('unreadable headers'); } };
    server.emit('upgrade', unreadable, { on() {}, destroy() {} }, Buffer.alloc(0));
    expect(seen).toEqual([unreadable]);
    expect(errors).toHaveLength(1);
  });

  it('rejects something that is not an event emitter', async () => {
    const protection = await createProtection({ ...localOptions, rules: { firewall: [] } });
    cleanups.push(() => protection.stop());
    expect(() => protection.screenUpgrades({} as never)).toThrow(TypeError);
  });
});

describe('metadata-only pass followed by a full pass', () => {
  const equals = (parameter: string, value: string) => ({ parameter, match: { type: 'equals', value } });

  it('reports each rule once, and the full pass still decides what the first could not', async () => {
    const detections: string[] = [];
    const protection = await createProtection({
      ...localOptions,
      mode: 'dry-run',
      onDetect: (d: { rule?: { id?: string } }) => detections.push(String(d.rule?.id)),
      rules: {
        firewall: [
          { id: 'metadata', rule_v2: [equals('server.HTTP_X_MODE', 'check')] },
          { id: 'body', rule_v2: [equals('post.mode', 'check')] },
          { id: 'exempted-by-body', rule_v2: [equals('get.exempt', 'maybe')] },
        ],
        whitelists: [{ rule_id: 'exempted-by-body', rule_v2: [equals('post.exempt', 'yes')] }],
      },
    });
    cleanups.push(() => protection.stop());
    const early = protection.node({ inspectBody: false });
    const full = protection.node();
    const server = createServer((req, res) => early(req, res, () => early(req, res, () => full(req, res, () => res.end('ok')))));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address() as AddressInfo;
    const post = (path: string, body: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body,
    });

    expect((await post('/', 'mode=check', { 'x-mode': 'check' })).status).toBe(200);
    expect(detections).toEqual(['metadata', 'body']);

    detections.length = 0;
    expect((await post('/?exempt=maybe', 'exempt=no')).status).toBe(200);
    expect(detections).toEqual(['exempted-by-body']);

    detections.length = 0;
    expect((await post('/?exempt=maybe', 'exempt=yes')).status).toBe(200);
    expect(detections).toEqual([]);
  });
  // A route policy: requests to /internal from a client that says it is a guest are refused.
  const routePolicy = { id: 'internal-route', when: { path: '/internal' }, rule_v2: [equals('server.HTTP_X_CLIENT', 'guest')] };

  async function pipeline(mode: 'block' | 'dry-run', later: 'node' | 'metadata' | 'express', rewriteTo?: string) {
    const detections: Array<{ id: string; path?: string }> = [];
    const protection = await createProtection({
      ...localOptions,
      mode,
      onDetect: (d: { rule?: { id?: string }; path?: string }) => detections.push({ id: String(d.rule?.id), path: d.path }),
      rules: { firewall: [routePolicy] },
    });
    cleanups.push(() => protection.stop());
    const early = protection.node({ inspectBody: false });
    const second = later === 'express' ? protection.express() : protection.node(later === 'metadata' ? { inspectBody: false } : {});
    let reached = 0;
    const server = createServer((req, res) => {
      const r = res as typeof res & { status(code: number): unknown; json(v: unknown): unknown; type(): unknown };
      // Just enough of Express's response helpers for the express() guard.
      r.status = (code: number) => { res.statusCode = code; return r; };
      r.type = () => r;
      r.json = (v: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); return r; };
      early(req, res, () => {
        if (rewriteTo) req.url = rewriteTo;
        second(req, res, () => { reached++; res.end('ok'); });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address() as AddressInfo;
    const send = async (path: string) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-client': 'guest' } });
      await res.arrayBuffer();
      return res.status;
    };
    return { send, detections, reached: () => reached };
  }

  for (const later of ['node', 'metadata', 'express'] as const) {
    it(`enforces on the request as rewritten before a later ${later} pass`, async () => {
      const p = await pipeline('block', later, '/internal');
      expect(await p.send('/public')).toBe(403);
      expect(p.reached()).toBe(0);
      expect(p.detections.map((d) => d.id)).toEqual(['internal-route']);
    });

    it(`blocks and reports once when the early pass decides, before a later ${later} pass`, async () => {
      const p = await pipeline('block', later);
      expect(await p.send('/internal')).toBe(403);
      expect(p.reached()).toBe(0);
      expect(p.detections.map((d) => d.id)).toEqual(['internal-route']);
    });

    it(`reports a dry-run detection once across an early and a later ${later} pass`, async () => {
      const p = await pipeline('dry-run', later);
      expect(await p.send('/internal')).toBe(200);
      expect(p.reached()).toBe(1);
      expect(p.detections.map((d) => d.id)).toEqual(['internal-route']);
    });

    it(`allows an unchanged request the early pass allowed, through a later ${later} pass`, async () => {
      const p = await pipeline('block', later);
      expect(await p.send('/public')).toBe(200);
      expect(p.reached()).toBe(1);
      expect(p.detections).toEqual([]);
    });
  }

  it('reports a dry-run detection again when the request was rewritten to another one that matches', async () => {
    const p = await pipeline('dry-run', 'node', '/internal?moved=1');
    expect(await p.send('/internal')).toBe(200);
    expect(p.reached()).toBe(1);
    expect(p.detections.map((d) => d.id)).toEqual(['internal-route', 'internal-route']);
  });

  it('enforces a block rule behind a dry-run rule the early pass already reported', async () => {
    const detections: string[] = [];
    const protection = await createProtection({
      ...localOptions,
      onDetect: (d: { rule?: { id?: string }; mode?: string }) => detections.push(`${d.rule?.id}:${d.mode}`),
      rules: { firewall: [
        { id: 'observed', enforcement: 'dry-run', rule_v2: [equals('server.HTTP_X_CLIENT', 'guest')] },
        { id: 'enforced', rule_v2: [equals('post.mode', 'check')] },
      ] },
    });
    cleanups.push(() => protection.stop());
    const early = protection.node({ inspectBody: false });
    const full = protection.node();
    let reached = 0;
    const server = createServer((req, res) => early(req, res, () => full(req, res, () => { reached++; res.end('ok'); })));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'x-client': 'guest', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'mode=check',
    });
    await res.arrayBuffer();
    expect(res.status).toBe(403);
    expect(reached).toBe(0);
    expect(detections).toEqual(['observed:dry-run', 'enforced:block']);
  });

  it('enforces on a header middleware changed between the passes', async () => {
    const detections: string[] = [];
    const protection = await createProtection({
      ...localOptions,
      onDetect: (d: { rule?: { id?: string } }) => detections.push(String(d.rule?.id)),
      rules: { firewall: [{ id: 'role', rule_v2: [equals('server.HTTP_X_ROLE', 'guest')] }] },
    });
    cleanups.push(() => protection.stop());
    const early = protection.node({ inspectBody: false });
    const later = protection.node({ inspectBody: false });
    const statuses: number[] = [];
    const res = { statusCode: 200, setHeader() {}, end() { statuses.push(res.statusCode); } };
    const req = { method: 'GET', url: '/', headers: { host: 'localhost', 'x-role': 'member' }, socket: {} } as Record<string, any>;
    let reached = false;
    early(req, res, () => {
      req.headers['x-role'] = 'guest';
      later(req, res, () => { reached = true; });
    });
    expect(reached).toBe(false);
    expect(statuses).toEqual([403]);
    expect(detections).toEqual(['role']);
  });

  it('does not repeat a dry-run report when Express only fills in originalUrl', async () => {
    const detections: string[] = [];
    const protection = await createProtection({
      ...localOptions,
      mode: 'dry-run',
      onDetect: (d: { rule?: { id?: string } }) => detections.push(String(d.rule?.id)),
      rules: { firewall: [routePolicy] },
    });
    cleanups.push(() => protection.stop());
    const early = protection.node({ inspectBody: false });
    const later = protection.express();
    const res = { statusCode: 200, setHeader() {}, end() {}, status() { return res; }, json() { return res; }, type() { return res; }, send() { return res; } };
    const req = { method: 'GET', url: '/internal', headers: { host: 'localhost', 'x-client': 'guest' }, socket: {} } as Record<string, unknown>;
    let reached = false;
    early(req, res, () => {
      req.originalUrl = req.url;
      req.query = {};
      later(req, res, () => { reached = true; });
    });
    expect(reached).toBe(true);
    expect(detections).toEqual(['internal-route']);
  });

  it('reports again when the request cannot be fingerprinted', async () => {
    const detections: string[] = [];
    const protection = await createProtection({
      ...localOptions,
      mode: 'dry-run',
      onDetect: (d: { rule?: { id?: string } }) => detections.push(String(d.rule?.id)),
      rules: { firewall: [routePolicy] },
    });
    cleanups.push(() => protection.stop());
    const early = protection.node({ inspectBody: false });
    const later = protection.node({ inspectBody: false });
    const res = { statusCode: 200, setHeader() {}, end() {} };
    const headers = { host: 'localhost', 'x-client': 'guest' };
    // Invisible to the screening, which reads the enumerable headers; fatal to serialising them.
    Object.defineProperty(headers, 'toJSON', { value() { throw new Error('not serialisable'); } });
    const req = { method: 'GET', url: '/internal', headers, socket: {} } as Record<string, unknown>;
    let reached = false;
    early(req, res, () => later(req, res, () => { reached = true; }));
    expect(reached).toBe(true);
    expect(detections).toEqual(['internal-route', 'internal-route']);
  });

  it('evaluates query rules again under a later pass whose parser reads the query differently', async () => {
    const protection = await createProtection({
      ...localOptions,
      rules: { firewall: [{ id: 'nested-query', rule_v2: [{ parameter: 'get.a', match: { type: 'contains', value: 'blocked-value' } }] }] },
    });
    cleanups.push(() => protection.stop());
    const early = protection.node({ inspectBody: false });
    const later = protection.express();
    const statuses: number[] = [];
    const res = () => {
      const r = { statusCode: 200, status(code: number) { statuses.push(code); return r; }, json() { return r; }, type() { return r; }, send() { return r; }, setHeader() {}, end() {} };
      return r;
    };
    const req = { method: 'GET', url: '/?a[b]=blocked-value', originalUrl: '/?a[b]=blocked-value', headers: { host: 'localhost' }, socket: {} } as Record<string, unknown>;
    let reached = false;
    await new Promise<void>((resolve) => early(req, res(), () => {
      // An extended query parser reads `a[b]` as a nested object, which the first pass never saw.
      req.query = { a: { b: 'blocked-value' } };
      later(req, res(), () => { reached = true; });
      resolve();
    }));
    expect(reached).toBe(false);
    expect(statuses).toEqual([403]);
  });
});
