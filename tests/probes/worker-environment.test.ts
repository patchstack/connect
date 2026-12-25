import { afterEach, describe, expect, it } from 'vitest';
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
});
