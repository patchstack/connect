import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transformProbes } from '../../src/probes/transform.js';
import { configureProbes } from '../../src/protect/probes/runtime.js';
import { createProtection } from '../../src/protect/runtime.js';
import { resetProbeGlobals } from './helpers.js';

// A guard built twice in one process (a Next.js app builds it in two layers): the first protection holds
// the probe rules, and a route the second one wraps blocks under them from its first request.

function loadLib(): { parse(s: string): string } {
  const dir = '/app/node_modules/lib';
  const out = transformProbes('exports.parse = function parse(s) { return s; };', { file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

const probeRule = { id: 'P1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' };
const post = () => new Request('https://app.test/upload', { method: 'POST' });

describe('a second protection in the process', () => {
  beforeEach(() => {
    resetProbeGlobals();
    configureProbes({ report: () => {} });
  });

  it('blocks in the routes it wraps under the probe rules the first one holds', async () => {
    const lib = loadLib();
    const first = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    const second = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    try {
      expect(second.probeStatus()).toBeNull();
      const wrapped = await second.probeRequest(post(), async () => new Response(lib.parse('too long')));
      expect(wrapped).toBeInstanceOf(Response);
      expect((wrapped as Response).status).toBe(403);
      expect((await second.fetch(async () => new Response(lib.parse('too long')))(post())).status).toBe(403);
      expect(await (await second.fetch(async () => new Response(lib.parse('ok')))(post())).text()).toBe('ok');
    } finally {
      await second.stop();
      await first.stop();
    }
  });

  it('blocks in an Express route behind callback middleware that the second one guards', async () => {
    const lib = loadLib();
    const express = (await import('express')).default;
    const first = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    const second = await createProtection({ rules: { firewall: [] }, mode: 'block' });
    const app = express();
    app.use(second.express());
    app.use(express.static(join(tmpdir(), 'patchstack-no-such-folder')));
    app.use((_req: any, _res: any, next: any) => setImmediate(next));
    app.get('/sync', (req: any, res: any) => res.send(lib.parse(String(req.query.q))));
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      expect((await fetch(`http://127.0.0.1:${port}/sync?q=ok`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/sync?q=too%20long`)).status).toBe(403);
    } finally {
      server.close();
      server.closeAllConnections?.();
      await second.stop();
      await first.stop();
    }
  });

  it('leaves its requests alone once no protection holds probe rules, or with probes off', async () => {
    const lib = loadLib();
    const off = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block', probes: false });
    expect(await (await off.fetch(async () => new Response(lib.parse('too long')))(post())).text()).toBe('too long');
    const first = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    const second = await createProtection({ rules: { firewall: [], probes: [probeRule] }, mode: 'block' });
    expect(await (await off.fetch(async () => new Response(lib.parse('too long')))(post())).text()).toBe('too long');
    await first.stop();
    expect(await (await second.fetch(async () => new Response(lib.parse('too long')))(post())).text()).toBe('too long');
    await second.stop();
    await off.stop();
  });
});
