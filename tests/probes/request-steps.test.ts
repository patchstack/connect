import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { stat } from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { runInThisContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { transformProbes } from '../../src/probes/transform.js';
import { installNodeServerSeam } from '../../src/probes/next-server.js';
import { activateProbeRules, configureProbes } from '../../src/protect/probes/runtime.js';
import { resetProbeGlobals } from './helpers.js';

// Routes a framework runs from a callback: behind express.static, a session store or a database-backed
// login, with no guard middleware in the application (its line was dropped, or the probes start by
// themselves). The framework still catches what a handler throws there, so a block answers 403.
const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

function loadLib(): any {
  const dir = '/app/node_modules/lib';
  const out = transformProbes('exports.parse = function parse(s) { return String(s); };', { file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}
const rule = { id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' };

// One connection made at startup and shared by all requests: its answers carry no request's context.
const connection = new EventEmitter();
const waiting: (() => void)[] = [];
connection.on('answer', () => waiting.shift()?.());
const callbacks: Record<string, (next: () => void) => void> = {
  fs: (next) => stat(here, () => next()),
  timer: (next) => setTimeout(next, 1),
  database: (next) => { waiting.push(next); },
};

let lib: any;
let events: any[];
let server: http.Server | undefined;
let answers: NodeJS.Timeout;

beforeAll(() => {
  expect(installNodeServerSeam()).toBe(true);
});
beforeEach(() => {
  resetProbeGlobals();
  events = [];
  configureProbes({ report: (event: any) => events.push(event) });
  lib = loadLib();
  answers = setInterval(() => connection.emit('answer'), 1);
});
afterEach(async () => {
  clearInterval(answers);
  if (server) await new Promise((resolve) => server!.close(resolve));
  server = undefined;
});

async function serve(handler: http.RequestListener) {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000), headers: { connection: 'close' } });
    return { status: res.status, body: await res.text() };
  };
}
const input = (req: any) => lib.parse(String(req.query.q ?? ''));

describe.each(['express', 'express4'])('%s routes reached from a callback', (name) => {
  const express = require(name);
  const layerOf = () => {
    const router = express.Router();
    router.use(() => {});
    return Object.getPrototypeOf(router.stack[0]);
  };
  const method = name === 'express' ? 'handleRequest' : 'handle_request';

  it('leaves the router alone while no rule can block', async () => {
    const before = layerOf()[method];
    activateProbeRules([{ ...rule, mode: 'monitor' }] as never);
    const app = express();
    app.get('/', (req: any, res: any) => res.send(input(req)));
    const get = await serve(app);
    expect(await get('/?q=too-long')).toEqual({ status: 200, body: 'too-long' });
    expect(layerOf()[method]).toBe(before);
  });

  it('answers 403 behind express.static and callback middleware: routes, nested routers, params, error handlers', async () => {
    activateProbeRules([rule] as never);
    const app = express();
    const routes = (router: any) => {
      router.param('id', (req: any, _res: any, next: any) => { input(req); next(); });
      router.get('/sync', (req: any, res: any) => res.send(input(req)));
      router.get('/async', async (req: any, res: any) => { res.send(input(req)); });
      router.get('/late', async (req: any, res: any) => { await null; res.send(input(req)); });
      router.get('/param/:id', (_req: any, res: any) => res.send('ok'));
      router.get('/error', () => { throw new Error('boom'); });
      return router;
    };
    app.use('/static', routes(express.Router().use(express.static(here))));
    for (const [key, call] of Object.entries(callbacks)) {
      const nested = express.Router().use((_q: any, _s: any, next: any) => call(next));
      app.use(`/${key}`, routes(express.Router().use((_q: any, _s: any, next: any) => call(next)).use('/nested', routes(nested))));
    }
    const onlyBoom = (error: any, req: any, res: any, next: any) => (error.message === 'boom' ? res.send(input(req)) : next(error));
    app.use(onlyBoom);
    const get = await serve(app);
    // The first request too: nothing before it has shown the seam this application.
    expect((await get('/static/sync?q=too-long')).status).toBe(403);
    for (const base of ['/static', '/fs', '/timer', '/database', '/fs/nested', '/timer/nested', '/database/nested']) {
      for (const path of ['sync', 'async', 'param/1', 'error', 'late']) {
        // Express 4's `late` rests on the process's rejection listeners, and this test runner has its own.
        if (path === 'late' && name === 'express4') continue;
        expect(await get(`${base}/${path}?q=ok`), `${base}/${path}`).toEqual({ status: 200, body: 'ok' });
        expect((await get(`${base}/${path}?q=too-long`)).status, `${base}/${path}`).toBe(403);
      }
    }
    expect(events.every((event) => event.blocked)).toBe(true);
  });

  it('hands the application\'s error handlers what they saw before, once', async () => {
    activateProbeRules([rule] as never);
    const app = express();
    const seen: string[] = [];
    function route(req: any, res: any) {
      if (req.query.fail) throw new Error('route failure');
      res.send(input(req));
    }
    app.use((_q: any, _s: any, next: any) => setTimeout(next, 1));
    app.get('/', route);
    app.use((error: any, _req: any, res: any, _next: any) => { seen.push(error.message); res.status(500).send('error page'); });
    const get = await serve(app);
    expect((await get('/?q=too-long')).status).toBe(403);
    expect(await get('/?fail=1')).toEqual({ status: 500, body: 'error page' });
    expect(seen).toEqual(['Blocked by Patchstack', 'route failure']);
    const stack = (app._router ?? app.router).stack;
    expect(stack.find((layer: any) => layer.route).route.stack[0].handle).toBe(route);
  });

  it('only reports in a callback the route started, with its request', async () => {
    activateProbeRules([rule] as never);
    const app = express();
    app.get('/', (req: any, res: any) => stat(here, () => res.send(input(req))));
    const get = await serve(app);
    expect(await get('/?q=too-long')).toEqual({ status: 200, body: 'too-long' });
    expect(events).toMatchObject([{ blocked: false, outsideRequest: true, request: { method: 'GET', path: '/' } }]);
  });
});

describe('Fastify handlers reached from a callback hook', () => {
  it('answers 403 in the handler, only reports in a hook, and stops listening with the rule', async () => {
    const started = channel('tracing:fastify.request.handler:start');
    activateProbeRules([rule] as never);
    const app = require('fastify')();
    app.addHook('onRequest', (request: any, _reply: any, done: any) => callbacks[request.query.via]!(done));
    app.get('/sync', (request: any, reply: any) => { reply.send(input(request)); });
    app.get('/returned', async (request: any) => input(request));
    app.get('/hook', { preHandler: (request: any, _reply: any, done: any) => { input(request); done(); } }, (_request: any, reply: any) => { reply.send('ok'); });
    await app.ready();
    const get = await serve(app.routing);
    for (const via of Object.keys(callbacks)) {
      for (const path of ['sync', 'returned']) {
        expect(await get(`/${path}?via=${via}&q=ok`), via).toEqual({ status: 200, body: 'ok' });
        expect((await get(`/${path}?via=${via}&q=too-long`)).status, via).toBe(403);
      }
      expect((await get(`/hook?via=${via}&q=too-long`)).status, via).toBe(200);
    }
    expect(started.hasSubscribers).toBe(true);
    activateProbeRules([]);
    expect((await get('/sync?via=timer&q=too-long')).status).toBe(200);
    expect(started.hasSubscribers).toBe(false);
  });
});

describe('Express 4 with an unhandledRejection listener that ends the process', () => {
  it('never reaches it: a block in an async handler is settled, and one after an await only reports', () => {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('./express4-rejections.mjs', import.meta.url))], { encoding: 'utf8', timeout: 20_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout.trim().split('\n').pop()!)).toEqual({ first: 200, sync: 403, async: 403, late: 200, others: ['route failure'] });
  });
});
