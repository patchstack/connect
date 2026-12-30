import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as http from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { runInThisContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { transformProbes } from '../../src/probes/transform.js';
import { installNodeServerSeam } from '../../src/probes/next-server.js';
import { activateProbeRules, configureProbes, probeStatus } from '../../src/protect/probes/runtime.js';
import { resetProbeGlobals } from './helpers.js';

// The framework-neutral Node server seam. Each server below stands for a place a framework runs code for
// a request where nothing catches what it throws: Fastify's router and content-type lookup (synchronously
// in the `request` event), ws's `upgrade` listener, and a body parser's `data`/`end` listeners (body-parser,
// busboy). With the seam a probe block there answers 403 and the server keeps running.
function load(source: string): any {
  const dir = '/app/node_modules/lib';
  const out = transformProbes(source, { file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

const rule = (scope?: 'caller') => ({
  id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 },
  action: 'block', mode: 'block', ...(scope ? { scope } : {}),
});

let lib: any;
let server: http.Server;
let shared: Writable;
let sharedSeen: () => void;
let port: number;

function send(method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, path, method, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function upgrade(path: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n`);
    });
    let text = '';
    socket.on('data', (c) => (text += c));
    socket.on('close', () => resolve(text));
    socket.on('error', () => resolve(text));
  });
}

describe('Node server seam', () => {
  beforeAll(() => {
    expect(installNodeServerSeam()).toBe(true);
  });

  beforeEach(async () => {
    resetProbeGlobals();
    configureProbes({ report: () => {} });
    lib = load('exports.parse = function parse(s) { return String(s); };');
    // It hands each chunk on in a tick of its own, as a parser that buffers does.
    shared = new Writable({
      write(chunk, _encoding, done) {
        done();
        process.nextTick(() => shared.emit('chunk', String(chunk)));
      },
    });
    shared.on('chunk', (chunk: string) => {
      sharedSeen?.();
      lib.parse(chunk);
    });
    server = http.createServer((req, res) => {
      const input = new URL(req.url!, 'http://x').searchParams.get('q') ?? '';
      if (req.url!.startsWith('/route')) {
        // A router that runs before any handler and catches nothing.
        lib.parse(input);
        res.end('routed');
        return;
      }
      if (req.url!.startsWith('/piped')) {
        // A parser the request is piped into (busboy, under multer and express-fileupload): its
        // listeners run in `finish` or `close`, which the stream emits in a tick of its own.
        let body = '';
        const event = req.url!.includes('close') ? 'close' : 'finish';
        const sink = new Writable({ write(chunk, _encoding, done) { body += chunk; done(); } });
        sink.on(event, () => res.end(`parsed ${lib.parse(body)}`));
        req.pipe(sink);
        return;
      }
      if (req.url!.startsWith('/shared')) {
        // One stream for every request (a logger, a shared parser): bound to none of them.
        req.pipe(shared, { end: false });
        req.on('end', () => setTimeout(() => res.end('done'), 20));
        return;
      }
      if (req.url!.startsWith('/deferred')) {
        // busboy 0.x: its own `emit` defers `finish` until the parts are read, then emits it in a tick.
        const boy: any = new Writable({ write(chunk, _encoding, done) { boy.body += chunk; done(); } });
        boy.body = '';
        boy.done = false;
        const writableEmit = Writable.prototype.emit;
        boy.emit = undefined;
        delete boy.emit;
        Object.setPrototypeOf(boy, Object.create(Writable.prototype, {
          emit: { value(this: any, type: string, ...args: unknown[]) {
            if (type === 'finish' && !this.done) {
              process.nextTick(() => { this.done = true; this.emit('finish'); });
              return false;
            }
            return writableEmit.call(this, type, ...args);
          } },
        }));
        boy.on('finish', () => res.end(`parsed ${lib.parse(boy.body)}`));
        req.pipe(boy);
        return;
      }
      // A body parser: the body is parsed in the stream's `end` listener, which nothing catches.
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => res.end(`parsed ${lib.parse(body)}`));
    });
    server.on('upgrade', (req, socket) => {
      // An upgrade listener (ws) reads the request synchronously.
      lib.parse(new URL(req.url!, 'http://x').searchParams.get('q') ?? '');
      socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    activateProbeRules([rule()]);
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('answers 403 for a block in routing, and the server keeps serving', async () => {
    expect(await send('GET', '/route?q=ok')).toEqual({ status: 200, body: 'routed' });
    expect((await send('GET', '/route?q=too-long')).status).toBe(403);
    expect(await send('GET', '/route?q=ok')).toEqual({ status: 200, body: 'routed' });
  });

  it('runs the request body events inside the request, so a body parser blocks with 403', async () => {
    expect(await send('POST', '/body', 'ok')).toEqual({ status: 200, body: 'parsed ok' });
    const blocked = await send('POST', '/body', 'x'.repeat(64 * 1024));
    expect(blocked.status).toBe(403);
    expect(await send('POST', '/body', 'fine')).toEqual({ status: 200, body: 'parsed fine' });
    expect(probeStatus()!.stats.blocked).toBe(1);
  });

  it('runs the events of a stream the request is piped into inside the request: finish, close, and a deferred finish', async () => {
    for (const path of ['/piped', '/piped-close', '/deferred']) {
      expect(await send('POST', path, 'ok'), path).toEqual({ status: 200, body: 'parsed ok' });
      expect((await send('POST', path, 'x'.repeat(64 * 1024))).status, path).toBe(403);
      expect(await send('POST', path, 'fine'), path).toEqual({ status: 200, body: 'parsed fine' });
    }
    expect(probeStatus()!.stats.blocked).toBe(3);
  });

  it('binds a stream that several requests pipe into to none of them: a block answers the request that sent it', async () => {
    // Request 1 pipes into the shared stream and stays open.
    const seen = new Promise<void>((resolve) => (sharedSeen = resolve));
    let first!: http.ClientRequest;
    const firstDone = new Promise<{ status: number; body: string }>((resolve, reject) => {
      first = http.request({ port, path: '/shared', method: 'POST', agent: false }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: text }));
      });
      first.on('error', reject);
      first.write('ok');
    });
    await seen;
    sharedSeen = () => {};
    // Request 2 sends what the rule would block through the same stream. The event is no single
    // request's: it is reported, and never answered on request 1, which is still open.
    expect((await send('POST', '/shared', 'x'.repeat(64 * 1024))).status).toBe(200);
    first.end('ok');
    expect(await firstDone).toEqual({ status: 200, body: 'done' });
    expect(probeStatus()!.stats.blocked).toBe(0);
  });

  it('passes every other server event on with its own arguments, and other errors unchanged', async () => {
    const seen: number[] = [];
    server.on('custom', (...args: unknown[]) => seen.push(args.length));
    server.emit('custom');
    server.emit('custom', 1);
    expect(seen).toEqual([0, 1]);
    const plain = http.createServer(() => {
      throw new Error('handler failure');
    });
    expect(() => plain.emit('request', { url: '/', method: 'GET' }, { on() {} })).toThrow('handler failure');
  });

  it('answers a blocked upgrade on its socket', async () => {
    expect(await upgrade('/ws?q=ok')).toMatch(/^HTTP\/1\.1 101/);
    expect(await upgrade('/ws?q=too-long')).toMatch(/^HTTP\/1\.1 403/);
    expect(await upgrade('/ws?q=ok')).toMatch(/^HTTP\/1\.1 101/);
  });
});

// A block nothing catches must never end the process, whatever the rule says about its caller. Run in a
// child process: the test runner itself listens for uncaught exceptions.
describe('a block nothing catches', () => {
  const script = fileURLToPath(new URL('./uncaught-block.mjs', import.meta.url));

  it('is contained and reported, with no seam and outside any request', () => {
    const run = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 });
    expect(run.status, run.stderr).toBe(0);
    const result = JSON.parse(run.stdout.trim().split('\n').pop()!);
    expect(result).toMatchObject({ alive: true, contained: 2, timerBlocked: true, otherErrorEndsProcess: true });
    expect(result.errors.join(' ')).toMatch(/did not handle the error/);
    // Where no request was answered, it is said on stderr whatever handles errors.
    expect(run.stderr).toMatch(/probe rule R1 blocked a call outside any request/);
  });
});
