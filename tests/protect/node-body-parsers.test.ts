import { afterEach, describe, expect, it } from 'vitest';
import { Agent, createServer, request, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import express5 from 'express';
import express4 from 'express4';
import { createProtection } from '../../src/protect/runtime.js';
import { createNodeMiddleware } from '../../src/protect/engine/node.js';

// The Node guard reads the request stream to screen the body. A parser or handler after it still has to get
// the body: Express 4's body-parser 1.x refused a stream already read ("stream is not readable"), and a
// parser of another type than the guard's own parse (text, raw) needs the bytes, not the guard's object.
const rules = {
  firewall: [
    { id: 'b', rule_v2: [{ parameter: 'post.title', match: { type: 'contains', value: 'blockme' } }] },
    { id: 'r', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: 'blockraw' } }] },
  ],
  whitelists: [],
  whitelist_keys: {},
};

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function serve(app: any): Promise<string> {
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// What the parser itself read, through its `verify` hook: a body the guard parsed and the parser skipped
// shows as nothing read, even where the guard's own parse would pass for the parser's.
const counted = (options: Record<string, unknown> = {}) => ({ ...options, verify: (req: any, _res: unknown, buf: Buffer) => { req.parsedBytes = buf.length; } });
const echo = (req: any, res: any) => res.json({ read: req.parsedBytes ?? null, type: Buffer.isBuffer(req.body) ? 'buffer' : typeof req.body, body: Buffer.isBuffer(req.body) ? req.body.toString() : req.body });

describe.each([
  ['Express 4', express4 as any],
  ['Express 5', express5 as any],
])('the Node guard ahead of a body parser, on %s', (_name, express) => {
  async function app(parser: any) {
    const protection = await createProtection({ rules, mode: 'block' });
    const instance = express();
    instance.use(protection.node());
    instance.use(parser);
    instance.post('/', echo);
    return serve(instance);
  }

  it('lets express.json() parse the body after it', async () => {
    const base = await app(express.json(counted()));
    const body = JSON.stringify({ title: 'ok', n: 1 });
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ read: body.length, type: 'object', body: { title: 'ok', n: 1 } });
  });

  it('hands a compressed body on as it was sent, for the parser to decode', async () => {
    const base = await app(express.json(counted()));
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: gzipSync('{"title":"ok"}') });
    expect(await response.json()).toEqual({ read: '{"title":"ok"}'.length, type: 'object', body: { title: 'ok' } });
  });

  it('leaves the request itself to the parser, ending as a request does, on a reused connection', async () => {
    // The body is put back into the request: no stand-in stream, and no methods replaced on the request,
    // whose behaviour would then depend on how this Node version's IncomingMessage uses them.
    const protection = await createProtection({ rules, mode: 'block' });
    const instance = express();
    instance.use(protection.node());
    instance.use((req: any, _res: any, next: any) => {
      req.seen = { ownMethods: ['on', 'read', 'pipe', 'resume'].filter((name) => Object.hasOwn(req, name)), aborted: false };
      req.on('aborted', () => { req.seen.aborted = true; });
      next();
    });
    instance.use(express.json(counted()));
    instance.post('/', (req: any, res: any) => res.json({ ...req.seen, ended: req.readableEnded, read: req.parsedBytes ?? null, body: req.body }));
    const base = new URL(await serve(instance));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const post = (n: number) => new Promise<any>((resolve, reject) => {
      const client = request({ host: base.hostname, port: base.port, method: 'POST', agent, headers: { 'content-type': 'application/json' } }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve(JSON.parse(text)));
      });
      client.on('error', reject);
      client.end(JSON.stringify({ n }));
    });
    for (const n of [1, 2]) {
      expect(await post(n)).toEqual({ ownMethods: [], aborted: false, ended: true, read: JSON.stringify({ n }).length, body: { n } });
    }
    agent.destroy();
  });

  it('still blocks a match before the parser', async () => {
    const base = await app(express.json());
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'blockme' }) });
    expect(response.status).toBe(403);
  });

  it('gives express.urlencoded(), express.text() and express.raw() the body as they parse it', async () => {
    const form = await app(express.urlencoded(counted({ extended: true })));
    expect(await (await fetch(form, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'title=ok&a[b]=c' })).json())
      .toEqual({ read: 15, type: 'object', body: { title: 'ok', a: { b: 'c' } } });
    const text = await app(express.text(counted()));
    expect(await (await fetch(text, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'title=ok' })).json())
      .toEqual({ read: 8, type: 'string', body: 'title=ok' });
    const raw = await app(express.raw(counted({ type: 'application/octet-stream' })));
    expect(await (await fetch(raw, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'bytes' })).json())
      .toEqual({ read: 5, type: 'buffer', body: 'bytes' });
  });

  // Past the guard's 1 MiB cap: the guard screens the beginning, and the parser still gets every byte.
  const big = 3 * 1024 * 1024;
  const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

  it('hands a body past the cap on whole to express.json()', async () => {
    const base = await app(express.json({ limit: '10mb' }));
    const body = JSON.stringify({ title: 'ok', pad: 'x'.repeat(big) });
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(response.status).toBe(200);
    const echoed = await response.json();
    expect(echoed.body.pad.length).toBe(big);
  });

  it('hands a multipart upload past the cap on whole', async () => {
    const protection = await createProtection({ rules, mode: 'block' });
    const instance = express();
    instance.use(protection.node());
    instance.use(express.raw({ type: 'multipart/form-data', limit: '10mb' }));
    instance.post('/', (req: any, res: any) => res.json({ length: req.body.length, sha: sha(req.body) }));
    const base = await serve(instance);
    const form = new FormData();
    form.append('note', 'ok');
    form.append('file', new Blob([new Uint8Array(big).fill(7)]), 'a.bin');
    const encoded = new Response(form);
    const contentType = encoded.headers.get('content-type')!;
    const bytes = new Uint8Array(await encoded.arrayBuffer());
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': contentType }, body: bytes });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ length: bytes.length, sha: sha(bytes) });
  });

  it('holds the rest of a body past the cap back until something reads it', async () => {
    const protection = await createProtection({ rules, mode: 'block' });
    const instance = express();
    instance.use(protection.node());
    instance.post('/', (req: any, res: any) => {
      setTimeout(async () => {
        // Backpressure: the request buffers what was read and little more, not the rest of the upload.
        const waiting = req.readableLength;
        let length = 0;
        for await (const chunk of req) length += chunk.length;
        res.json({ waiting, length });
      }, 200);
    });
    const base = await serve(instance);
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(big) });
    const { waiting, length } = await response.json();
    expect(length).toBe(big);
    expect(waiting).toBeLessThan(2 * 1024 * 1024);
  });

  it("lets the application's own parser limit refuse a body past the cap", async () => {
    const base = await app(express.json({ limit: '2mb' }));
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'ok', pad: 'x'.repeat(big) }) });
    expect(response.status).toBe(413);
  });

  it('screens past the default cap where the middleware is given a larger one', async () => {
    const protection = await createProtection({ rules, mode: 'block' });
    const instance = express();
    instance.use(protection.node({ maxBodyBytes: 8 * 1024 * 1024 }));
    instance.post('/', echo);
    const base = await serve(instance);
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: `{"pad":"${'x'.repeat(big)}","marker":"blockraw"}` });
    expect(response.status).toBe(403);
  });

  it('passes a client abort past the cap on to the parser', async () => {
    const protection = await createProtection({ rules, mode: 'block' });
    const instance = express();
    let failed: (error: any) => void;
    const parserError = new Promise<any>((resolve) => { failed = resolve; });
    instance.use(protection.node());
    instance.use(express.json({ limit: '10mb' }));
    instance.post('/', (_req: any, res: any) => res.end('parsed'));
    instance.use((error: any, _req: any, res: any, _next: any) => { failed(error); res.end(); });
    const base = new URL(await serve(instance));
    const client = request({ host: base.hostname, port: base.port, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(big) } });
    client.on('error', () => {});
    client.write(`{"pad":"${'x'.repeat(2 * 1024 * 1024)}`, () => setTimeout(() => client.destroy(), 50));
    expect((await parserError).type).toBe('request.aborted');
  });

  it('blocks a match in the beginning of a body past the cap', async () => {
    const base = await app(express.json({ limit: '10mb' }));
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'blockraw', pad: 'x'.repeat(big) }) });
    expect(response.status).toBe(403);
  });

  it('lets a handler that pipes the request read the body', async () => {
    const protection = await createProtection({ rules, mode: 'block' });
    const instance = express();
    instance.use(protection.node());
    instance.post('/', (req: any, res: any) => {
      const chunks: Buffer[] = [];
      req.pipe(new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); }, final(done) { res.end(Buffer.concat(chunks)); done(); } }));
    });
    const base = await serve(instance);
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"ok"}' });
    expect(await response.text()).toBe('{"title":"ok"}');
  });
});

/**
 * One connection: a POST of `size` bytes, then a GET once the body is sent. Resolves with the bytes the
 * server read off the connection and whether the GET was answered on it within the wait.
 */
async function postThenGet(app: any, size: number): Promise<{ read: number; answered: boolean }> {
  const server = createServer(app);
  servers.push(server);
  server.keepAliveTimeout = 30_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
  let peer: any;
  server.on('connection', (connection) => { peer = connection; });
  let response = '';
  socket.on('data', (chunk) => { response += chunk; });
  socket.on('error', () => {});
  socket.write(`POST / HTTP/1.1\r\nHost: app.test\r\nContent-Type: application/octet-stream\r\nContent-Length: ${size}\r\n\r\n`);
  const chunk = Buffer.alloc(64 * 1024, 120);
  let sent = 0;
  await new Promise<void>((resolve) => {
    const pump = () => {
      while (sent < size) {
        const part = chunk.subarray(0, Math.min(chunk.length, size - sent));
        sent += part.length;
        if (!socket.write(part)) return void socket.once('drain', pump);
      }
      socket.write('GET /next HTTP/1.1\r\nHost: app.test\r\n\r\n');
      resolve();
    };
    pump();
    setTimeout(resolve, 3000);
  });
  const answered = await new Promise<boolean>((resolve) => {
    const started = Date.now();
    const poll = setInterval(() => {
      if (response.includes('next-answered')) { clearInterval(poll); resolve(true); }
      else if (Date.now() - started > 3000) { clearInterval(poll); resolve(false); }
    }, 10);
  });
  // Read once the GET is answered, or the wait is over: everything before the GET has been read by then.
  const read = peer?.bytesRead ?? 0;
  socket.destroy();
  return { read, answered };
}

describe.each([
  ['Express 4', express4 as any],
  ['Express 5', express5 as any],
])('a body past the cap that the application does not read, on %s', (_name, express) => {
  const big = 3 * 1024 * 1024;
  const app = (guard: any, status: number) => {
    const instance = express();
    if (guard) instance.use(guard);
    instance.get('/next', (_req: any, res: any) => res.end('next-answered'));
    instance.post('/', (_req: any, res: any) => res.status(status).end('done'));
    return instance;
  };

  it.each([
    ['protection.node()', async () => (await createProtection({ rules, mode: 'block' })).node()],
    ['createNodeMiddleware', async () => createNodeMiddleware(rules)],
  ])('is read off after the response, so %s leaves the connection free for the next request', async (_label, make) => {
    const { answered } = await postThenGet(app(await make(), 200), big);
    expect(answered).toBe(true);
  });

  it('is read off as Node reads it off without the guard, after an early refusal', async () => {
    // Node reads off what is left of a request whose response is sent, whatever its length; the guard
    // does the same, no more.
    const huge = 50 * 1024 * 1024;
    const without = await postThenGet(app(null, 401), huge);
    const withGuard = await postThenGet(app((await createProtection({ rules, mode: 'block' })).node(), 401), huge);
    expect(withGuard.answered).toBe(without.answered);
    expect(withGuard.read).toBe(without.read);
  });
});
