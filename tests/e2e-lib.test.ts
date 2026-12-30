import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filesWithProbes, keyParts, ruleActive, selfTestFromLog, startRulesService } from '../scripts/e2e/lib.mjs';
import { apps } from '../scripts/e2e/apps.mjs';

// The helpers of the weekly end-to-end run (scripts/e2e/run.mjs). The run itself installs from the
// registry and is not part of this suite.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the end-to-end helpers', () => {
  it('find the files of a browser output that carry probes, and none in a folder that is not there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-e2e-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'assets', 'chunks'), { recursive: true });
    writeFileSync(join(dir, 'assets', 'index.js'), 'console.log(1);');
    writeFileSync(join(dir, 'assets', 'chunks', 'a.js'), 'var __patchstack_probes = globalThis.x;');
    writeFileSync(join(dir, 'index.html'), '<html></html>');
    expect(filesWithProbes(dir)).toEqual(['assets/chunks/a.js']);
    expect(filesWithProbes(join(dir, 'missing'))).toEqual([]);
  });

  it('read the self-test result from a startup log, and null where there is none', () => {
    expect(selfTestFromLog('[patchstack] probes self-test: working (load-time hooks)\n')).toBe('working');
    expect(selfTestFromLog('x\n[patchstack] probe self-test=hooks_missing\n')).toBe('hooks_missing');
    expect(selfTestFromLog('[patchstack] self-test: not_instrumented')).toBe('not_instrumented');
    expect(selfTestFromLog('[patchstack] guard ready')).toBe(null);
  });

  it('serve a site its probe rules for the site key, and record what the guard reports', async () => {
    const service = await startRulesService({ siteUuid: 'site-1', key: 'local-secret-42' });
    try {
      const base = `http://127.0.0.1:${service.port}/monitor/pulse`;
      const { secret, id } = keyParts('local-secret-42');
      expect({ secret, id }).toEqual({ secret: 'local-secret', id: '42' });
      expect((await fetch(`${base}/token`, { method: 'POST', body: JSON.stringify({ client_id: id, client_secret: 'wrong' }) })).status).toBe(401);
      const token = (await (await fetch(`${base}/token`, { method: 'POST', body: JSON.stringify({ client_id: id, client_secret: secret }) })).json()).access_token;
      const version = service.set([{ id: 'r1' }]);
      const read = (site: string, auth = `Bearer ${token}`) =>
        fetch(`${base}/rules/${site}`, { headers: { authorization: auth, 'x-patchstack-probes': '1.0', 'x-patchstack-probe-rules': 'active=r1;rejected=' } });
      expect((await read('site-1', 'Bearer nope')).status).toBe(401);
      expect((await read('other')).status).toBe(404);
      const served = await read('site-1');
      expect(served.status).toBe(200);
      expect((await served.json()).probes).toEqual([{ id: 'r1' }]);
      const firewallVersion = service.setFirewall([{ id: 'f1' }]);
      expect(firewallVersion).toBe(version + 1);
      expect((await (await read('site-1')).json()).firewall).toEqual([{ id: 'f1' }]);
      expect(ruleActive(service.polls(), version, 'r1')).toBe(true);
      expect(ruleActive(service.polls(), version + 2, 'r1')).toBe(false);
      expect(ruleActive(service.polls(), version, 'r')).toBe(false);
      await fetch(`http://127.0.0.1:${service.port}/monitor/pulse/manifest`, { method: 'POST', body: '{}' });
      expect(service.other()).toEqual([{ method: 'POST', path: '/monitor/pulse/manifest', length: 2 }]);
    } finally {
      await service.close();
    }
  });

  it('cover the frameworks the weekly run names', () => {
    expect(Object.keys(apps).sort()).toEqual(['astro', 'express', 'fastify', 'hono', 'koa', 'nest', 'nest10', 'nest11', 'next', 'nuxt', 'vite-express']);
    for (const app of Object.values(apps) as { files: Record<string, string>; guard?: unknown }[]) {
      const placeholders = Object.values(app.files).some((text) => text.includes('/*GUARD_IMPORT*/'));
      expect(placeholders).toBe(app.guard !== undefined);
    }
  });
});
