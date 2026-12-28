import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { createProtection } from '../../src/protect/runtime.js';
import { resetProbeGlobals } from './helpers.js';

// On Cloudflare Workers the settings often arrive only as the environment the fetch handler is handed,
// not in process.env: PATCHSTACK_PROBES=0 there switches the probe rules off from that request on.

const KEY = Symbol.for('patchstack.connect.host-environment');

function load(source: string): any {
  const dir = '/app/node_modules/lib';
  const out = transformProbes(source, { file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[KEY];
  resetProbeGlobals();
});

describe('a Worker\'s environment bindings', () => {
  it('switch probe rules off with PATCHSTACK_PROBES=0 handed to the fetch handler', async () => {
    resetProbeGlobals();
    const lib = load('exports.parse = function parse(s) { return s; };');
    const protection = await createProtection({
      rules: { firewall: [], probes: [{ id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }] },
      mode: 'block',
      probes: { report: null },
    } as never);
    const handler = protection.fetch(async (req: Request) => new Response(lib.parse(await req.text())));
    const send = (env: Record<string, string>) => handler(new Request('http://app.test/x', { method: 'POST', body: 'too long' }), env, {});
    expect((await send({})).status).toBe(403);
    const off = await send({ PATCHSTACK_PROBES: '0' });
    expect({ status: off.status, body: await off.text() }).toEqual({ status: 200, body: 'too long' });
    await protection.stop?.();
  });

  it('keep the rules of the latest refresh when PATCHSTACK_PROBES first appears in them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-worker-env-'));
    const ruleFor = (id: string) => ({ id, title: id, rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: id } }] });
    const served = [ruleFor('first'), ruleFor('second')];
    let fetches = 0;
    const fetchImpl = async (url: unknown) => {
      if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      const body = JSON.stringify({ firewall: [served[Math.min(fetches, served.length - 1)]], whitelists: [], enforcement: 'block' });
      fetches++;
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json', etag: `"${fetches}"` } });
    };
    const protection: any = await createProtection({
      siteUuid: '11111111-2222-4333-8444-555555555555', pulseAuth: 'fixture-secret', pulseRulesUrl: 'https://rules.test/monitor/pulse',
      ruleFetchImpl: fetchImpl, fetchImpl, reportDetections: false, cacheDir: dir, mode: 'block', refreshMs: 3_600_000,
    } as never);
    try {
      await protection.refresh();
      const handler = protection.fetch(async () => new Response('ok'));
      const send = async (q: string, env: Record<string, string>) => (await handler(new Request(`http://app.test/x?q=${q}`), env, {})).status;
      expect({ first: await send('first', {}), second: await send('second', {}) }).toEqual({ first: 200, second: 403 });
      // The switch changes the probe rules only: the refreshed rule set stays in force.
      const off = { PATCHSTACK_PROBES: '0' };
      expect({ first: await send('first', off), second: await send('second', off) }).toEqual({ first: 200, second: 403 });
    } finally {
      await protection.stop?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
