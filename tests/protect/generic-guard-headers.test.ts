import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';

// Koa's `app.callback()` and a plain node:http handler read the request body themselves. The generic guard's
// `patchstackHeadersMiddleware` screens them without taking it: query, path, header and cookie rules apply,
// rules on the body do not, and the app still gets every byte.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const equals = (parameter: string, value: string) => ({ parameter, match: { type: 'equals', value } });
const RULES = JSON.stringify({
  firewall: [
    { id: 'query', rule_v2: [equals('get.q', 'deny')] },
    { id: 'body', rule_v2: [equals('post.q', 'deny')] },
  ],
  whitelists: [], whitelist_keys: {},
});

async function loadGuard(name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ps-generic-headers-'));
  dirs.push(dir);
  const runtime = new URL('../../src/protect/runtime.js', import.meta.url).href;
  const sentinel = new URL('../../src/protect/verify-sentinel.js', import.meta.url).href;
  writeFileSync(join(dir, 'protect.mjs'), `export { createProtection, startGuardProbeRules } from ${JSON.stringify(runtime)};\nexport { sentinelAnswer, VERIFY_HEADER } from ${JSON.stringify(sentinel)};\n`);
  writeFileSync(join(dir, 'rules.json'), RULES);
  let source = readFileSync(new URL(`../../src/protect/templates/${name}`, import.meta.url), 'utf8');
  writeFileSync(join(dir, 'rules-stub.mjs'), `export default ${RULES};\n`);
  source = source.replace('"@patchstack/connect/protect"', '"./protect.mjs"').replace(/from "\.\/rules\.json"/, 'from "./rules-stub.mjs"');
  if (name.endsWith('.ts')) source = transformSync(source, { loader: 'ts', format: 'esm' }).code;
  const guardFile = 'guard.mjs';
  writeFileSync(join(dir, guardFile), source);
  const guard = await import(pathToFileURL(join(dir, guardFile)).href);
  return guard;
}

describe.each(['generic-guard.js', 'generic-guard.ts'])('%s patchstackHeadersMiddleware and patchstackKoa', (name) => {
  it('applies query rules to a handler that reads its own body, and leaves the body to it', async () => {
    const guard = await loadGuard(name);
    const handler = (req: any, res: any) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk; });
      req.on('end', () => res.end(`read ${body}`));
    };
    const server = createServer((req, res) => guard.patchstackHeadersMiddleware(req, res, () => handler(req, res)));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    try {
      const fine = await fetch(`${base}/?q=ok`, { method: 'POST', headers: form, body: 'q=ok' });
      expect([fine.status, await fine.text()]).toEqual([200, 'read q=ok']);
      expect((await fetch(`${base}/?q=deny`, { method: 'POST', headers: form, body: 'q=ok' })).status).toBe(403);
      // The documented limit: a rule on the body does not apply here.
      const body = await fetch(`${base}/?q=ok`, { method: 'POST', headers: form, body: 'q=deny' });
      expect([body.status, await body.text()]).toEqual([200, 'read q=deny']);
    } finally {
      server.close();
      server.closeAllConnections?.();
      (await guard.getProtection()).stop();
    }
  });

  it('patchstackKoa screens the query and the body the parser kept or parsed, and passes a clean request on', async () => {
    const guard = await loadGuard(name);
    const ctx = (method: string, url: string, request: { rawBody?: unknown; body?: unknown } = {}, host: string | undefined = 'app.test') => ({
      method, protocol: 'http', host, originalUrl: url, path: url.split('?')[0], search: url.includes('?') ? '?' + url.split('?')[1] : '', req: {},
      headers: { ...(host === undefined ? {} : { host }), 'content-type': 'application/x-www-form-urlencoded', 'content-length': '4' },
      request, get: () => '', set: () => {}, status: 404, type: '', body: undefined as unknown,
    });
    const run = async (c: ReturnType<typeof ctx>) => {
      let passed = false;
      await guard.patchstackKoa(c, async () => { passed = true; });
      return passed ? 'passed' : c.status;
    };
    try {
      expect(await run(ctx('POST', '/?q=ok', { rawBody: 'q=ok' }))).toBe('passed');
      expect(await run(ctx('GET', '/?q=deny'))).toBe(403);
      // koa-bodyparser and @koa/bodyparser keep the raw body.
      expect(await run(ctx('POST', '/?q=ok', { rawBody: 'q=deny' }))).toBe(403);
      // koa-body keeps only what it parsed, JSON and form alike; a parser may parse a GET body too.
      expect(await run(ctx('POST', '/?q=ok', { body: { q: 'deny' } }))).toBe(403);
      expect(await run(ctx('GET', '/?q=ok', { body: { q: 'deny' } }))).toBe(403);
      expect(await run(ctx('GET', '/?q=ok', { body: {} }))).toBe('passed');
      // Whatever the Host, and for a method a Request refuses, the rules still run.
      for (const host of ['a b', 'a.example:99999', '', undefined]) expect(await run(ctx('GET', '/?q=deny', {}, host))).toBe(403);
      expect(await run(ctx('TRACE', '/?q=deny'))).toBe(403);
      expect(await run(ctx('TRACE', '/?q=ok'))).toBe('passed');
      expect(await run(ctx('GET', '/x?q=ok', {}, 'a b'))).toBe('passed');
      // A request that cannot be put to the rules is refused.
      const bad = ctx('GET', '/?q=ok');
      (bad.headers as Record<string, string>)['bad header'] = 'x';
      expect(await run(bad)).toBe(403);
      // Uploaded files are not screened.
      expect(await run(ctx('POST', '/?q=ok'))).toBe('passed');
    } finally {
      (await guard.getProtection()).stop();
    }
  });
});
