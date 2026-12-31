import { describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { createProtection } from '../../src/protect/runtime.js';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, probeStatus, ProbeBlockedError } from '../../src/protect/probes/runtime.js';
import { endStartupProbes, linkedProbeOwners, linkProbes, PROBE_DETECTION_INTERVAL_MS, probeCoverage, startProbeRules } from '../../src/protect/probes/link.js';
import { normalizeBundle } from '../../src/protect/rules/source.js';
import { PROBE_CONTRACT } from '../../src/protect/probes/probe-contract.js';
import { probeRuleProblem } from '../../src/protect/probes/rules.js';
import { resetProbeGlobals } from './helpers.js';

function loadLib(): { parse(s: string): string } {
  const out = transformProbes('exports.parse = function parse(s) { return s; };', {
    file: '/app/node_modules/lib/index.js',
    package: { name: 'lib', version: '1.0.0', dir: '/app/node_modules/lib' },
    prelude: 'inline',
    trivialFunctions: true,
  })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

/** The self-test's canary as an app that instruments its dependencies carries it. */
function loadCanary(): void {
  const out = transformProbes('exports.patchstackProbeCanary = function patchstackProbeCanary(v) { return v; };', {
    file: '/app/node_modules/@patchstack/connect/dist/probe-canary.cjs',
    package: { name: '@patchstack/connect', version: '0.6.1', dir: '/app/node_modules/@patchstack/connect' },
    prelude: 'inline',
    trivialFunctions: true,
  })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
}

const probeRule = {
  id: 'P1',
  kind: 'probe',
  probe: { package: 'lib', function: 'exports.parse' },
  check: { on: 'arg:0', type: 'maxLength', value: 5 },
  action: 'block',
  mode: 'block',
};

/** Calls `fn` the way an application route would: inside the protection's fetch wrapper. */
const inRequest = (protection: any, fn: () => unknown) =>
  protection.fetch(async () => new Response(String(fn())))(new Request('https://app.test/upload?x=1', { method: 'POST' }));

describe('probe rules delivered with the rule bundle', () => {
  beforeEach(() => {
    resetProbeGlobals();
    configureProbes({ report: () => {} });
  });

  it('are ignored with probes switched off, and where no instrumented code has loaded', async () => {
    const before = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    expect(before.probeStatus()).toBeNull();
    await before.stop();
    const lib = loadLib();
    const off = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: false });
    expect(await (await inRequest(off, () => lib.parse('too long'))).text()).toBe('too long');
    await off.stop();
  });

  it('say once in the log that probe rules are active, and nothing where nothing is instrumented', async () => {
    const announced = Symbol.for('@patchstack/connect.probesAnnounced');
    delete (globalThis as any)[announced];
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      // The probe self-test says its result once per process, whatever is instrumented.
      const others = () => info.mock.calls.filter(([line]) => !String(line).startsWith('[patchstack] probe self-test: '));
      const none = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
      await none.stop();
      expect(others()).toEqual([]);
      loadLib();
      const first = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
      await first.stop();
      const again = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
      await again.stop();
      expect(others()).toEqual([['[patchstack] probe rules active (1 instrumented module)']]);
      expect(info.mock.calls.filter(([line]) => String(line).startsWith('[patchstack] probe self-test: '))).toHaveLength(1);
    } finally {
      info.mockRestore();
      delete (globalThis as any)[announced];
    }
  });

  it('apply by default where instrumented code has loaded, once per process', async () => {
    const lib = loadLib();
    const first = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    expect((await inRequest(first, () => lib.parse('too long'))).status).toBe(403);
    // A second guard in the same process leaves probe rules to the first, so none runs twice.
    const second = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    expect(second.probeStatus()).toBeNull();
    await second.stop();
    // Also from another copy of the runtime, as a second bundle in the same process carries one.
    const copy = await import('../../src/protect/runtime.js?copy' as string);
    expect(copy.createProtection).not.toBe(createProtection);
    const third = await copy.createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    expect(third.probeStatus()).toBeNull();
    await third.stop();
    await first.stop();
  });

  it('are not read at all without probes: no validation and no rejections', () => {
    const rejected: unknown[] = [];
    const bundle = { firewall: [], probes: [{ id: 'bad' }] };
    const off = normalizeBundle(bundle, { onRuleRejected: (r: unknown) => rejected.push(r) });
    expect(off).not.toHaveProperty('probes');
    expect(rejected).toEqual([]);
    const on = normalizeBundle(bundle, { probes: true, onRuleRejected: (r: unknown) => rejected.push(r) });
    expect(on.probes).toEqual([]);
    expect(rejected).toHaveLength(1);
  });

  it('activate in block mode, block inside a request with a 403, and report what they saw', async () => {
    const events: any[] = [];
    const lib = loadLib();
    const protection = await createProtection({
      rules: { firewall: [], probes: [probeRule] },
      mode: 'block',
      probes: { onProbe: (event) => events.push(event) },
    });
    expect(protection.probeStatus()?.rules).toEqual([expect.objectContaining({ id: 'P1', probes: 1 })]);
    const response = await inRequest(protection, () => lib.parse('too long'));
    expect(response.status).toBe(403);
    expect(await response.text()).not.toMatch(/lib|P1|parse/);
    expect(events).toEqual([expect.objectContaining({ ruleId: 'P1', blocked: true, request: { method: 'POST', path: '/upload' } })]);
    expect(events[0]).not.toHaveProperty('owner');
    await protection.stop();
  });

  it('only report outside a request, where a throw would reach no handler', async () => {
    const events: any[] = [];
    const lib = loadLib();
    const protection = await createProtection({
      rules: { firewall: [], probes: [probeRule] },
      mode: 'block',
      probes: { onProbe: (event) => events.push(event) },
    });
    expect(lib.parse('too long')).toBe('too long');
    expect(events).toEqual([expect.objectContaining({ ruleId: 'P1', blocked: false, outsideRequest: true })]);
    await protection.stop();
  });

  it('block in the async chain of the handler, and only report from callbacks a throw would not reach', async () => {
    const events: any[] = [];
    const lib = loadLib();
    const protection = await createProtection({
      rules: { firewall: [], probes: [probeRule] },
      mode: 'block',
      probes: { onProbe: (event) => events.push(event) },
    });
    // Stopped even when an assertion fails, so the tests after this one do not find its probes linked.
    onTestFinished(() => protection.stop());
    // After an await: a promise continuation, whose rejection reaches the handler.
    const awaited = protection.fetch(async () => {
      await new Promise((r) => setTimeout(r, 1));
      return new Response(String(lib.parse('too long')));
    });
    expect((await awaited(new Request('https://app.test/a'))).status).toBe(403);
    // The same, resumed while other timers due with it run (on a loaded server, most continuations).
    const batched = protection.fetch(async () => {
      const due = new Promise((r) => setTimeout(r, 1));
      setTimeout(() => {}, 1);
      await due;
      return new Response(String(lib.parse('too long')));
    });
    expect((await batched(new Request('https://app.test/a2'))).status).toBe(403);

    // A timer set up in the request, firing while it is still open: nothing would catch the throw there.
    let fromTimer: unknown = 'not run';
    const timer = protection.fetch(async () => {
      await new Promise<void>((resolve) => setTimeout(() => {
        try {
          fromTimer = lib.parse('too long');
        } catch (error) {
          fromTimer = error;
        }
        resolve();
      }, 1));
      return new Response('ok');
    });
    expect((await timer(new Request('https://app.test/b'))).status).toBe(200);
    expect(fromTimer).toBe('too long');

    // Work the handler left running after it answered: the request is over.
    let later: Promise<unknown> = Promise.resolve();
    const detached = protection.fetch(async () => {
      later = new Promise((r) => setTimeout(r, 5)).then(() => lib.parse('too long'));
      return new Response('ok');
    });
    expect((await detached(new Request('https://app.test/c'))).status).toBe(200);
    expect(await later).toBe('too long');

    expect(events.map((e) => [e.blocked, e.outsideRequest === true, e.request?.path])).toEqual([
      [true, false, '/a'],
      [true, false, '/a2'],
      [false, true, '/b'],
      [false, true, '/c'],
    ]);
  });

  it('stop blocking once a Node response has ended', async () => {
    const lib = loadLib();
    const protection = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: true });
    const { EventEmitter } = await import('node:events');
    const res = Object.assign(new EventEmitter(), { status: () => res, json: () => res, setHeader() {}, end() {}, writableEnded: false }) as any;
    const req = { method: 'POST', url: '/x', originalUrl: '/x', headers: {}, query: {}, body: {}, socket: {} } as any;
    let during: unknown;
    let after: unknown;
    protection.express()(req, res, () => {
      try {
        lib.parse('too long');
      } catch (error) {
        during = error;
      }
      Promise.resolve().then(() => {
        res.emit('finish');
        after = lib.parse('too long');
      });
    });
    await vi.waitFor(() => expect(after).toBe('too long'));
    expect(during).toBeInstanceOf(ProbeBlockedError);
    await protection.stop();
  });

  // A stand-in (unenv's) tells no callback apart from another: where an uncaught error ends the process
  // and the process has error listeners of its own (the test runner's, here), a block in a promise
  // continuation it cannot place reports only, and the request is answered. Without such listeners the
  // wrapper's open request takes the throw (request-safety.test.ts).
  it('report rather than throw in a fetch handler where async_hooks is a stand-in that makes a new resource per call', async () => {
    const real = process.getBuiltinModule;
    process.getBuiltinModule = ((id: string) =>
      id === 'node:async_hooks' ? { ...real.call(process, id), executionAsyncResource: () => Object.create(null) } : real.call(process, id)) as typeof real;
    try {
      resetProbeGlobals();
      const lib = loadLib();
      const protection = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: true });
      const handler = protection.fetch(async () => {
        await new Promise((r) => setTimeout(r, 1));
        return new Response(lib.parse('too long'));
      });
      try {
        expect((await handler(new Request('http://x/a'))).status).toBe(200);
        expect(probeStatus()!.stats).toMatchObject({ violations: 1, blocked: 0, notBlockedOutsideRequest: 1 });
      } finally {
        await protection.stop();
      }
    } finally {
      process.getBuiltinModule = real;
    }
  });

  it('block inside express and node middleware chains', async () => {
    const lib = loadLib();
    const protection = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: true });
    const middleware = protection.express();
    const req = { method: 'POST', url: '/x', originalUrl: '/x', headers: {}, query: {}, body: {}, socket: {} } as any;
    const res = { status: () => res, json: () => res, type: () => res, send: () => res, setHeader() {}, end() {} } as any;
    let thrown: unknown;
    middleware(req, res, () => {
      try {
        lib.parse('too long');
      } catch (error) {
        thrown = error;
      }
    });
    await vi.waitFor(() => expect(thrown).toBeInstanceOf(ProbeBlockedError));
    await protection.stop();
  });

  it('answer 403 where the framework catches the block and renders a page of its own', async () => {
    const lib = loadLib();
    const protection: any = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: true });
    // A framework's error handling (Hono, SvelteKit, Astro): the route's error becomes a 500 page.
    const catching = () => {
      try {
        return new Response(lib.parse('too long'));
      } catch {
        return new Response('error page', { status: 500 });
      }
    };
    const request = () => new Request('https://app.test/x', { method: 'POST' });
    const viaFetch = await protection.fetch(async () => catching())(request());
    expect(viaFetch.status).toBe(403);
    // `probeRequest` is what the fetch-style middleware templates wrap `next()` / `resolve(event)` in.
    const viaNext = await protection.probeRequest(request(), async () => catching());
    expect(viaNext.status).toBe(403);
    expect(viaNext.headers.get('cache-control')).toBe('no-store');
    const passed = await protection.probeRequest(request(), async () => new Response(lib.parse('ok')));
    expect(await passed.text()).toBe('ok');
    await protection.stop();
  });

  it.each([
    ['its request context', true],
    ['the execution context the screen was given', false],
  ])('hand the report of a block in a route to the host through %s, which the 403 does not wait for', async (_name, global) => {
    const lib = loadLib();
    const context = Symbol.for('@vercel/request-context');
    const kept: Promise<unknown>[] = [];
    const ctx = { waitUntil: (work: Promise<unknown>) => { kept.push(work); } };
    if (global) (globalThis as any)[context] = { get: () => ctx };
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).endsWith('/token')) return Response.json({ access_token: 't', expires_in: 3600 });
      if (!String(url).includes('/detections')) return Response.json({ firewall: [], probes: [probeRule] });
      await released;
      return Response.json({});
    });
    try {
      const protection: any = await createProtection({ siteUuid: '11111111-1111-4111-8111-111111111111', pulseAuth: '1-synthetic', mode: 'block', probes: true, cache: false, reportManifest: false, fetchImpl, ruleFetchImpl: fetchImpl, onError: () => {} } as any);
      const request = new Request('https://app.test/x');
      if (!global) expect(await protection.fetchGuard()(request, {}, ctx)).toBeNull();
      // What the start announced goes along with the first request, or it would be cut off with it.
      expect(kept).toHaveLength(global ? 0 : 1);
      kept.length = 0;
      const blocked = await protection.probeRequest(request, async () => new Response(lib.parse('too long')));
      expect(blocked.status).toBe(403);
      expect(kept).toHaveLength(1);
      release();
      await Promise.all(kept);
      await protection.stop();
    } finally {
      delete (globalThis as any)[context];
    }
  });

  it('install the Node server seam with probes on Node, unless told not to', async () => {
    const http = await import('node:http');
    const marked = () => Object.getOwnPropertySymbols(http.Server.prototype.emit).some((s) => s.description === '@patchstack/connect.probeServerSeam');
    loadLib();
    const protection = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: true });
    expect(marked()).toBe(true);
    await protection.stop();
  });

  it('keep the server seam\'s request inside the express() and node() guards, so later work and late body parsers block', async () => {
    const http = await import('node:http');
    const lib = loadLib();
    const events: any[] = [];
    const protection: any = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: true });
    configureProbes({ report: (e: any) => events.push(e) });
    expect(probeStatus()!.stats.blocked).toBe(0);
    // An Express 4 router: it calls each middleware and handler and ignores what they return.
    const chain = (steps: ((req: any, res: any, next: () => void) => unknown)[]) => (req: any, res: any) => {
      let i = 0;
      const next = () => {
        const step = steps[i++];
        if (step) step(req, res, next);
      };
      next();
    };
    // A body parser placed after the guard: it reads the stream and calls on from its `end` listener.
    const textBody = (req: any, _res: any, next: () => void) => {
      if (req.readableEnded || req.headers['content-type'] !== 'text/plain') return next();
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => (body += c));
      req.on('end', () => {
        req.body = lib.parse(body);
        next();
      });
    };
    const answer = (res: any, text: string) => {
      if (!res.headersSent) res.end(text);
    };
    const routes = (guard: any) => chain([
      (req: any, res: any, next: () => void) => {
        req.originalUrl = req.url;
        res.status = (code: number) => ((res.statusCode = code), res);
        res.type = () => res;
        res.json = (v: unknown) => res.end(JSON.stringify(v));
        res.send = (v: string) => res.end(v);
        next();
      },
      // As the installed guard does: the protection is ready, and its middleware runs, a few promises later.
      (req: any, res: any, next: () => void) => void Promise.resolve().then(() => guard(req, res, next)),
      textBody,
      (req: any, res: any) => {
        if (req.url.startsWith('/body')) return answer(res, `body ${req.body}`);
        // An async handler Express 4 does not await: the probe runs in a promise continuation.
        return (async () => {
          await new Promise((r) => setImmediate(r));
          answer(res, `async ${lib.parse(new URL(req.url, 'http://x').searchParams.get('q') ?? '')}`);
        })();
      },
    ]);
    const send = (port: number, path: string, body = '') => new Promise<{ status: number; text: string }>((resolve, reject) => {
      const type = path.startsWith('/body') ? 'text/plain' : 'application/json';
      const req = http.request({ port, path, method: 'POST', agent: false, headers: { 'content-type': type } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
    // The test runner listens for unhandled rejections itself; an application here has no listener.
    const runners = process.rawListeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    try {
      for (const guard of [protection.express(), protection.node({ inspectBody: false })]) {
        const server = http.createServer(routes(guard));
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const { port } = server.address() as any;
        try {
          expect(await send(port, '/async?q=ok')).toEqual({ status: 200, text: 'async ok' });
          expect((await send(port, '/async?q=too-long')).status).toBe(403);
          expect(await send(port, '/body', 'ok')).toEqual({ status: 200, text: 'body ok' });
          expect((await send(port, '/body', 'too long')).status).toBe(403);
          expect(await send(port, '/async?q=fine')).toEqual({ status: 200, text: 'async fine' });
        } finally {
          await new Promise((r) => server.close(r));
        }
      }
      expect(events.filter((e) => e.outsideRequest)).toEqual([]);
      expect(probeStatus()!.stats).toMatchObject({ blocked: 4, notBlockedOutsideRequest: 0 });

      // An application listener of its own may end the process on any unhandled rejection, or report it as
      // error trackers do by default: it never sees a block, which is answered 403 all the same.
      const seen: unknown[] = [];
      const own = (error: unknown) => seen.push(error);
      process.on('unhandledRejection', own);
      const server = http.createServer(routes(protection.express()));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address() as any;
      try {
        expect((await send(port, '/async?q=too-long')).status).toBe(403);
        expect((await send(port, '/body', 'too long')).status).toBe(403);
      } finally {
        await new Promise((r) => server.close(r));
        process.removeListener('unhandledRejection', own);
      }
      expect(probeStatus()!.stats).toMatchObject({ blocked: 6, notBlockedOutsideRequest: 0 });
      expect(seen).toEqual([]);
    } finally {
      for (const listener of runners) process.on('unhandledRejection', listener as never);
      await protection.stop();
    }
  });

  it('run each Nitro request as a probe request through the runtime plugin', async () => {
    const lib = loadLib();
    const protection = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: true });
    const { default: plugin } = await import('../../src/probes/nitro-runtime.js');
    // h3 calls its app's `handler` for every request, on every preset, and answers a throw with its status.
    const nitroApp = { h3App: { handler: async (event: { path: string }) => { await Promise.resolve(); return lib.parse(event.path.slice(1)); } } };
    plugin(nitroApp);
    plugin(nitroApp); // added once
    await expect(nitroApp.h3App.handler({ path: '/ok' })).resolves.toBe('ok');
    await expect(nitroApp.h3App.handler({ path: '/too-long' })).rejects.toMatchObject({ statusCode: 403 });
    await protection.stop();
  });

  it('only report while protection runs in monitor mode', async () => {
    const lib = loadLib();
    const protection = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'monitor' as never, probes: true });
    expect(await (await inRequest(protection, () => lib.parse('too long'))).text()).toBe('too long');
    expect(probeStatus()!.stats.violations).toBeGreaterThan(0);
    await protection.stop();
  });

  it('reject malformed probe rules without affecting the request rules', async () => {
    const rejected: unknown[] = [];
    const lib = loadLib();
    const protection = await createProtection({
      rules: { firewall: [], probes: [{ ...probeRule, check: { on: 'arg:0', type: 'regex', value: '/(a+)+$/' } }] },
      mode: 'block',
      probes: true,
      onRuleRejected: (r: unknown) => rejected.push(r),
    } as never);
    expect(lib.parse('too long')).toBe('too long');
    expect(rejected).toHaveLength(1);
    await protection.stop();
  });

  it('keep the rules of two protections apart: stopping one leaves the other', async () => {
    const lib = loadLib();
    const first = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: true });
    const second = await createProtection({ rules: { firewall: [], probes: [] }, mode: 'block', probes: true });
    expect((await inRequest(second, () => lib.parse('too long'))).status).toBe(403);
    await second.stop();
    expect((await inRequest(first, () => lib.parse('too long'))).status).toBe(403);
    await first.stop();
    expect(await (await inRequest(first, () => lib.parse('too long'))).text()).toBe('too long');
  });

  it('arrive from the rules API, and survive on the cached bundle when it fails', async () => {
    const original = globalThis.fetch;
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-cache-'));
    const bundle = { firewall: [], whitelists: [], whitelist_keys: {}, probes: [probeRule] };
    try {
      const lib = loadLib();
      globalThis.fetch = (async () => new Response(JSON.stringify(bundle), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
      const first = await createProtection({ token: 't', cacheDir, mode: 'block', probes: true });
      expect((await inRequest(first, () => lib.parse('too long'))).status).toBe(403);
      await first.stop();

      globalThis.fetch = (async () => new Response('down', { status: 500 })) as typeof fetch;
      const second = await createProtection({ token: 't', cacheDir, mode: 'block', probes: true });
      expect((await inRequest(second, () => lib.parse('too long'))).status).toBe(403);
      await second.stop();
    } finally {
      globalThis.fetch = original;
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('block with the rule\'s mode set to block or left out (block by default), on every path a rule arrives by', async () => {
    const original = globalThis.fetch;
    const patchLoad = (name: string) => {
      const out = transformProbes('exports.build = function build(key) { return { key }; };', {
        file: `/app/node_modules/${name}/index.js`,
        package: { name, version: '1.0.0', dir: `/app/node_modules/${name}` },
        prelude: 'inline',
        trivialFunctions: true,
      })!;
      const mod = { exports: {} as any };
      new Function('module', 'exports', 'require', out.code)(mod, mod.exports, () => ({}));
      return mod.exports as { build(key: string): { key: string } };
    };
    try {
      for (const mode of ['block', undefined] as const) {
        resetProbeGlobals();
        const rule: Record<string, unknown> = { ...probeRule };
        if (mode === undefined) delete rule.mode;
        else rule.mode = mode;
        const bundle = { firewall: [], whitelists: [], whitelist_keys: {}, probes: [rule] };
        const lib = loadLib();
        const said = `rule mode ${mode ?? 'left out'}`;
        // The token-less bundle passed as `rules`.
        const bundled = await createProtection({ rules: bundle, mode: 'block', probes: true });
        expect((await inRequest(bundled, () => lib.parse('too long'))).status, `${said}, bundled`).toBe(403);
        await bundled.stop();
        // Delivered live by the rules API, then read from the cache on disk when the API fails.
        const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-mode-'));
        try {
          globalThis.fetch = (async () => new Response(JSON.stringify(bundle), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
          const live = await createProtection({ token: 't', cacheDir, mode: 'block', probes: true });
          expect((await inRequest(live, () => lib.parse('too long'))).status, `${said}, live`).toBe(403);
          await live.stop();
          globalThis.fetch = (async () => new Response('down', { status: 500 })) as typeof fetch;
          const cached = await createProtection({ token: 't', cacheDir, mode: 'block', probes: true });
          expect((await inRequest(cached, () => lib.parse('too long'))).status, `${said}, cached`).toBe(403);
          await cached.stop();
        } finally {
          globalThis.fetch = original;
          rmSync(cacheDir, { recursive: true, force: true });
        }
        // A guard left in its default mode (dry-run) only reports, whatever the rule says.
        const dry = await createProtection({ rules: bundle, probes: true });
        expect((await inRequest(dry, () => lib.parse('too long'))).status, `${said}, dry-run guard`).toBe(200);
        await dry.stop();
        // At startup, block rules wait for the protection; a fetched patch rule applies in its own mode.
        resetProbeGlobals();
        expect(startProbeRules([bundle, bundle])).toBe(false);
        const patch: Record<string, unknown> = {
          id: 'S1', kind: 'probe', probe: { package: 'modelib', function: 'exports.build' }, check: { on: 'arg:0', type: 'regex', value: '/^x/' },
          action: 'patch', patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'upper' }] }],
        };
        if (mode !== undefined) patch.mode = mode;
        const fetched = { firewall: [], probes: [patch] };
        try {
          expect(startProbeRules([{ firewall: [] }, fetched])).toBe(true);
          expect(patchLoad('modelib').build('xkey').key, `${said}, startup`).toBe('XKEY');
        } finally {
          endStartupProbes();
        }
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  it('claim the probe capability and say which probe rules took effect on the rules fetch', async () => {
    loadLib();
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-pulse-'));
    const pending = { ...probeRule, id: 'P2', probe: { package: 'not-loaded', function: 'f' } };
    // A rule refused as the bundle is read, for a pattern outside the linear-time subset.
    const nonlinear = { ...probeRule, id: 'R1', check: { on: 'arg:0', type: 'regex', value: '/(a+)+b/' } };
    const bundle = { firewall: [], whitelists: [], whitelist_keys: {}, probes: [probeRule, pending, nonlinear] };
    const calls: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      calls.push(init.headers);
      return new Response(JSON.stringify(bundle), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const options = {
      siteUuid: '11111111-2222-4333-8444-555555555555',
      pulseAuth: 'the-secret-987',
      pulseRulesUrl: 'https://x.test/monitor/pulse',
      ruleFetchImpl: fetchImpl,
      fetchImpl,
      reportDetections: false,
      cacheDir,
      mode: 'block',
      refreshMs: 3_600_000,
    } as never;
    try {
      const protection = await createProtection({ ...(options as object), probes: true } as never);
      expect(calls[0]!['X-Patchstack-Probes']).toBe(PROBE_CONTRACT.version);
      // This guard opted out of reporting, so the coverage leaves the package names out.
      expect(calls[0]!['X-Patchstack-Probe-Coverage']).toMatch(/^modules=1;packages=1;digest=[0-9a-f]{8};site=none$/);
      await protection.refresh!();
      // Each rule that is not active says why: here, no instrumented code of its package has loaded, or
      // the rule was refused.
      expect(calls.at(-1)!['X-Patchstack-Probe-Rules']).toBe('active=P1;uninstrumented=P2;unaffected=;missing=;pending=;rebuild=;unsupported=;nonlinear=R1;rejected=R1');
      await protection.stop();

      calls.length = 0;
      const without = await createProtection({ ...(options as object), probes: false } as never);
      expect(calls[0]).not.toHaveProperty('X-Patchstack-Probes');
      expect(calls[0]).not.toHaveProperty('X-Patchstack-Probe-Rules');
      expect(calls[0]).not.toHaveProperty('X-Patchstack-Probe-Coverage');
      await without.stop();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

describe('probe rule delivery', () => {
  beforeEach(resetProbeGlobals);

  const pulse = (bundle: () => unknown, calls: Array<Record<string, string>>, cacheDir: string) => {
    const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      calls.push(init.headers);
      // The ETag names the body served, as a rules service's does.
      const body = JSON.stringify(bundle());
      const etag = `"${body.length.toString(36)}-${[...body].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36)}"`;
      if (init.headers['If-None-Match'] === etag) return new Response(null, { status: 304, headers: { etag } });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json', etag } });
    });
    return {
      siteUuid: '11111111-2222-4333-8444-555555555555',
      pulseAuth: 'the-secret-987',
      pulseRulesUrl: 'https://x.test/monitor/pulse',
      ruleFetchImpl: fetchImpl,
      fetchImpl,
      reportDetections: false,
      cacheDir,
      mode: 'block',
      refreshMs: 3_600_000,
    } as never;
  };

  it('claim the capability with no instrumented code loaded, say why, and link once it loads', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-late-'));
    const calls: Array<Record<string, string>> = [];
    try {
      const protection = await createProtection(pulse(() => ({ firewall: [], probes: [probeRule] }), calls, cacheDir));
      expect(calls[0]).toMatchObject({ 'X-Patchstack-Probes': PROBE_CONTRACT.version, 'X-Patchstack-Probe-Coverage': 'modules=0;reason=no-instrumented-code' });
      expect(protection.probeStatus()).toBeNull();
      // A dependency loads after the guard was built: the next refresh links it, with the rules held so far.
      const lib = loadLib();
      await protection.refresh!();
      expect(protection.probeStatus()!.rules).toEqual([expect.objectContaining({ id: 'P1', probes: 1 })]);
      expect((await inRequest(protection, () => lib.parse('too long'))).status).toBe(403);
      await protection.stop();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('link instrumented code that loads after the guard on the next request, before any refresh', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-late-request-'));
    const calls: Array<Record<string, string>> = [];
    try {
      const protection = await createProtection(pulse(() => ({ firewall: [], probes: [probeRule] }), calls, cacheDir));
      expect(protection.probeStatus()).toBeNull();
      // Loaded with a route, as a Worker or a lazily imported module does: the next request links it.
      const lib = loadLib();
      expect((await inRequest(protection, () => lib.parse('too long'))).status).toBe(403);
      expect(calls).toHaveLength(1);
      expect(protection.probeStatus()!.rules).toEqual([expect.objectContaining({ id: 'P1', probes: 1 })]);
      // On the Node path too.
      await protection.stop();
      resetProbeGlobals();
      const node: any = await createProtection(pulse(() => ({ firewall: [], probes: [probeRule] }), calls, cacheDir));
      const again = loadLib();
      const outcome = await new Promise<string>((resolve) => {
        const req: any = { method: 'GET', url: '/', headers: { host: 'app.test' }, on() { return this; } };
        const res: any = { statusCode: 200, setHeader() {}, end: () => resolve(`status ${res.statusCode}`), on() { return this; }, once() { return this; } };
        node.node({ inspectBody: false })(req, res, () => {
          try {
            again.parse('too long');
            resolve('passed');
          } catch (error) {
            resolve((error as { code?: string }).code ?? String(error));
          }
        });
      });
      expect(outcome).not.toBe('passed');
      await node.stop();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('block in the first request to a fresh process a dependency that loads with that request', async () => {
    // The app instruments its dependencies (the canary carries a probe), and none has loaded yet.
    loadCanary();
    const protection = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    expect((await inRequest(protection, () => loadLib().parse('too long'))).status).toBe(403);
    await protection.stop();
    // Off Node (a Worker), where only a build puts probes in place, without the canary.
    resetProbeGlobals();
    configureProbes({ report: () => {} });
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    try {
      const worker = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
      expect((await inRequest(worker, () => loadLib().parse('too long'))).status).toBe(403);
      await worker.stop();
    } finally {
      vi.unstubAllGlobals();
    }
    // On Node with nothing instrumented and no canary, held probe rules still wait for instrumented code.
    resetProbeGlobals();
    const plain = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    expect(plain.probeStatus()).toBeNull();
    await plain.stop();
  });

  it('do not revalidate a cache fetched without the same probe claim', async () => {
    loadLib();
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-etag-'));
    const calls: Array<Record<string, string>> = [];
    let served: unknown = { firewall: [] };
    try {
      const off = await createProtection({ ...(pulse(() => served, calls, cacheDir) as object), probes: false } as never);
      await off.stop();
      expect(calls[0]).not.toHaveProperty('If-None-Match');
      // Served for a guard with probes, the same ETag would earn a 304 and the cached bundle, without probe rules.
      served = { firewall: [], probes: [probeRule] };
      const on = await createProtection({ ...(pulse(() => served, calls, cacheDir) as object), probes: true } as never);
      expect(calls[1]).not.toHaveProperty('If-None-Match');
      expect(on.probeStatus()!.rules).toEqual([expect.objectContaining({ id: 'P1' })]);
      // The same claim revalidates.
      await on.refresh!();
      expect(calls[2]!['If-None-Match']).toMatch(/^"/);
      expect(on.probeStatus()!.rules).toEqual([expect.objectContaining({ id: 'P1' })]);
      await on.stop();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('apply valid probe rules from an update whose request rules are refused, and the other way round', async () => {
    loadLib();
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-split-'));
    const calls: Array<Record<string, string>> = [];
    const good = { id: 'g1', rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: 'zz-never' } }] };
    let served: unknown = { firewall: [good] };
    try {
      const protection = await createProtection({ ...(pulse(() => served, calls, cacheDir) as object), probes: true, onRuleRejected: () => {} } as never);
      const requestRules = () => (protection as any).synchronization.rules.request;
      expect(requestRules()).toBe(1);
      // One request rule this guard cannot run: the request rules stay as they were, the probe rule applies.
      served = { firewall: [good, { id: 'g2', rule_v2: [{ parameter: 'get.q', match: { type: 'no-such-match', value: 'x' } }] }], probes: [probeRule] };
      await protection.refresh!();
      expect(protection.probeStatus()!.rules).toEqual([expect.objectContaining({ id: 'P1' })]);
      expect(requestRules()).toBe(1);
      // And a probe rule it cannot run does not hold back the request rules.
      served = { firewall: [good, { ...good, id: 'g3' }], probes: [{ id: 'bad' }, probeRule] };
      await protection.refresh!();
      expect(requestRules()).toBe(2);
      expect(protection.probeStatus()!.rules).toEqual([expect.objectContaining({ id: 'P1' })]);
      await protection.stop();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('link nothing for a guard stopped while a late link is under way, and nothing for a second guard', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-race-'));
    const calls: Array<Record<string, string>> = [];
    try {
      const early = await createProtection(pulse(() => ({ firewall: [], probes: [probeRule] }), calls, cacheDir));
      loadLib();
      const refreshing = early.refresh!();
      await Promise.resolve();
      await early.stop();
      await refreshing;
      expect(linkedProbeOwners()).toBe(0);
      expect(early.probeStatus()).toBeNull();
      // Another guard links first: this one stops claiming probes and holding their rules.
      resetProbeGlobals();
      const waiting = await createProtection(pulse(() => ({ firewall: [], probes: [probeRule] }), calls, cacheDir));
      loadLib();
      const first = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
      expect(first.probeStatus()).not.toBeNull();
      calls.length = 0;
      await waiting.refresh!();
      await waiting.refresh!();
      expect(waiting.probeStatus()).toBeNull();
      expect(calls.at(-1)).not.toHaveProperty('X-Patchstack-Probes');
      await waiting.stop();
      await first.stop();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('hold nothing, claim nothing and install nothing with probes switched off', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-off-'));
    const calls: Array<Record<string, string>> = [];
    const rejected: unknown[] = [];
    process.env.PATCHSTACK_PROBES = '0';
    try {
      const protection = await createProtection({ ...(pulse(() => ({ firewall: [], probes: [{ id: 'bad' }] }), calls, cacheDir) as object), onRuleRejected: (r: unknown) => rejected.push(r) } as never);
      expect(calls[0]).not.toHaveProperty('X-Patchstack-Probes');
      expect(calls[0]).not.toHaveProperty('X-Patchstack-Probe-Coverage');
      expect(rejected).toEqual([]);
      await protection.stop();
    } finally {
      delete process.env.PATCHSTACK_PROBES;
      rmSync(cacheDir, { recursive: true, force: true });
    }
    // Held, with probes on: the claim and the coverage go out, nothing is installed, no rejection is reported.
    resetProbeGlobals();
    const heldDir = mkdtempSync(join(tmpdir(), 'ps-probes-held-'));
    calls.length = 0;
    try {
      const protection = await createProtection({ ...(pulse(() => ({ firewall: [], probes: [{ id: 'bad' }] }), calls, heldDir) as object), onRuleRejected: (r: unknown) => rejected.push(r) } as never);
      expect(calls[0]).toMatchObject({ 'X-Patchstack-Probes': PROBE_CONTRACT.version, 'X-Patchstack-Probe-Coverage': 'modules=0;reason=no-instrumented-code' });
      expect(rejected).toEqual([]);
      expect((globalThis as any).__patchstack_probes).toBeUndefined();
      await protection.stop();
    } finally {
      rmSync(heldDir, { recursive: true, force: true });
    }
  });

  it('do not revalidate a cache written before the probe claim was recorded', async () => {
    loadLib();
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-old-cache-'));
    const calls: Array<Record<string, string>> = [];
    try {
      writeFileSync(join(cacheDir, 'patchstack-rules.json'), JSON.stringify({ bundle: { firewall: [] }, etag: '"old"', buildId: null, matchedBuildId: null, source: null }));
      const protection = await createProtection({ ...(pulse(() => ({ firewall: [], probes: [probeRule] }), calls, cacheDir) as object), probes: true } as never);
      expect(calls[0]).not.toHaveProperty('If-None-Match');
      expect(protection.probeStatus()!.rules).toEqual([expect.objectContaining({ id: 'P1' })]);
      await protection.stop();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('send the coverage list within its bound, encoded, or not at all for a guard that opted out of reporting', () => {
    for (let i = 0; i < 120; i++) {
      const name = `@scope/pkg-${i}-${'x'.repeat(20)}`;
      const out = transformProbes('exports.f = function f(s) { return s; };', {
        file: `/app/node_modules/${name}/index.js`,
        package: { name, version: '1.0.0', dir: `/app/node_modules/${name}` },
        prelude: 'inline',
        trivialFunctions: true,
      })!;
      runInThisContext(`(function (module, exports) {${out.code}\n})`)({ exports: {} }, {});
    }
    const header = probeCoverage()!;
    expect(header.length).toBeLessThanOrEqual(2048);
    expect(header).toMatch(/^modules=120;packages=120;digest=[0-9a-f]{8};site=none;list=@scope%2Fpkg-0-x+@1\.0\.0,/);
    expect(header).toMatch(/,@scope%2Fpkg-\d+-x{20}@1\.0\.0;truncated=1$/);
    expect(probeCoverage({ list: false })).toMatch(/^modules=120;packages=120;digest=[0-9a-f]{8};site=none$/);
  });

  it('count the modules with functions left without a probe because the file reads their source text', () => {
    const load = (name: string, source: string) => {
      const out = transformProbes(source, {
        file: `/app/node_modules/${name}/index.js`,
        package: { name, version: '1.0.0', dir: `/app/node_modules/${name}` },
        prelude: 'inline',
        trivialFunctions: true,
      })!;
      runInThisContext(`(function (module, exports) {${out.code}\n})`)({ exports: {} }, {});
      return out;
    };
    const plain = load('plain', 'exports.f = function f(s) { return `${s}`; };');
    expect(plain.plan.skipped).toEqual([]);
    expect(probeCoverage()).not.toMatch(/sourceread=/);
    const serialiser = load('serialiser', 'function helper(x) { return x.y(); }\nexports.code = "(" + helper + ")";\nexports.f = function f(s) { return s; };');
    expect(serialiser.plan.skipped).toEqual([{ name: 'helper', reason: 'source-read' }]);
    expect(serialiser.code).toContain(`.r("${serialiser.plan.key}",1,"serialiser@1.0.0:index.js:",10,`);
    load('serialiser-two', 'const helper = (x) => x.y();\nexports.code = String(helper);\nexports.f = function f(s) { return s; };');
    expect(probeCoverage()).toMatch(/^modules=3;packages=3;digest=[0-9a-f]{8};sourceread=2;site=none;list=/);
  });

  it('tell an unaffected version and a missing function from a package not instrumented', () => {
    loadLib();
    const result = activateProbeRules([
      { ...probeRule, id: 'V', probe: { ...probeRule.probe, versions: '>= 2.0.0' } },
      { ...probeRule, id: 'M', probe: { ...probeRule.probe, file: 'index.js', function: 'exports.nothing' } },
      { ...probeRule, id: 'U', probe: { package: 'elsewhere', function: 'f' } },
      { ...probeRule, id: 'P', probe: { package: 'lib', function: 'exports.nothing' } },
    ] as never);
    expect(result).toMatchObject({ unaffected: ['V'], missing: ['M'], uninstrumented: ['U'], pending: ['P'] });
    deactivateProbeRules();
  });
});

describe('probe detections', () => {
  beforeEach(resetProbeGlobals);

  it('travel the detection path once per rule and probe a minute', () => {
    const recorded: any[] = [];
    let now = 1_000;
    const link = linkProbes(true, { record: (d) => recorded.push(d), now: () => now });
    const lib = loadLib();
    link.apply([probeRule], 'block');
    for (let i = 0; i < 5; i++) link.run({ method: 'POST', path: '/a' }, () => { try { lib.parse('too long'); } catch { /* blocked */ } });
    expect(recorded).toEqual([{
      rule: { id: 'P1', category: 'probe', action: 'block' },
      phase: 'probe',
      mode: 'block',
      method: 'POST',
      path: '/a',
    }]);
    now += PROBE_DETECTION_INTERVAL_MS;
    lib.parse('too long');
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toMatchObject({ mode: 'dry-run', method: null, path: null });
    link.detach();
  });

  it('are not built at all inside the window when nothing else listens', () => {
    let built = 0;
    const link = linkProbes(true, { record: () => {} });
    const ps = (globalThis as any).__patchstack_probes;
    const lib = loadLib();
    link.apply([{ ...probeRule, mode: 'monitor' }], 'block');
    const route = ps.configure;
    route({ reportWithOwner: () => { built++; } });
    for (let i = 0; i < 100; i++) lib.parse('too long');
    expect(built).toBe(1);
    expect(ps.status().stats.violations).toBe(100);
    link.detach();
  });

  it('report an unsafe configuration as one, once in the log, never as a call that went unblocked', () => {
    const recorded: any[] = [];
    const events: any[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const link = linkProbes({ onProbe: (e) => events.push(e) }, { record: (d) => recorded.push(d) });
      const lib = loadLib();
      link.apply([{ ...probeRule, id: 'C1', action: 'configuration', mode: 'block' }], 'block');
      // At startup, outside any request, as a library reads the application's settings.
      expect(lib.parse('::ffff:10.0.0.0/8')).toBe('::ffff:10.0.0.0/8');
      expect(lib.parse('::ffff:10.0.0.0/8')).toBe('::ffff:10.0.0.0/8');
      expect(link.run({ method: 'GET', path: '/a' }, () => lib.parse('too long inside'))).toBe('too long inside');
      expect(events).toHaveLength(3);
      expect(events[0]).toEqual({ type: 'probe', ruleId: 'C1', probe: 'lib@1.0.0:index.js:exports.parse', phase: 'entry', action: 'configuration', mode: 'block', blocked: false, unsafeConfiguration: true });
      expect(events.some((e) => e.outsideRequest)).toBe(false);
      expect(recorded).toEqual([expect.objectContaining({ rule: { id: 'C1', category: 'probe-configuration', action: 'log' }, mode: 'dry-run' })]);
      expect(warn.mock.calls.map((c) => c[0])).toEqual(['[patchstack] probe rule C1 found an unsafe configuration passed to lib@1.0.0:index.js:exports.parse']);
      expect(probeStatus()!.stats).toMatchObject({ unsafeConfiguration: 3, violations: 0, blocked: 0, notBlockedOutsideRequest: 0 });
      link.detach();
    } finally {
      warn.mockRestore();
    }
  });

  it('apply the configuration rules a guard holds as it loads, to report only, and hand them to its protection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const lib = loadLib();
      const rule = { ...probeRule, id: 'C1', action: 'configuration', mode: 'block' };
      const blocking = { ...probeRule, id: 'B1', scope: 'caller', mode: 'block' };
      const stale = { ...rule, id: 'C0' };
      // The guard's module: its bundled rules (with a rule since withdrawn), and the newer bundle it fetched.
      expect(startProbeRules([{ firewall: [], probes: [stale] }, { firewall: [], probes: [rule, blocking] }])).toBe(true);
      // The application sets itself up before any request: reported, and only the configuration rule runs.
      expect(lib.parse('trust everything')).toBe('trust everything');
      expect(warn.mock.calls.map((c) => c[0])).toEqual(['[patchstack] probe rule C1 found an unsafe configuration passed to lib@1.0.0:index.js:exports.parse']);
      expect(probeStatus()!.rules.map((r: any) => r.id)).toEqual(['C1']);
      // The first request builds the protection: it takes the rules over and reports what they found.
      const events: any[] = [];
      const protection = await createProtection({ rules: { firewall: [], probes: [rule] }, mode: 'block', probes: { onProbe: (e) => events.push(e) } });
      expect(events).toEqual([expect.objectContaining({ ruleId: 'C1', unsafeConfiguration: true })]);
      expect(probeStatus()!.rules).toHaveLength(1);
      // Said once, not again by the protection.
      expect(warn).toHaveBeenCalledTimes(1);
      await protection.stop();
      // A protection that applies no probe rules ends them.
      expect(startProbeRules({ firewall: [], probes: [rule] })).toBe(true);
      const off = await createProtection({ rules: { firewall: [] }, mode: 'block', probes: false });
      expect(probeStatus()!.rules).toHaveLength(0);
      await off.stop();
      // Nothing to apply (no bundle, no configuration rule), or probes switched off: nothing starts.
      expect(startProbeRules([undefined, { firewall: [] }])).toBe(false);
      expect(startProbeRules({ firewall: [], probes: [blocking] })).toBe(false);
      process.env.PATCHSTACK_PROBES = 'off';
      expect(startProbeRules({ firewall: [], probes: [rule] })).toBe(false);
    } finally {
      delete process.env.PATCHSTACK_PROBES;
      endStartupProbes();
      warn.mockRestore();
    }
  });

  it('apply the patch rules a guard holds as it loads, so objects built at startup are patched', async () => {
    // A package that keeps what its builder saw, as a verifier built once at startup keeps its key.
    const load = (name: string) => {
      const out = transformProbes('exports.build = function build(key) { return { key }; };', {
        file: `/app/node_modules/${name}/index.js`,
        package: { name, version: '1.0.0', dir: `/app/node_modules/${name}` },
        prelude: 'inline',
        trivialFunctions: true,
      })!;
      const mod = { exports: {} as any };
      new Function('module', 'exports', 'require', out.code)(mod, mod.exports, () => ({}));
      return mod.exports as { build(key: string): { key: string } };
    };
    const patchRule = (id: string, name: string) => ({
      id, kind: 'probe', probe: { package: name, function: 'exports.build' }, check: { on: 'arg:0', type: 'regex', value: '/^x/' },
      action: 'patch', mode: 'block', patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'upper' }] }],
    });
    try {
      // The guard loads first, then the application builds its verifier at startup, outside any request.
      expect(startProbeRules({ firewall: [], probes: [patchRule('S1', 'startlib')] })).toBe(true);
      const startlib = load('startlib');
      expect(startlib.build('xkey').key).toBe('XKEY');
      // The protection takes the rule over; it was there before the package loaded, so nothing needs a restart.
      const link = linkProbes({}, {});
      link.apply([patchRule('S1', 'startlib')], 'block');
      expect(startlib.build('xkey').key).toBe('XKEY');
      expect(link.activationState()).not.toMatch(/restart=/);
      // A patch rule first delivered after its package loaded: said, as needing a restart.
      const latelib = load('latelib');
      link.apply([patchRule('S1', 'startlib'), patchRule('L1', 'latelib')], 'block');
      expect(latelib.build('xkey').key).toBe('XKEY');
      expect(link.activationState()).toMatch(/^active=S1,L1;restart=L1;/);
      link.detach();
      // In dry-run the startup patch only reports.
      process.env.PATCHSTACK_MODE = 'dry-run';
      expect(startProbeRules({ firewall: [], probes: [patchRule('S2', 'drylib')] })).toBe(true);
      expect(load('drylib').build('xkey').key).toBe('xkey');
      endStartupProbes();
      delete process.env.PATCHSTACK_MODE;
      // The site set to dry-run in the newest bundle: only reports too; the environment decides over it.
      const older = { firewall: [], enforcement: 'block', probes: [patchRule('S3', 'sitelib')] };
      const newer = { firewall: [], enforcement: 'dry-run', probes: [patchRule('S3', 'sitelib')] };
      expect(startProbeRules([older, newer])).toBe(true);
      expect(load('sitelib').build('xkey').key).toBe('xkey');
      endStartupProbes();
      process.env.PATCHSTACK_MODE = 'block';
      expect(startProbeRules({ ...newer, probes: [patchRule('S4', 'envlib')] })).toBe(true);
      expect(load('envlib').build('xkey').key).toBe('XKEY');
      endStartupProbes();
      delete process.env.PATCHSTACK_MODE;
      // The first bundle of a list is the one shipped with the build: its patch rules only report until the
      // protection fetches, so one withdrawn since changes nothing on a cold start. The fetched one applies.
      expect(startProbeRules([{ firewall: [], probes: [patchRule('S5', 'shiplib')] }, undefined])).toBe(true);
      expect(load('shiplib').build('xkey').key).toBe('xkey');
      endStartupProbes();
      expect(startProbeRules([{ firewall: [], probes: [patchRule('S6', 'fetchlib')] }, { firewall: [], probes: [patchRule('S6', 'fetchlib')] }])).toBe(true);
      expect(load('fetchlib').build('xkey').key).toBe('XKEY');
      endStartupProbes();
      // A fetched bundle that switched probes off wins over the shipped one.
      expect(startProbeRules([{ firewall: [], probes: [patchRule('S7', 'offlib')] }, { firewall: [], probes_off: true }])).toBe(false);
      expect(load('offlib').build('xkey').key).toBe('xkey');
    } finally {
      delete process.env.PATCHSTACK_MODE;
      endStartupProbes();
    }
  });

  it('go to the application\'s log, bounded, with `log` or PATCHSTACK_PROBES_LOG', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const lib = loadLib();
    try {
      let now = 0;
      const link = linkProbes({ log: true }, { now: () => now });
      link.apply([probeRule], 'block');
      expect(() => link.run({ method: 'POST', path: '/a' }, () => lib.parse('too long'))).toThrow(ProbeBlockedError);
      lib.parse('too long');
      expect(info.mock.calls.map((c) => c[0])).toEqual([
        '[patchstack] probe rule P1 blocked lib@1.0.0:index.js:exports.parse in POST /a',
        '[patchstack] probe rule P1 flagged lib@1.0.0:index.js:exports.parse, outside a request it could answer, so not blocked',
      ]);
      for (let i = 0; i < 100; i++) lib.parse('too long');
      expect(info).toHaveBeenCalledTimes(60);
      now += 60_000;
      lib.parse('too long');
      expect(info.mock.calls.slice(60).map((c) => c[0])).toEqual([
        '[patchstack] 42 more probe events in the last minute were not logged',
        expect.stringContaining('so not blocked'),
      ]);
      link.detach();

      info.mockClear();
      const quiet = linkProbes(true, {});
      quiet.apply([probeRule], 'block');
      lib.parse('too long');
      expect(info).not.toHaveBeenCalled();
      quiet.detach();

      process.env.PATCHSTACK_PROBES_LOG = '1';
      const fromEnv = linkProbes(true, {});
      fromEnv.apply([probeRule], 'block');
      lib.parse('too long');
      expect(info).toHaveBeenCalledTimes(1);
      fromEnv.detach();
    } finally {
      delete process.env.PATCHSTACK_PROBES_LOG;
      info.mockRestore();
    }
  });

  it('bound the activation state they report', () => {
    const link = linkProbes(true, {});
    const many = Array.from({ length: 200 }, (_, i) => ({ ...probeRule, id: `rule-with-a-long-identifier-${i}`, probe: { package: 'absent', function: 'f' } }));
    link.apply(many, 'block');
    const state = link.activationState()!;
    expect(state.length).toBeLessThanOrEqual(2048 + 20);
    expect(state.endsWith(';truncated=1')).toBe(true);
    link.detach();
  });
});

describe('the switch that turns every probe rule off, and what a guard says', () => {
  beforeEach(() => {
    resetProbeGlobals();
    configureProbes({ report: () => {} });
  });

  it('holds over the bundle\'s rules, a local PATCHSTACK_MODE=block, and at startup', async () => {
    vi.stubEnv('PATCHSTACK_MODE', 'block');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const lib = loadLib();
      const rules = { firewall: [], probes: [probeRule], probes_off: true };
      const protection: any = await createProtection({ rules, mode: 'block' });
      expect((await inRequest(protection, () => lib.parse('too long'))).status).toBe(200);
      expect(warn.mock.calls.flat().join(' ')).toMatch(/switched off by Patchstack/);
      await protection.stop();
      const configuration = { ...probeRule, id: 'C1', action: 'configuration' };
      expect(startProbeRules([{ firewall: [], probes: [configuration], probes_off: true }])).toBe(false);
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('says once in the log where a block rule could not finish its check and let the call through', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const lib = loadLib();
      const rule = { ...probeRule, check: { on: 'arg:0.text', type: 'regex', value: '/^zzz/' } };
      const protection: any = await createProtection({ rules: { firewall: [], probes: [rule] }, mode: 'block' });
      // Behind an accessor the check does not run: it cannot say, and the call runs.
      const guarded = { get text() { return 'zzz'; } };
      expect((await inRequest(protection, () => String(lib.parse(guarded)))).status).toBe(200);
      expect((await inRequest(protection, () => String(lib.parse(guarded)))).status).toBe(200);
      expect(warn.mock.calls.flat().filter((l) => /P1 could not finish checking/.test(String(l)))).toHaveLength(1);
      // One text behind 10,000 references, read as the list's text: past the budget, stopped at a bound,
      // which a block rule blocks on.
      const long = { text: new Array(10_000).fill('a'.repeat(300_000)) };
      expect((await inRequest(protection, () => String(lib.parse(long)))).status).toBe(403);
      await protection.stop();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('what a guard says in the application\'s log', () => {
  beforeEach(() => {
    resetProbeGlobals();
    configureProbes({ report: () => {} });
  });

  it('names the rule of a block once per rule and call, without logging switched on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const lib = loadLib();
      const protection: any = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
      expect((await inRequest(protection, () => lib.parse('too long'))).status).toBe(403);
      expect((await inRequest(protection, () => lib.parse('too long'))).status).toBe(403);
      expect(warn.mock.calls.flat().filter((l) => /probe rule P1 blocked/.test(String(l)))).toHaveLength(1);
      await protection.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('says at startup that probe rules are switched off where instrumented code has loaded', async () => {
    const announced = Symbol.for('@patchstack/connect.probesAnnounced');
    delete (globalThis as any)[announced];
    vi.stubEnv('PATCHSTACK_PROBES', 'off');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      loadLib();
      const protection: any = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
      await protection.stop();
      expect(info.mock.calls.flat().join(' ')).toMatch(/probe rules switched off \(PATCHSTACK_PROBES\)/);
    } finally {
      info.mockRestore();
      vi.unstubAllEnvs();
      delete (globalThis as any)[announced];
    }
  });
});

describe('probe rules that name an advisory', () => {
  beforeEach(() => {
    resetProbeGlobals();
    configureProbes({ report: () => {} });
  });

  const band = (id: string, advisory?: string) => ({ ...probeRule, id, ...(advisory !== undefined ? { advisory } : {}) });

  it('take an advisory id of at most 64 conservative characters, and refuse anything else', () => {
    for (const advisory of ['SEC-2026-0042', 'vendor.notice.7', 'kb_1182', '9z', 'X-1-y-2', `Q${'r'.repeat(63)}`]) {
      expect(probeRuleProblem(band('A', advisory)), advisory).toBeNull();
    }
    for (const advisory of [`Q${'r'.repeat(64)}`, '', '_lead', '.dot', 'SEC 2', 'SEC/2', 'SEC:2', 'kb#1', 'é1', '"q"']) {
      expect(probeRuleProblem(band('A', advisory)), advisory).toMatch(/^advisory must be/);
    }
    for (const advisory of [7, false, null, ['kb_1'], { ref: 'kb_1' }]) {
      expect(probeRuleProblem(band('A', advisory as any)), String(advisory)).toMatch(/^advisory must be/);
    }
    expect(probeRuleProblem(band('A'))).toBeNull();
    expect(PROBE_CONTRACT.rule_fields).toContain('advisory');
  });

  it('carry it on their probe events and in the probe status; a rule without one carries none', () => {
    const lib = loadLib();
    const events: any[] = [];
    const link = linkProbes({ onProbe: (e: any) => events.push(e) }, {});
    link.apply([band('NOTED', 'SEC-2026-0042'), { ...band('BARE'), check: { on: 'arg:0', type: 'maxLength', value: 6 } }], 'monitor');
    lib.parse('too long');
    expect(events.map((e) => [e.ruleId, e.advisory])).toEqual([['NOTED', 'SEC-2026-0042'], ['BARE', undefined]]);
    expect(events.find((e) => e.ruleId === 'BARE')).not.toHaveProperty('advisory');
    const rules = probeStatus()!.rules;
    expect(rules.find((r) => r.id === 'NOTED')).toMatchObject({ advisory: 'SEC-2026-0042' });
    expect(rules.find((r) => r.id === 'BARE')).not.toHaveProperty('advisory');
    link.detach();
  });

  it('are grouped by advisory in the rule-state header, last, and the header without them is unchanged', () => {
    loadLib();
    const link = linkProbes(true, {});
    link.apply([band('Q3')], 'block');
    const plain = link.activationState()!;
    expect(plain).toBe('active=Q3;uninstrumented=;unaffected=;missing=;pending=;rebuild=;unsupported=;rejected=');
    link.apply([
      { ...band('range-a', 'kb_1182'), probe: { ...probeRule.probe, versions: '>= 2.0.0' } },
      { ...band('range b', 'kb_1182'), probe: { ...probeRule.probe, versions: '>= 1.0.0 < 2.0.0' } },
      band('K9', 'SEC-2026-0042'),
      band('Q3'),
    ], 'block');
    expect(link.activationState()).toBe(
      'active=range%20b,K9,Q3;uninstrumented=;unaffected=range-a;missing=;pending=;rebuild=;unsupported=;rejected=' +
        ';advisory=SEC-2026-0042:K9,kb_1182:range-a+range%20b',
    );
    link.detach();
  });

  it('keep the header within its bound, cutting whole advisory groups first', () => {
    const link = linkProbes(true, {});
    const many = Array.from({ length: 35 }, (_, i) => band(`n${i}`, `NOTE.${String(i).padStart(3, '0')}.${'w'.repeat(55)}`));
    link.apply(many.map((r) => ({ ...r, probe: { package: 'absent', function: 'f' } })), 'block');
    const state = link.activationState()!;
    expect(state.length).toBeLessThanOrEqual(2048);
    expect(state).toMatch(/^active=;uninstrumented=n0,.*,n34;/);
    expect(state.endsWith(';truncated=1')).toBe(true);
    const groups = state.replace(/;truncated=1$/, '').split(';advisory=')[1]!.split(',');
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) expect(group).toMatch(/^NOTE\.\d{3}\.w{55}:n\d+$/);
    link.detach();
  });

  it('keep the advisory key, with no group, when the only group does not fit', () => {
    const link = linkProbes(true, {});
    // Ids that fill the lists before it to just under the bound, then one advisory group too long to fit.
    const rules = Array.from({ length: 16 }, (_, i) => ({ ...band(`${String(i).padStart(2, '0')}${'j'.repeat(116)}`), probe: { package: 'absent', function: 'f' } }));
    rules.push({ ...band('final', `Z${'v'.repeat(63)}`), probe: { package: 'absent', function: 'f' } });
    link.apply(rules, 'block');
    const state = link.activationState()!;
    expect(state.length).toBeLessThanOrEqual(2048);
    expect(state.endsWith(';advisory=;truncated=1')).toBe(true);
    expect(state).toMatch(/;rejected=;advisory=;truncated=1$/);
    link.detach();
  });

  it('never pass the bound or leave a key without its = or an entry cut short, for any number and length of ids', () => {
    const keys = new Set(['active', 'restart', 'uninstrumented', 'unaffected', 'missing', 'pending', 'rebuild', 'unsupported', 'rejected', 'advisory', 'truncated']);
    for (let count = 1; count <= 120; count += 7) {
      for (const idLength of [1, 2, 5, 13, 31, 64, 127]) {
        for (const advisoryLength of [0, 8, 40, 64]) {
          const ids = Array.from({ length: count }, (_, i) => `${i}-${'d'.repeat(idLength)}`.slice(0, Math.max(idLength, String(i).length + 1)));
          const advisoryOf = (i: number) => (advisoryLength === 0 ? undefined : `A${i % 5}${'v'.repeat(advisoryLength - 2)}`);
          const rules = ids.map((id, i) => ({
            ...band(id, advisoryOf(i)),
            // A third of them refused, so the cut also falls in the last fixed list.
            ...(i % 3 === 2 ? { check: { on: 'arg:0', type: 'nope' } } : {}),
            probe: { package: i % 2 === 0 ? 'absent' : 'lib', function: 'f' },
          }));
          const link = linkProbes(true, {});
          link.apply(rules as never, 'block');
          const state = link.activationState()!;
          link.detach();
          const where = `${count} ids of ${idLength}, advisories of ${advisoryLength}`;
          expect(state.length, where).toBeLessThanOrEqual(2048);
          const segments = state.split(';');
          for (const segment of segments) {
            expect(segment, where).toMatch(/^[a-z]+=/);
            expect(keys.has(segment.slice(0, segment.indexOf('='))), `${where}: ${segment}`).toBe(true);
          }
          const encoded = new Set(ids.map((id) => encodeURIComponent(id)));
          for (const segment of segments) {
            const [key, value] = [segment.slice(0, segment.indexOf('=')), segment.slice(segment.indexOf('=') + 1)];
            if (key === 'truncated') {
              expect(value, where).toBe('1');
              expect(segment, where).toBe(segments[segments.length - 1]);
            } else if (key === 'advisory') {
              for (const group of value === '' ? [] : value.split(',')) {
                const [advisory, members] = group.split(':');
                const listed = members!.split('+');
                // A group is whole: every rule of that advisory is in it.
                const expected = ids.filter((_, i) => advisoryOf(i) === advisory && i % 3 !== 2).map((id) => encodeURIComponent(id));
                expect(listed.sort(), `${where}: ${group}`).toEqual(expected.sort());
              }
            } else {
              for (const id of value === '' ? [] : value.split(',')) expect(encoded.has(id), `${where}: ${key} ${id}`).toBe(true);
            }
          }
        }
      }
    }
  });
});

describe('a probe hit inside a prerender', () => {
  beforeEach(resetProbeGlobals);

  // Next.js with Cache Components fails a build, or stops refreshing a cached page, that reads the clock or
  // a random value while it prerenders (`Date.now()`, `new Date()`, `Math.random()`, `crypto.randomUUID()`).
  // A matching rule, in monitor mode and with its detection reported, reads none of them.
  it('reads no clock or random value Next.js refuses, reporting on, and the detection still goes out', async () => {
    const lib = loadLib();
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-prerender-'));
    const sent: any[] = [];
    const fetchImpl = vi.fn(async (url: string, init: { body?: string }) => {
      if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      if (String(url).includes('/detections')) {
        sent.push(JSON.parse(String(init.body)));
        return new Response('{}', { status: 200 });
      }
      return new Response(JSON.stringify({ firewall: [], whitelists: [], whitelist_keys: {}, probes: [{ ...probeRule, mode: 'monitor' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const protection = await createProtection({
      siteUuid: '11111111-2222-4333-8444-555555555555',
      pulseAuth: 'the-secret-987',
      pulseRulesUrl: 'https://x.test/monitor/pulse',
      ruleFetchImpl: fetchImpl,
      fetchImpl,
      cacheDir,
      mode: 'block',
      refreshMs: 3_600_000,
      detectionFlushMs: 10,
      probes: true,
    } as never);
    const RealDate = Date;
    const reads: string[] = [];
    const spies = [
      vi.spyOn(RealDate, 'now').mockImplementation(function (this: unknown) { reads.push('Date.now()'); return 0; }),
      vi.spyOn(Math, 'random').mockImplementation(() => { reads.push('Math.random()'); return 0.5; }),
      vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => { reads.push('crypto.randomUUID()'); return '00000000-0000-4000-8000-000000000000'; }),
    ];
    (globalThis as any).Date = class extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) reads.push('new Date()');
        super(...(args as []));
      }
    };
    let value: string;
    try {
      value = lib.parse('too long');
    } finally {
      (globalThis as any).Date = RealDate;
      for (const spy of spies) spy.mockRestore();
    }
    try {
      expect(value).toBe('too long');
      expect(reads).toEqual([]);
      await vi.waitFor(() => expect(sent.flatMap((body) => body.detections)).toEqual(expect.arrayContaining([
        expect.objectContaining({ rule_id: 'P1', enforced: false, detected_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }),
      ])), { timeout: 3_000 });
    } finally {
      await protection.stop();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
