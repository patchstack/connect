import { describe, it, expect } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformProbes } from '../../src/probes/transform.js';
import { bundleForNode, repoRoot, scratchDir } from './helpers.js';

// A blocking probe rule must never stop the process: whatever the shape of the code around the probed
// call, a block either reaches something that answers the request, or the call is reported and goes on.
// Each scenario runs in a child process, so a crash shows as an exit code rather than ending the test run.

const LIB = transformProbes('exports.parse = function parse(s) { return s; };', {
  file: '/app/node_modules/lib/index.js',
  package: { name: 'lib', version: '1.0.0', dir: '/app/node_modules/lib' },
  prelude: 'inline',
  trivialFunctions: true,
})!.code;

const SCRIPT = `
import { EventEmitter } from 'node:events';
// STAND_IN: an async_hooks stand-in that tells no callback apart (a new resource per call, as unenv's), so
// the runtime has no resource tracking, as on Bun and Deno.
if (process.env.STAND_IN) {
  const real = process.getBuiltinModule;
  process.getBuiltinModule = (id) => (id === 'node:async_hooks' ? { ...real.call(process, id), executionAsyncResource: () => ({}) } : real.call(process, id));
}
const { createProtection } = await import(${JSON.stringify('RUNTIME')});
const lib = (await import('./lib.cjs')).default;
const protection = await createProtection({
  rules: { firewall: [], probes: [{ id: 'P1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' },
    check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: process.env.MONITOR_ONLY ? 'monitor' : 'block' }] },
  mode: 'block', probes: { onProbe: (e) => events.push([e.blocked, e.outsideRequest === true]) },
});
const events = [];
const later = (ms) => new Promise((r) => setTimeout(r, ms));
function response() {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, headersSent: false, writableEnded: false, body: null,
    setHeader() {}, status(c) { res.statusCode = c; return res; }, json(b) { return res.end(JSON.stringify(b)); },
    end(b) { if (res.writableEnded) return res; res.body = b ?? null; res.headersSent = true; res.writableEnded = true; res.emit('finish'); return res; } });
  return res;
}
const request = () => ({ method: 'GET', url: '/x', originalUrl: '/x', headers: {}, query: {}, body: {}, socket: {} });
// The way Express 4 runs a handler: a synchronous throw goes to next(err); a returned promise is ignored.
const express4 = (handler) => (req, res) => protection.express()(req, res, () => {
  try { handler(req, res); } catch (err) { res.status(err.status ?? 500).end('error handler'); }
});
const scenarios = {
  async asyncRoute(res) { express4(async (req, res) => { lib.parse('too long'); res.end('ran'); })(request(), res); },
  async asyncRouteAfterAwait(res) { express4(async (req, res) => { await later(1); lib.parse('too long'); res.end('ran'); })(request(), res); },
  async asyncListener(res) { express4((req, res) => { const e = new EventEmitter(); e.on('go', async () => { lib.parse('too long'); }); e.emit('go'); res.end('ran'); })(request(), res); },
  async laterListener(res) { express4((req, res) => { const e = new EventEmitter(); e.on('go', async () => { await later(1); lib.parse('too long'); }); setTimeout(() => e.emit('go'), 1); setTimeout(() => res.end('ran'), 20); })(request(), res); },
  async fireAndForget(res) { express4((req, res) => { Promise.resolve().then(() => lib.parse('too long')); setTimeout(() => res.end('ran'), 20); })(request(), res); },
  async timer(res) { express4((req, res) => { setTimeout(() => lib.parse('too long'), 1); setTimeout(() => res.end('ran'), 20); })(request(), res); },
  // A function host's own listener ends the process, whether it was there before the first block or came after.
  async hostListener(res) {
    const listen = () => process.prependListener('unhandledRejection', (error) => process.exit(error.message === 'own error' ? 77 : 128));
    const block = async () => { const r = response(); express4(async (req, out) => { void (async () => { await later(1); lib.parse('too long'); })(); await later(20); out.end('ran'); })(request(), r); await later(40); return r.statusCode; };
    if (!process.env.LATE) listen();
    const statuses = [await block()];
    if (process.env.LATE) listen();
    statuses.push(await block());
    res.body = statuses;
    if (process.env.OWN_ERROR) { void Promise.reject(new Error('own error')); await later(20); }
  },
  async syncRoute(res) { express4((req, res) => { lib.parse('too long'); res.end('ran'); })(request(), res); },
  async listeners(res) { express4((req, res) => { res.end(String(res.listenerCount('close'))); })(request(), res); },
  async plainNode(res) { protection.node({ inspectBody: false })(request(), res, () => { lib.parse('too long'); res.end('ran'); }); },
  // fetch(handler), as Deno.serve and Bun.serve take it: the wrapper awaits the handler and answers with what it returns.
  async fetchAfterAwait(res) { await answer(res, async (req) => { await req.text(); return new Response(lib.parse('too long')); }); },
  async fetchCaught(res) { await answer(res, async (req) => { const body = await req.text(); try { return new Response(lib.parse(body + 'too long')); } catch { return new Response('bad', { status: 400 }); } }); },
  async fetchTimer(res) { await answer(res, async () => { setTimeout(() => lib.parse('too long'), 1); await later(20); return new Response('ran'); }); },
  async fetchAfterResponse(res) { await answer(res, async () => { setTimeout(() => lib.parse('too long'), 10); return new Response('ran'); }); },
  // Requests whose handlers threw or rejected are closed: a later request is again the only one open.
  async fetchAfterThrows(res) {
    const f = protection.fetch(() => { throw new Error('sync'); });
    const g = protection.fetch(async () => { await later(1); throw new Error('async'); });
    await f(new Request('http://app.test/x')).catch(() => {});
    await g(new Request('http://app.test/x')).catch(() => {});
    await answer(res, async (req) => { await req.text(); return new Response(lib.parse('too long')); });
  },
  // An application listener for errors that escape: a throw after an await could reach it, so the call reports.
  async fetchRejectionListener(res) { process.on('unhandledRejection', () => {}); await answer(res, async (req) => { await req.text(); return new Response(lib.parse('too long')); }); },
  async fetchExceptionListener(res) { process.on('uncaughtException', () => {}); await answer(res, async (req) => { await req.text(); return new Response(lib.parse('too long')); }); },
  // Another request held open (a slow upload, a long poll) changes nothing for this one's blocks.
  async fetchBesideSlow(res) {
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = protection.fetch(async () => { await gate; return new Response('slow'); })(new Request('http://app.test/slow'));
    await later(5);
    await answer(res, async (req) => { await req.text(); return new Response(lib.parse('too long')); });
    release();
    await slow;
  },
  // A request whose client went away while its handler waits for ever no longer counts as open beside the
  // next, which is answered 403 though its handler catches the block.
  async fetchBesideAborted(res) {
    const aborted = new AbortController();
    protection.fetch(() => new Promise(() => {}))(new Request('http://app.test/slow', { signal: aborted.signal }));
    await later(5);
    aborted.abort();
    await answer(res, async (req) => { const body = await req.text(); try { return new Response(lib.parse(body + 'too long')); } catch { return new Response('bad', { status: 400 }); } });
  },
  // Overlapping requests and a batcher the first one creates: its interval runs in that request's context,
  // also for the input of the requests after it. The block reaches the request whose input it was, through
  // the batcher's promise; none hangs, and none is answered 403 for another's input.
  async fetchBatcher(res) {
    let batch = null;
    const enqueue = (s) => {
      if (batch === null) {
        batch = [];
        const interval = setInterval(() => { for (const job of batch.splice(0)) { try { job.resolve(lib.parse(job.s)); } catch (err) { job.reject(err); } } }, 5);
        setTimeout(() => clearInterval(interval), 400);
      }
      return new Promise((resolve, reject) => batch.push({ s, resolve, reject }));
    };
    const f = protection.fetch(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/a') { await enqueue('ok'); await later(150); return new Response('A'); }
      return new Response('B:' + await enqueue(url.searchParams.get('v')));
    });
    const settle = (p) => Promise.race([p.then(async (r) => r.status + ' ' + await r.text(), (err) => 'error ' + err?.code), later(1000).then(() => 'hung')]);
    const a = settle(f(new Request('http://app.test/a')));
    await later(20);
    const b = settle(f(new Request('http://app.test/b?v=too%20long')));
    const c = settle(f(new Request('http://app.test/b?v=ok')));
    res.body = await Promise.all([a, b, c]);
  },
};
async function answer(res, handler) {
  const response = await protection.fetch(handler)(new Request('http://app.test/x', { method: 'POST', body: 'a: 1' }));
  res.statusCode = response.status;
  res.body = await response.text();
}
const name = process.argv[2];
const res = response();
await scenarios[name](res);
await later(60);
console.log(JSON.stringify({ status: res.statusCode, body: res.body, events }));
`;

async function run(name: string, node: string | string[] = process.execPath, env: Record<string, string> = {}) {
  const { dir, remove } = scratchDir('request-safety');
  try {
    const runtime = await bundleForNode(join(repoRoot, 'src', 'protect', 'runtime.js'), 'protect-runtime-for-safety');
    writeFileSync(join(dir, 'lib.cjs'), LIB);
    writeFileSync(join(dir, 'main.mjs'), SCRIPT.replace('"RUNTIME"', JSON.stringify(runtime)));
    const [command, ...prefix] = Array.isArray(node) ? node : [node];
    const out = spawnSync(command!, [...prefix, join(dir, 'main.mjs'), name], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } });
    const last = out.stdout.trim().split('\n').pop() ?? '';
    return { code: out.status, result: last.startsWith('{') ? JSON.parse(last) : null, stderr: out.stderr };
  } finally {
    remove();
  }
}

describe('a blocking probe rule never stops the process', () => {
  it('answers 403 when the block is synchronous in the handler', async () => {
    for (const name of ['syncRoute', 'plainNode']) {
      const { code, result } = await run(name);
      expect({ name, code }).toEqual({ name, code: 0 });
      expect(result.status).toBe(403);
      expect(result.events).toEqual([[true, false]]);
    }
  });

  it('answers 403 for an Express 4 async route that blocks before its first await', async () => {
    const { code, result, stderr } = await run('asyncRoute');
    expect(code, stderr).toBe(0);
    expect(result.status).toBe(403);
    expect(result.body).not.toBe('ran');
  });

  for (const name of ['asyncRouteAfterAwait', 'asyncListener', 'laterListener', 'fireAndForget', 'timer']) {
    it(`keeps running for ${name}`, async () => {
      const { code, result, stderr } = await run(name);
      expect(code, stderr).toBe(0);
      expect(result).not.toBeNull();
      expect(result.events).toHaveLength(1);
    });
  }

  // Bun and Deno: async_hooks tells no callback apart, so only the wrapper's open request decides.
  it('blocks in an open fetch(handler) request after an await, and reports what runs after the response', async () => {
    for (const env of [{}, { STAND_IN: '1' }]) {
      for (const name of ['fetchAfterAwait', 'fetchCaught']) {
        const { code, result, stderr } = await run(name, process.execPath, env);
        expect({ name, env, code }, stderr).toEqual({ name, env, code: 0 });
        expect({ name, env, status: result.status, events: result.events }).toEqual({ name, env, status: 403, events: [[true, false]] });
      }
      const timer = await run('fetchTimer', process.execPath, env);
      expect(timer.code, timer.stderr).toBe(0);
      expect(timer.result.events).toHaveLength(1);
      const after = await run('fetchAfterResponse', process.execPath, env);
      expect(after.code, after.stderr).toBe(0);
      expect({ env, status: after.result.status, events: after.result.events }).toEqual({ env, status: 200, events: [[false, true]] });
    }
    // Where nothing tells callbacks apart, a timer that meets a block while the request is open is stopped
    // and contained, and the request is answered 403.
    const contained = await run('fetchTimer', process.execPath, { STAND_IN: '1' });
    expect({ status: contained.result.status, events: contained.result.events }).toEqual({ status: 403, events: [[true, false]] });
  });

  // A shared timer created by one request runs another's input in the first one's context. Node tells the
  // timer apart from the handler's chain, and reports. Where nothing tells callbacks apart, the block still
  // stops the call, and only the request whose input it was fails.
  it('answers each of overlapping fetch(handler) requests with its own response when a shared timer meets a block', async () => {
    const node = await run('fetchBatcher', process.execPath);
    expect(node.code, node.stderr).toBe(0);
    expect({ answers: node.result.body, events: node.result.events }).toEqual({ answers: ['200 A', '200 B:too long', '200 B:ok'], events: [[false, true]] });
    const { code, result, stderr } = await run('fetchBatcher', process.execPath, { STAND_IN: '1' });
    expect(code, stderr).toBe(0);
    expect({ answers: result.body.map((a: string) => a.slice(0, 9)), events: result.events }).toEqual({ answers: ['200 A', '403 {"err', '200 B:ok'], events: [[true, false]] });
  });

  it('blocks after an await in fetch(handler) while other requests are open, or were left by their clients', async () => {
    for (const name of ['fetchBesideSlow', 'fetchBesideAborted']) {
      const { code, result, stderr } = await run(name, process.execPath, { STAND_IN: '1' });
      expect({ name, code }, stderr).toEqual({ name, code: 0 });
      expect({ name, status: result.status, events: result.events }).toEqual({ name, status: 403, events: [[true, false]] });
    }
  });

  it('still blocks after an await once earlier fetch(handler) requests threw or rejected', async () => {
    const { code, result, stderr } = await run('fetchAfterThrows', process.execPath, { STAND_IN: '1' });
    expect(code, stderr).toBe(0);
    expect({ status: result.status, events: result.events }).toEqual({ status: 403, events: [[true, false]] });
  });

  it('reports a block after an await in fetch(handler) where the application listens for escaped errors', async () => {
    for (const name of ['fetchRejectionListener', 'fetchExceptionListener']) {
      const { code, result, stderr } = await run(name, process.execPath, { STAND_IN: '1' });
      expect({ name, code }, stderr).toEqual({ name, code: 0 });
      expect({ name, status: result.status, events: result.events }).toEqual({ name, status: 200, events: [[false, true]] });
    }
  });

  it.each([{}, { LATE: '1' }])('keeps a block nobody awaited from a host listener that ends the process, and only a block %o', async (env) => {
    const { code, result, stderr } = await run('hostListener', undefined, env);
    expect(code, stderr).toBe(0);
    // Before Node 24 this script, which calls the guard without a server, loses the request at the await: it reports.
    const status = Number(process.versions.node.split('.')[0]) >= 24 ? 403 : 200;
    expect(result.body).toEqual([status, status]);
    expect((await run('hostListener', undefined, { ...env, OWN_ERROR: '1' })).code).toBe(77);
  });

  it('runs a request without a request context or response listeners while no rule may block', async () => {
    const monitor = await run('listeners', process.execPath, { MONITOR_ONLY: '1' });
    expect(monitor.result.body).toBe('0');
    const blocking = await run('listeners');
    expect(blocking.result.body).not.toBe('0');
  });

  const bun = (() => {
    try {
      return execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  })();
  it.skipIf(bun === null)('keeps running under Bun when a timer the request started meets a block', async () => {
    for (const name of ['timer', 'laterListener']) {
      const { code, result, stderr } = await run(name, 'bun');
      expect({ name, code }, stderr).toEqual({ name, code: 0 });
      expect(result.events).toEqual([[false, true]]);
    }
  });

  // Deno's executionAsyncResource, like Bun's, gives one object everywhere. PS_TEST_DENO names a binary.
  const deno = (() => {
    const binary = process.env.PS_TEST_DENO || 'deno';
    try {
      execFileSync(binary, ['--version'], { encoding: 'utf8' });
      return binary;
    } catch {
      return null;
    }
  })();
  it.skipIf(deno === null)('keeps running under Deno when a timer the request started meets a block', async () => {
    for (const name of ['timer', 'laterListener']) {
      const { code, result, stderr } = await run(name, [deno!, 'run', '-A']);
      expect({ name, code }, stderr).toEqual({ name, code: 0 });
      expect(result.events).toEqual([[false, true]]);
    }
  });

  // In CI the job that installs both sets PS_REQUIRE_OTHER_RUNTIMES: a skip there would read as a pass.
  it.runIf(process.env.PS_REQUIRE_OTHER_RUNTIMES === '1')('has Bun and Deno to run under', () => {
    expect({ bun: bun !== null, deno: deno !== null }).toEqual({ bun: true, deno: true });
  });

  for (const [runtime, command] of [['Bun', bun === null ? null : ['bun']], ['Deno', deno === null ? null : [deno!, 'run', '-A']]] as const) {
    it.skipIf(command === null)(`blocks under ${runtime} in an open fetch(handler) request, and reports after the response`, async () => {
      for (const name of ['fetchAfterAwait', 'fetchCaught', 'fetchTimer']) {
        const { code, result, stderr } = await run(name, [...command!]);
        expect({ name, code }, stderr).toEqual({ name, code: 0 });
        expect({ name, status: result.status, events: result.events }).toEqual({ name, status: 403, events: [[true, false]] });
      }
      const after = await run('fetchAfterResponse', [...command!]);
      expect(after.code, after.stderr).toBe(0);
      expect({ status: after.result.status, events: after.result.events }).toEqual({ status: 200, events: [[false, true]] });
    });

    it.skipIf(command === null)(`answers overlapping fetch(handler) requests under ${runtime} each with its own response, blocks beside open ones, and reports where the application listens for escaped errors`, async () => {
      const batcher = await run('fetchBatcher', [...command!]);
      expect(batcher.code, batcher.stderr).toBe(0);
      expect({ answers: batcher.result.body.map((a: string) => a.slice(0, 9)), events: batcher.result.events }).toEqual({ answers: ['200 A', '403 {"err', '200 B:ok'], events: [[true, false]] });
      for (const name of ['fetchBesideSlow', 'fetchBesideAborted']) {
        const { code, result, stderr } = await run(name, [...command!]);
        expect({ name, code }, stderr).toEqual({ name, code: 0 });
        expect({ name, status: result.status, events: result.events }).toEqual({ name, status: 403, events: [[true, false]] });
      }
      for (const name of ['fetchRejectionListener', 'fetchExceptionListener']) {
        const { code, result, stderr } = await run(name, [...command!]);
        expect({ name, code }, stderr).toEqual({ name, code: 0 });
        expect({ name, status: result.status, events: result.events }).toEqual({ name, status: 200, events: [[false, true]] });
      }
    });
  }
}, 120_000);
