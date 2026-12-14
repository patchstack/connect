import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { connect as connectTcp, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createViteServer } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createWebSocketAdmission } from '../../src/protect/runtime.js';

const clients = new Set<WebSocket>();
const servers = new Set<Server>();

function connect(url: string, protocol?: string, options?: WebSocket.ClientOptions) {
  const client = new WebSocket(url, protocol, options);
  clients.add(client);
  client.once('close', () => clients.delete(client));
  return client;
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  servers.add(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function status(client: WebSocket): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    client.once('error', reject);
    client.once('unexpected-response', (request, response) => {
      response.resume();
      resolve(response.statusCode);
      request.destroy();
      client.terminate();
    });
  });
}

function eventOf(client: WebSocket, filter: (event: any) => boolean, action?: () => unknown) {
  return new Promise<any>((resolve, reject) => {
    function receive(contents: WebSocket.RawData) {
      const event = JSON.parse(contents.toString());
      if (!filter(event)) return;
      client.off('message', receive);
      resolve(event);
    }
    client.on('message', receive);
    client.once('error', reject);
    action?.();
  });
}

afterEach(async () => {
  for (const client of clients) client.terminate();
  clients.clear();
  await Promise.all([...servers].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  servers.clear();
});

it('authorizes before handing off and releases connection capacity when the client closes', async () => {
  const server = createServer((_req, res) => res.end('ready'));
  const transport = new WebSocketServer({ noServer: true, maxPayload: 64 });
  const authorize = vi.fn(async request => request.headers.cookie === 'session=fixture');
  const accept = vi.fn((request, socket, head) => {
    transport.handleUpgrade(request, socket, head, client => {
      client.on('error', () => {});
      client.on('message', message => client.send(message.toString()));
    });
  });
  server.on('upgrade', createWebSocketAdmission({ authorize, accept, maxConnections: 1 }));
  const origin = await listen(server);
  const ws = origin.replace('http:', 'ws:');
  const open = () => connect(ws + '/events', undefined, { headers: { cookie: 'session=fixture' } });

  expect(await (await fetch(origin)).text()).toBe('ready');
  expect(await status(connect(ws + '/events'))).toBe(403);
  expect(accept).not.toHaveBeenCalled();

  const client = open();
  await once(client, 'open');
  const echo = once(client, 'message');
  client.send('hello');
  expect((await echo)[0].toString()).toBe('hello');
  expect(await status(open())).toBe(503);
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(accept).toHaveBeenCalledTimes(1);

  const closed = once(client, 'close');
  client.send('a'.repeat(65));
  expect((await closed)[0]).toBe(1009);

  const next = open();
  await once(next, 'open');
  expect(accept).toHaveBeenCalledTimes(2);
});

it('bounds timed-out authorization even if the caller ignores the abort signal', async () => {
  const server = createServer();
  const transport = new WebSocketServer({ noServer: true });
  let release!: (allowed: boolean) => void;
  let observed!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { observed = resolve; });
  const authorize = vi.fn((request, { signal }) => {
    if (request.url === '/held') {
      observed(signal);
      return new Promise<boolean>(resolve => { release = resolve; });
    }
    return true;
  });
  const accept = vi.fn((request, socket, head) => transport.handleUpgrade(request, socket, head, () => {}));
  server.on('upgrade', createWebSocketAdmission({
    authorize, accept, maxConnections: 10, maxPendingAuthorizations: 1, authorizationTimeoutMs: 120,
  }));
  const origin = (await listen(server)).replace('http:', 'ws:');
  const timedOut = status(connect(origin + '/held'));
  const signal = await started;
  expect(await timedOut).toBe(503);
  expect(signal.aborted).toBe(true);
  expect(await status(connect(origin + '/next'))).toBe(503);
  expect(authorize).toHaveBeenCalledTimes(1);

  release(true);
  await Promise.resolve();
  const client = connect(origin + '/next');
  await once(client, 'open');
  expect(accept).toHaveBeenCalledTimes(1);
  expect(accept.mock.calls[0]?.[0].url).toBe('/next');
});

it('cancels authorization when a pending client disconnects', async () => {
  const server = createServer();
  const accept = vi.fn();
  let started!: (signal: AbortSignal) => void;
  const authorizing = new Promise<AbortSignal>(resolve => { started = resolve; });
  server.on('upgrade', createWebSocketAdmission({
    authorize: (_request, { signal }) => {
      started(signal);
      return new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }));
    },
    accept,
    authorizationTimeoutMs: 4_000,
  }));
  const origin = (await listen(server)).replace('http:', 'ws:');
  const client = connect(origin + '/events');
  client.on('error', () => {});
  const signal = await authorizing;
  const disconnected = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  client.terminate();
  let wait: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([
      disconnected,
      new Promise<never>((_, reject) => {
        wait = setTimeout(() => reject(new Error('authorization survived socket closure')), 800);
      }),
    ]);
    expect(accept).not.toHaveBeenCalled();
  } finally {
    clearTimeout(wait!);
  }
});

it('rejects on authorization errors and checks startup configuration', async () => {
  const accept = vi.fn();
  expect(() => createWebSocketAdmission({ authorize: () => true, accept, maxPendingAuthorizations: 0 }))
    .toThrow('maxPendingAuthorizations must be a positive integer');
  const server = createServer();
  const error = new Error('test authorizer unavailable');
  const onError = vi.fn();
  server.on('upgrade', createWebSocketAdmission({
    authorize: async () => { throw error; },
    accept,
    onError,
  }));
  const origin = (await listen(server)).replace('http:', 'ws:');
  expect(await status(connect(origin + '/events'))).toBe(503);
  expect(onError).toHaveBeenCalledWith(error);
  expect(accept).not.toHaveBeenCalled();
});

it('serves real Vite modules and delivers an HMR update through the admitted listener', async () => {
  const root = await mkdtemp(join(tmpdir(), 'patchstack-vite-hmr-'));
  const hmrOwner = createServer();
  let vite: Awaited<ReturnType<typeof createViteServer>> | undefined;
  let client: WebSocket | undefined;
  try {
    await writeFile(join(root, 'index.html'), '<script type="module" src="/demo.js"></script>');
    const file = join(root, 'demo.js');
    const moduleSource = (value: string) => `export const message = '${value}'; import.meta.hot.accept();\n`;
    await writeFile(file, moduleSource('first'));
    vite = await createViteServer({
      root,
      configFile: false,
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: { server: hmrOwner } },
    });
    const server = createServer(vite.middlewares);
    server.on('upgrade', createWebSocketAdmission({
      authorize: async request => request.headers.cookie === 'preview=fixture'
        && request.headers['sec-websocket-protocol'] === 'vite-hmr'
        && request.url?.startsWith('/?token=') === true,
      accept: (request, socket, head) => {
        if (!hmrOwner.emit('upgrade', request, socket, head)) socket.destroy();
      },
    }));
    const origin = await listen(server);
    expect(hmrOwner.listening).toBe(false);
    expect(server.listenerCount('upgrade')).toBe(1);

    expect(await (await fetch(origin)).text()).toContain('/demo.js');
    const js = await fetch(origin + '/demo.js');
    expect(js.ok).toBe(true);
    expect(await js.text()).toContain('first');
    const viteClient = await fetch(origin + '/@vite/client');
    expect(viteClient.ok).toBe(true);
    await viteClient.arrayBuffer();

    const base = origin.replace('http:', 'ws:') + '/?token=';
    const url = base + vite.config.webSocketToken;
    const admitted = { origin, headers: { cookie: 'preview=fixture' } };
    expect(await status(connect(url, 'vite-hmr', { origin }))).toBe(403);
    expect(await status(connect(base + 'invalid', 'vite-hmr', admitted))).toBe(400);

    client = connect(url, 'vite-hmr', admitted);
    expect(await eventOf(client, event => event.type === 'connected')).toEqual({ type: 'connected' });

    const module = await vite.moduleGraph.getModuleByUrl('/demo.js');
    expect(module).toBeDefined();
    const update = eventOf(client, event => event.type === 'update');
    await writeFile(file, moduleSource('second'));
    await vite.reloadModule(module!);
    expect((await update).updates).toEqual(expect.arrayContaining([expect.objectContaining({ path: '/demo.js' })]));
    expect(await (await fetch(origin + '/demo.js')).text()).toContain('second');
  } finally {
    client?.terminate();
    await vite?.close();
    await rm(root, { force: true, recursive: true });
  }
});

// Sends a raw handshake and returns everything the server wrote before closing the connection.
function rawHandshake(origin: string, head: string): Promise<string> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const socket = connectTcp(Number(port), hostname);
    const chunks: Buffer[] = [];
    socket.on('data', chunk => chunks.push(chunk));
    socket.once('error', reject);
    socket.once('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
    socket.write(head);
  });
}

function closed(client: WebSocket) {
  return new Promise<{ opened: boolean }>(resolve => {
    let opened = false;
    client.once('open', () => { opened = true; });
    client.on('error', () => {});
    client.once('close', () => resolve({ opened }));
  });
}

it('refuses with 503 while maxPendingAuthorizations are in progress, then admits once one settles', async () => {
  const server = createServer();
  const transport = new WebSocketServer({ noServer: true });
  let release!: (allowed: boolean) => void;
  let held!: () => void;
  const holding = new Promise<void>(resolve => { held = resolve; });
  const authorize = vi.fn(request => {
    if (request.url !== '/held') return true;
    held();
    return new Promise<boolean>(resolve => { release = resolve; });
  });
  const accept = vi.fn((request, socket, head) => transport.handleUpgrade(request, socket, head, () => {}));
  server.on('upgrade', createWebSocketAdmission({
    authorize, accept, maxConnections: 10, maxPendingAuthorizations: 1, authorizationTimeoutMs: 10_000,
  }));
  const origin = (await listen(server)).replace('http:', 'ws:');
  const first = connect(origin + '/held');
  await holding;
  expect(await status(connect(origin + '/other'))).toBe(503);
  expect(authorize).toHaveBeenCalledTimes(1);

  release(true);
  await once(first, 'open');
  const next = connect(origin + '/other');
  await once(next, 'open');
  expect(accept.mock.calls.map(call => call[0].url)).toEqual(['/held', '/other']);
});

it.each([
  ['a non-GET upgrade', 'POST /events HTTP/1.1', 'websocket'],
  ['an upgrade to another protocol', 'GET /events HTTP/1.1', 'h2c'],
])('refuses %s with 400 without authorizing it', async (_label, requestLine, protocol) => {
  const server = createServer();
  const authorize = vi.fn(() => true);
  const accept = vi.fn();
  server.on('upgrade', createWebSocketAdmission({ authorize, accept }));
  const origin = await listen(server);
  const response = await rawHandshake(
    origin,
    `${requestLine}\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n` +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nContent-Length: 0\r\n\r\n',
  );
  expect(response.startsWith('HTTP/1.1 400 Bad Request\r\n')).toBe(true);
  expect(response).toContain('\r\nContent-Length: 0\r\n');
  expect(authorize).not.toHaveBeenCalled();
  expect(accept).not.toHaveBeenCalled();
});

it.each([
  ['a string', 'yes'],
  ['a number', 1],
  ['an object', { mayConnect: true }],
  ['a promise of a string', Promise.resolve('true')],
])('refuses with 403 when authorize returns %s instead of true', async (_label, verdict) => {
  const server = createServer();
  const accept = vi.fn();
  server.on('upgrade', createWebSocketAdmission({ authorize: () => verdict as never, accept }));
  const origin = (await listen(server)).replace('http:', 'ws:');
  expect(await status(connect(origin + '/events'))).toBe(403);
  expect(accept).not.toHaveBeenCalled();
});

it('closes the socket, reports the error and frees its slot when accept throws', async () => {
  const server = createServer();
  const transport = new WebSocketServer({ noServer: true });
  const error = new Error('test transport unavailable');
  const onError = vi.fn();
  let calls = 0;
  server.on('upgrade', createWebSocketAdmission({
    authorize: () => true,
    accept: (request, socket, head) => {
      calls++;
      if (calls === 1) throw error;
      transport.handleUpgrade(request, socket, head, () => {});
    },
    onError,
    maxConnections: 1,
  }));
  const origin = (await listen(server)).replace('http:', 'ws:');
  expect(await closed(connect(origin + '/events'))).toEqual({ opened: false });
  expect(onError).toHaveBeenCalledWith(error);
  // The only connection slot is released with the destroyed socket.
  const next = connect(origin + '/events');
  await once(next, 'open');
  expect(calls).toBe(2);
});

it('closes the socket and reports a TypeError when accept returns a promise', async () => {
  const server = createServer();
  const onError = vi.fn();
  const accept = vi.fn(async () => {});
  server.on('upgrade', createWebSocketAdmission({ authorize: () => true, accept, onError }));
  const origin = (await listen(server)).replace('http:', 'ws:');
  expect(await closed(connect(origin + '/events'))).toEqual({ opened: false });
  expect(accept).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError);
  expect(String(onError.mock.calls[0]?.[0].message)).toContain('must hand off the socket synchronously');
});
