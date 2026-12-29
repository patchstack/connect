import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runProtect, runVerify } from '../../src/protect/install/index.js';

// The Express guard screens a request body only once a parser has put it on `req.body`. A handler that
// reads the body itself (tRPC's adapter, graphql-http, better-auth's handler, a raw stream) gets bodies the
// guard never saw, so `--check` names those routes and does not report the app as fully wired.

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const typescriptDir = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const LABEL = 'request bodies screened on every route';

function checked(lines: string[], extra: Record<string, string> = {}) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const dir = mkdtempSync(join(tmpdir(), 'ps-express-bodies-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'api', main: 'server.js', dependencies: { express: '5' } }));
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(typescriptDir, join(dir, 'node_modules', 'typescript'), 'dir');
  writeFileSync(join(dir, 'server.js'), [...lines, 'app.listen(3000);', ''].join('\n'));
  for (const [name, text] of Object.entries(extra)) writeFileSync(join(dir, name), text);
  runProtect(dir, { probes: false });
  const report = runVerify(dir);
  return { report, bodies: report.checks.find((check) => check.label === LABEL) };
}

const HEAD = ["const express = require('express');", 'const app = express();'];

describe('an Express handler that reads the request body itself', () => {
  it.each([
    [
      'tRPC',
      ["const { createExpressMiddleware } = require('@trpc/server/adapters/express');", ...HEAD, "app.use('/trpc', createExpressMiddleware({ router }));"],
      '/trpc (server.js:, tRPC)',
      'add `app.use(express.json())` above the guard: tRPC reads the parsed body',
    ],
    [
      'graphql-http',
      ["const { createHandler } = require('graphql-http/lib/use/express');", ...HEAD, "app.all('/graphql', createHandler({ schema }));"],
      '/graphql (server.js:, graphql-http)',
      'graphql-http reads the parsed body',
    ],
    [
      'better-auth',
      ["const { toNodeHandler } = require('better-auth/node');", ...HEAD, "app.all('/api/auth/{*any}', toNodeHandler(auth));"],
      '/api/auth/{*any} (server.js:, better-auth)',
      'where a handler reads the request stream, those bodies stay unscreened',
    ],
    [
      'a raw stream',
      [...HEAD, "app.post('/hook', async (req, res) => {", '  let raw = "";', '  for await (const chunk of req) raw += chunk;', '  res.send(raw);', '});'],
      '/hook (server.js:)',
      'where a handler reads the request stream, those bodies stay unscreened',
    ],
    [
      'req.on("data")',
      [...HEAD, "app.put('/upload', function (request, response) {", "  request.on('data', (chunk) => {});", '  response.end();', '});'],
      '/upload (server.js:)',
      'stay unscreened',
    ],
  ])('%s: --check names the route and fails', (_name, lines, route, advice) => {
    const { report, bodies } = checked(lines);
    expect(report.wired).toBe(false);
    expect(bodies?.ok).toBe(false);
    // The line is the wired file's: `protect` added the guard's lines above it.
    const [path, rest] = route.split(' (server.js:');
    expect(bodies?.hint).toMatch(new RegExp(`${path!.replace(/[{}*]/g, '\\$&')} \\(server\\.js:\\d+${rest!.slice(0, -1).replace(/[{}*]/g, '\\$&')}\\)`));
    expect(bodies?.hint).toContain(advice);
  });

  it('is found in a router file, with a stream read outside a route named by its line', () => {
    const { report, bodies } = checked([...HEAD, "app.use('/api', require('./api'));", "app.get('/items', (req, res) => res.json([]));"], {
      'api.js': "const r = require('express').Router();\nr.post('/raw', (req, res) => req.pipe(res));\nmodule.exports = r;\n",
      'proxy.js': "module.exports = (req, target) => req.pipe(target);\n",
    });
    expect(report.wired).toBe(false);
    expect(bodies?.hint).toContain('/raw (api.js:2)');
    expect(bodies?.hint).toContain('a handler (proxy.js:1)');
  });

  it('a GET-only app passes, with no line for bodies', () => {
    const { report, bodies } = checked([...HEAD, "app.get('/items', (req, res) => res.json({ q: req.get('x-q') }));", "app.get('/items/:id', (req, res) => res.json({ id: req.params.id }));"]);
    expect(bodies).toBeUndefined();
    expect(report.wired).toBe(true);
  });

  it('a body-parser app passes, tRPC mounted after it included', () => {
    const { report, bodies } = checked([
      "const { createExpressMiddleware } = require('@trpc/server/adapters/express');",
      ...HEAD,
      'app.use(express.json());',
      "app.post('/items', (req, res) => res.json(req.body));",
      "app.use('/trpc', createExpressMiddleware({ router }));",
    ]);
    expect(bodies).toBeUndefined();
    expect(report.wired).toBe(true);
  });
});
