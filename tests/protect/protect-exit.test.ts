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

  it('exits 0 where it wired the guard', () => {
    const dir = project({
      'package.json': JSON.stringify({ name: 'app', scripts: { start: 'node server.js' }, dependencies: { express: '^5.0.0' } }),
      'server.js': "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n",
    });
    expect(protect(dir).status).toBe(0);
  });
});
