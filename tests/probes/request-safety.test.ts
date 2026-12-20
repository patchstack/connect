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
if (process.env.NO_BUILTIN_LOOKUP) process.getBuiltinModule = undefined;
import { EventEmitter } from 'node:events';
import { createProtection } from ${JSON.stringify('RUNTIME')};
const lib = (await import('./lib.cjs')).default;
const protection = await createProtection({
  rules: { firewall: [], experimental_probes: [{ id: 'P1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' },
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
  async syncRoute(res) { express4((req, res) => { lib.parse('too long'); res.end('ran'); })(request(), res); },
  async listeners(res) { express4((req, res) => { res.end(String(res.listenerCount('close'))); })(request(), res); },
  async plainNode(res) { protection.node({ inspectBody: false })(request(), res, () => { lib.parse('too long'); res.end('ran'); }); },
};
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

  it('blocks on Node versions without process.getBuiltinModule (before 20.16 and 22.3)', async () => {
    const { code, result, stderr } = await run('syncRoute', process.execPath, { NO_BUILTIN_LOOKUP: '1' });
    expect(code, stderr).toBe(0);
    expect(result.status).toBe(403);
    expect(result.events).toEqual([[true, false]]);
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
}, 120_000);
