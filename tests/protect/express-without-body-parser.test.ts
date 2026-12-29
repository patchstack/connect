import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { runProtect, runVerify } from '../../src/protect/install/index.js';

// An Express app that reads no request body (a GET-only API) has no parser to register the guard after.
// `protect` puts the guard straight after `express()`, before every route, and `--check` accepts it there.
// The guard screens the query, headers and path without a parser, and a body only once one parsed it.

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const typescriptDir = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));

function app(server: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-express-no-parser-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'api', main: 'server.js', dependencies: { express: '5' } }));
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(typescriptDir, join(dir, 'node_modules', 'typescript'), 'dir');
  writeFileSync(join(dir, 'server.js'), server);
  return dir;
}

const GET_ONLY = [
  "const express = require('express');",
  "const cors = require('cors');",
  '',
  'const app = express();',
  'app.use(cors());',
  "app.get('/items', (req, res) => res.json({ items: [] }));",
  "app.get('/items/:id', (req, res) => res.json({ id: req.params.id }));",
  '',
  'app.listen(3000);',
  '',
].join('\n');

describe('an Express app with no body parser', () => {
  it('is judged on its source: a comment naming a parser and a folder of images change nothing', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = app(GET_ONLY.replace("const app = express();", "// no express.json() here: req.body is never read\nconst app = express();"));
    mkdirSync(join(dir, 'public'));
    for (let i = 0; i < 2100; i++) writeFileSync(join(dir, 'public', `${i}.png`), '');
    runProtect(dir, { probes: false });
    expect(readFileSync(join(dir, 'server.js'), 'utf8')).toContain('app.use(patchstackMiddleware);');
  });

  it.each([
    ['on a route', [...GET_ONLY.split('\n').slice(0, 6), "app.post('/login', express.json(), (req, res) => res.json({}));", 'app.listen(3000);', ''].join('\n'), {}],
    ['held in a variable', GET_ONLY.replace('app.use(cors());', 'const parse = express.json();\napp.use(parse);'), {}],
    ['in a router file', GET_ONLY.replace('app.use(cors());', "app.use('/api', require('./api'));"), { 'api.js': "const r = require('express').Router();\nr.use(require('express').json());\nr.post('/x', (req, res) => res.json(req.body));\nmodule.exports = r;\n" }],
  ])('keeps the guard for a parser it must follow when the parser is %s: wired by hand, not before it', (_shape, server, extra) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = app(server);
    for (const [name, text] of Object.entries(extra as Record<string, string>)) writeFileSync(join(dir, name), text);
    runProtect(dir, { probes: false });
    expect(readFileSync(join(dir, 'server.js'), 'utf8')).not.toContain('app.use(patchstackMiddleware);');
    expect(runVerify(dir).wired).toBe(false);
  });

  it('gets the guard after express(), before every route, and --check passes', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = app(GET_ONLY);
    runProtect(dir, { probes: false });
    const lines = readFileSync(join(dir, 'server.js'), 'utf8').split('\n');
    const registered = lines.findIndex((line) => line.trim() === 'app.use(patchstackMiddleware);');
    expect(registered).toBeGreaterThan(lines.indexOf('const app = express();'));
    expect(registered).toBeLessThan(lines.indexOf('app.use(cors());'));
    expect(lines[0]).toMatch(/require\("\.\/patchstack\/guard\.cjs"\)/);

    const verified = runVerify(dir);
    expect(verified.checks.filter((check) => !check.ok && !check.unverifiable).map((check) => check.label))
      .not.toEqual(expect.arrayContaining([expect.stringMatching(/guard registered|every route registered after the guard/)]));
    expect(verified.checks.find((check) => check.label === 'guard registered on the Express app')?.ok).toBe(true);
    expect(verified.checks.find((check) => check.label === 'every route registered after the guard')?.ok).toBe(true);
  });

  it('keeps waiting for a parser where the app has one', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = app(GET_ONLY.replace('app.use(cors());', 'app.use(cors());\napp.use(express.json());'));
    runProtect(dir, { probes: false });
    const lines = readFileSync(join(dir, 'server.js'), 'utf8').split('\n');
    expect(lines.findIndex((line) => line.trim() === 'app.use(patchstackMiddleware);'))
      .toBeGreaterThan(lines.indexOf('app.use(express.json());'));
  });

  it('screens the query with no parser registered: a query rule blocks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-express-no-parser-guard-'));
    dirs.push(dir);
    const rules = JSON.stringify({
      firewall: [{ id: 'query', rule_v2: [{ parameter: 'get.q', match: { type: 'equals', value: 'deny' } }] }],
      whitelists: [], whitelist_keys: {},
    });
    const runtime = new URL('../../src/protect/runtime.js', import.meta.url).href;
    const sentinel = new URL('../../src/protect/verify-sentinel.js', import.meta.url).href;
    writeFileSync(join(dir, 'protect.mjs'), `export { createProtection, startGuardProbeRules } from ${JSON.stringify(runtime)};\nexport { sentinelAnswer, VERIFY_HEADER } from ${JSON.stringify(sentinel)};\n`);
    writeFileSync(join(dir, 'rules.json'), rules);
    const source = readFileSync(new URL('../../src/protect/templates/express-guard.js', import.meta.url), 'utf8')
      .replace('"@patchstack/connect/protect"', '"./protect.mjs"');
    writeFileSync(join(dir, 'guard.mjs'), source);
    const guard = await import(pathToFileURL(join(dir, 'guard.mjs')).href);

    const server = express();
    server.use(guard.patchstackMiddleware);
    server.get('/items', (req, res) => { res.json({ q: req.query.q ?? null }); });
    const listening = server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => listening.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
    try {
      const fine = await fetch(`${base}/items?q=ok`);
      expect([fine.status, await fine.json()]).toEqual([200, { q: 'ok' }]);
      expect((await fetch(`${base}/items?q=deny`)).status).toBe(403);
    } finally {
      listening.close();
      listening.closeAllConnections?.();
    }
  });
});
