import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `protect` exits 1 where it wired nothing into the server: the steps it printed are still to do.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = join(root, 'dist', 'cli.js');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-protect-exit-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const protect = (dir: string) => spawnSync(process.execPath, [cli, 'protect', '--no-probes'], {
  cwd: dir, encoding: 'utf8', timeout: 60_000,
  env: { ...process.env, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
});

describe.skipIf(!existsSync(cli))('protect, where it wires nothing', () => {
  it('exits 1 with the plan for a framework whose entry it cannot establish', () => {
    const dir = project({
      'package.json': JSON.stringify({ name: 'app', type: 'module', dependencies: { '@tanstack/react-start': '^1.168.0' } }),
      'node_modules/@tanstack/react-start/package.json': JSON.stringify({ name: '@tanstack/react-start', exports: { './package.json': './package.json', './server-entry': { import: './server.js' } } }),
      'vite.config.ts': "import { defineConfig } from 'vite';\nimport { tanstackStart } from '@tanstack/react-start/plugin/vite';\nimport options from './options';\nexport default defineConfig(options);\n",
    });
    const run = protect(dir);
    expect(run.status, run.stdout).toBe(1);
    expect(run.stdout).toContain('patchstack protect: to finish by hand:');
    expect(run.stdout).toContain('the guard is not wired into the server yet ✗');
  });

  it('exits 1 with the generic guard scaffolded beside a server it found', () => {
    const dir = project({
      'package.json': JSON.stringify({ name: 'app', scripts: { start: 'node server.js' }, dependencies: { koa: '^3.0.0' } }),
      'server.js': "const Koa = require('koa');\nconst app = new Koa();\napp.listen(3000);\n",
    });
    const run = protect(dir);
    expect(run.status, run.stdout).toBe(1);
    expect(run.stdout).toContain('the guard is not wired into the server yet ✗');
    // Wired by hand as the plan says: `--check` passes, and so does every later run.
    writeFileSync(join(dir, 'server.js'), "const { patchstackKoa } = require('./patchstack/guard.cjs');\nconst Koa = require('koa');\nconst app = new Koa();\napp.use(patchstackKoa);\napp.listen(3000);\n");
    const check = spawnSync(process.execPath, [cli, 'protect', '--check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' } });
    expect(check.status, check.stdout).toBe(0);
    const again = protect(dir);
    expect(again.status, again.stdout).toBe(0);
    expect(again.stdout).not.toContain('the guard is not wired into the server yet');
  });

  it.each([
    ['AdonisJS', { '@adonisjs/core': '^7.0.0' }],
    ['Directus', { directus: '^12.0.0' }],
    ['standalone Nitro', { nitro: '^3.0.0' }],
  ])('exits 1 for %s, a server with no entry it can wire', (_name, dependencies) => {
    const dir = project({ 'package.json': JSON.stringify({ name: 'app', type: 'module', dependencies }) });
    const run = protect(dir);
    expect(run.status, run.stdout).toBe(1);
    expect(run.stdout).toContain('the guard is not wired into the server yet ✗');
  });

  it('prints the Nitro middleware and module for standalone Nitro, and exits 0 once the middleware is there', () => {
    // Nitro's Vite layout: `nitro()` in vite.config, the server code in server/.
    const dir = project({
      'package.json': JSON.stringify({ name: 'app', type: 'module', scripts: { build: 'vite build' }, dependencies: { nitro: '^3.0.0' }, devDependencies: { vite: '^8.0.0' } }),
      'vite.config.ts': 'import { defineConfig } from "vite";\nimport { nitro } from "nitro/vite";\nexport default defineConfig({ plugins: [nitro()] });\n',
      'nitro.config.ts': 'import { defineConfig } from "nitro";\nexport default defineConfig({ serverDir: "./server" });\n',
      'server/routes/cap.ts': 'export default () => "ok";\n',
    });
    const run = protect(dir);
    expect(run.stdout).toContain('• Nitro:            server/middleware/0.patchstack.ts');
    expect(run.stdout).toContain('modules: [patchstackProbesNitro()]');
    const line = run.stdout.split('\n').find((text) => text.includes('import { protectFetch } from'))!.trim();
    mkdirSync(join(dir, 'server/middleware'));
    writeFileSync(join(dir, 'server/middleware/0.patchstack.ts'), `${line}\nimport { defineMiddleware, toResponse } from "nitro/h3";\nexport default defineMiddleware((event, next) => protectFetch(async () => toResponse(await next(), event))(event.req));\n`);
    const again = protect(dir);
    expect(again.status, again.stdout).toBe(0);
  });

  it('prints a Directus hook extension, and passes --check and exits 0 once it is there', () => {
    const dir = project({
      'package.json': JSON.stringify({ name: 'app', scripts: { start: 'directus start' }, dependencies: { directus: '^12.0.0' } }),
    });
    const run = protect(dir);
    expect(run.status, run.stdout).toBe(1);
    expect(run.stdout).toContain('• Directus:');
    // The preload screens requests only through a mounted adapter, which Directus has no place for.
    expect(run.stdout).toContain('The `@patchstack/connect/register` preload alone screens no requests: it adds dormant probes, with PATCHSTACK_PROBES=1.');
    // The files exactly as printed: each path line is followed by its content.
    const lines = run.stdout.split('\n').map((text) => text.trim());
    const after = (path: string, count: number) => lines.slice(lines.indexOf(path) + 1, lines.indexOf(path) + 1 + count).join('\n');
    const manifest = after('extensions/patchstack-guard/package.json', 1);
    expect(JSON.parse(manifest)['directus:extension'].type).toBe('hook');
    mkdirSync(join(dir, 'extensions/patchstack-guard'), { recursive: true });
    writeFileSync(join(dir, 'extensions/patchstack-guard/package.json'), `${manifest}\n`);
    writeFileSync(join(dir, 'extensions/patchstack-guard/index.js'), `${after('extensions/patchstack-guard/index.js', 2)}\n`);
    const check = spawnSync(process.execPath, [cli, 'protect', '--check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' } });
    expect(check.status, check.stdout).toBe(0);
    expect(check.stdout).toContain('✓ guard imported and called in a server entry');
    const again = protect(dir);
    expect(again.status, again.stdout).toBe(0);
  });

  it('exits 0 where it wired the guard', () => {
    const dir = project({
      'package.json': JSON.stringify({ name: 'app', scripts: { start: 'node server.js' }, dependencies: { express: '^5.0.0' } }),
      'server.js': "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n",
    });
    expect(protect(dir).status).toBe(0);
  });
});
