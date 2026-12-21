import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { createProtection } from '../../src/protect/runtime.js';
import { transformProbes } from '../../src/probes/transform.js';
import { configureProbes, probeStatus, ProbeBlockedError } from '../../src/protect/probes/runtime.js';
import { linkProbes, PROBE_DETECTION_INTERVAL_MS } from '../../src/protect/probes/link.js';
import { normalizeBundle } from '../../src/protect/rules/source.js';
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
    const before = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block' });
    expect(before.probeStatus()).toBeNull();
    await before.stop();
    const lib = loadLib();
    const off = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block', probes: false });
    expect(await (await inRequest(off, () => lib.parse('too long'))).text()).toBe('too long');
    await off.stop();
  });

  it('say once in the log that probe rules are active, and nothing where nothing is instrumented', async () => {
    const announced = Symbol.for('@patchstack/connect.probesAnnounced');
    delete (globalThis as any)[announced];
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const none = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block' });
      await none.stop();
      expect(info).not.toHaveBeenCalled();
      loadLib();
      const first = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block' });
      await first.stop();
      const again = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block' });
      await again.stop();
      expect(info.mock.calls).toEqual([['[patchstack] probe rules active (1 instrumented module)']]);
    } finally {
      info.mockRestore();
      delete (globalThis as any)[announced];
    }
  });

  it('apply by default where instrumented code has loaded, once per process', async () => {
    const lib = loadLib();
    const first = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block' });
    expect((await inRequest(first, () => lib.parse('too long'))).status).toBe(403);
    // A second guard in the same process leaves probe rules to the first, so none runs twice.
    const second = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block' });
    expect(second.probeStatus()).toBeNull();
    await second.stop();
    // Also from another copy of the runtime, as a second bundle in the same process carries one.
    const copy = await import('../../src/protect/runtime.js?copy' as string);
    expect(copy.createProtection).not.toBe(createProtection);
    const third = await copy.createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block' });
    expect(third.probeStatus()).toBeNull();
    await third.stop();
    await first.stop();
  });

  it('are not read at all without probes: no validation and no rejections', () => {
    const rejected: unknown[] = [];
    const bundle = { firewall: [], experimental_probes: [{ id: 'bad' }] };
    const off = normalizeBundle(bundle, { onRuleRejected: (r: unknown) => rejected.push(r) });
    expect(off).not.toHaveProperty('experimental_probes');
    expect(rejected).toEqual([]);
    const on = normalizeBundle(bundle, { probes: true, onRuleRejected: (r: unknown) => rejected.push(r) });
    expect(on.experimental_probes).toEqual([]);
    expect(rejected).toHaveLength(1);
  });

  it('activate in block mode, block inside a request with a 403, and report what they saw', async () => {
    const events: any[] = [];
    const lib = loadLib();
    const protection = await createProtection({
      rules: { firewall: [], experimental_probes: [probeRule] },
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
      rules: { firewall: [], experimental_probes: [probeRule] },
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
      rules: { firewall: [], experimental_probes: [probeRule] },
      mode: 'block',
      probes: { onProbe: (event) => events.push(event) },
    });
    // After an await: a promise continuation, whose rejection reaches the handler.
    const awaited = protection.fetch(async () => {
      await new Promise((r) => setTimeout(r, 1));
      return new Response(String(lib.parse('too long')));
    });
    expect((await awaited(new Request('https://app.test/a'))).status).toBe(403);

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
      [false, true, '/b'],
      [false, true, '/c'],
    ]);
    await protection.stop();
  });

  it('stop blocking once a Node response has ended', async () => {
    const lib = loadLib();
    const protection = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block', probes: true });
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

  it('block in a fetch handler where async_hooks is a stand-in that makes a new resource per call', async () => {
    const real = process.getBuiltinModule;
    process.getBuiltinModule = ((id: string) =>
      id === 'node:async_hooks' ? { ...real.call(process, id), executionAsyncResource: () => Object.create(null) } : real.call(process, id)) as typeof real;
    try {
      resetProbeGlobals();
      const lib = loadLib();
      const protection = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block', probes: true });
      const handler = protection.fetch(async () => {
        await new Promise((r) => setTimeout(r, 1));
        return new Response(lib.parse('too long'));
      });
      expect((await handler(new Request('http://x/a'))).status).toBe(403);
      await protection.stop();
    } finally {
      process.getBuiltinModule = real;
    }
  });

  it('block inside express and node middleware chains', async () => {
    const lib = loadLib();
    const protection = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block', probes: true });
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
    const protection: any = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block', probes: true });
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

  it('install the Node server seam with probes on Node, unless told not to', async () => {
    const http = await import('node:http');
    const marked = () => Object.getOwnPropertySymbols(http.Server.prototype.emit).some((s) => s.description === '@patchstack/connect.probeServerSeam');
    loadLib();
    const protection = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block', probes: true });
    expect(marked()).toBe(true);
    await protection.stop();
  });

  it('run each Nitro request as a probe request through the runtime plugin', async () => {
    const lib = loadLib();
    const protection = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block', probes: true });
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
    const protection = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'monitor' as never, probes: true });
    expect(await (await inRequest(protection, () => lib.parse('too long'))).text()).toBe('too long');
    expect(probeStatus()!.stats.violations).toBeGreaterThan(0);
    await protection.stop();
  });

  it('reject malformed probe rules without affecting the request rules', async () => {
    const rejected: unknown[] = [];
    const lib = loadLib();
    const protection = await createProtection({
      rules: { firewall: [], experimental_probes: [{ ...probeRule, check: { on: 'arg:0', type: 'regex', value: '/(a+)+$/' } }] },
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
    const first = await createProtection({ rules: { firewall: [], experimental_probes: [probeRule] }, mode: 'block', probes: true });
    const second = await createProtection({ rules: { firewall: [], experimental_probes: [] }, mode: 'block', probes: true });
    expect((await inRequest(second, () => lib.parse('too long'))).status).toBe(403);
    await second.stop();
    expect((await inRequest(first, () => lib.parse('too long'))).status).toBe(403);
    await first.stop();
    expect(await (await inRequest(first, () => lib.parse('too long'))).text()).toBe('too long');
  });

  it('arrive from the rules API, and survive on the cached bundle when it fails', async () => {
    const original = globalThis.fetch;
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-cache-'));
    const bundle = { firewall: [], whitelists: [], whitelist_keys: {}, experimental_probes: [probeRule] };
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

  it('claim the probe capability and say which probe rules took effect on the rules fetch', async () => {
    loadLib();
    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-pulse-'));
    const pending = { ...probeRule, id: 'P2', probe: { package: 'not-loaded', function: 'f' } };
    const bundle = { firewall: [], whitelists: [], whitelist_keys: {}, experimental_probes: [probeRule, pending] };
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
      expect(calls[0]!['X-Patchstack-Probes']).toBe('experimental-1');
      await protection.refresh!();
      expect(calls.at(-1)!['X-Patchstack-Probe-Rules']).toBe('active=P1;pending=P2;unsupported=;rejected=');
      await protection.stop();

      calls.length = 0;
      const without = await createProtection({ ...(options as object), probes: false } as never);
      expect(calls[0]).not.toHaveProperty('X-Patchstack-Probes');
      expect(calls[0]).not.toHaveProperty('X-Patchstack-Probe-Rules');
      await without.stop();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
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
