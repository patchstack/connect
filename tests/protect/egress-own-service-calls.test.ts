import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProtection } from '../../src/protect/runtime.js';

// The guard's own calls to the service it is configured with go beneath its own egress screen: a rules
// service on a loopback address (local development) is refused for the application's calls, and still
// answers every refresh. The service runs in a process of its own: a server in this process is the
// application calling itself, which the screen never refuses.

const SERVICE = `
const http = require('node:http');
let rules = 0;
const server = http.createServer((req, res) => {
  if (req.url.endsWith('/token')) {
    req.resume();
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
  }
  if (req.url.includes('/rules/')) {
    rules++;
    const firewall = [{ id: 'own-' + rules, phase: 'request', action: 'block', rule_v2: [{ parameter: 'get.q', match: { type: 'contains', value: 'probe-' + rules } }] }];
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ firewall, whitelists: [], whitelist_keys: {} }));
  }
  if (req.url === '/count') return res.end(String(rules));
  res.end('app');
});
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
`;

let child: ChildProcess;
let port = 0;
let cacheDir = '';

beforeAll(async () => {
  child = spawn(process.execPath, ['-e', SERVICE], { stdio: ['ignore', 'pipe', 'inherit'] });
  port = await new Promise<number>((resolve, reject) => {
    child.stdout!.once('data', (chunk) => resolve(Number(String(chunk).trim())));
    child.once('error', reject);
  });
  cacheDir = mkdtempSync(join(tmpdir(), 'ps-own-calls-'));
});

afterAll(() => {
  child?.kill();
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("the guard's own calls under its egress screen", () => {
  it('reach a loopback rules service on every refresh, while the application is still refused there', async () => {
    const protection: any = await createProtection({
      siteUuid: '11111111-2222-4333-8444-555555555555',
      pulseAuth: 'the-secret-987',
      pulseRulesUrl: `http://127.0.0.1:${port}/monitor/pulse`,
      egress: true,
      reportDetections: false,
      reportFirewallLog: false,
      cacheDir,
      mode: 'block',
      refreshMs: 3_600_000,
    } as never);
    try {
      const ids = () => protection.rules.request.map((rule: { id: string }) => rule.id);
      expect(protection.ruleSource).toMatchObject({ ok: true, origin: 'api' });
      expect(ids()).toContain('own-1');
      for (const n of [2, 3, 4]) {
        await protection.refresh();
        expect(protection.ruleSource).toMatchObject({ ok: true, origin: 'api' });
        // Each refresh reached the service, and the rules it delivered are the ones in force.
        expect(ids()).toContain(`own-${n}`);
        expect(ids()).not.toContain(`own-${n - 1}`);
      }
      // The application's own call to the same address is refused as before.
      await expect(fetch(`http://127.0.0.1:${port}/count`)).rejects.toThrow(/disallowed address/);
    } finally {
      await protection.stop();
    }
    // With the guard gone, the service says how many rule fetches it answered.
    expect(await (await fetch(`http://127.0.0.1:${port}/count`)).text()).toBe('4');
  });
});
