import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot, scratchDir } from './helpers.js';
import { defaultInclude, instrumentStepInclude } from '../../src/probes/guard.js';

// The load-time hooks a generated Node guard installs as it loads (`startGuardProbeRules` requires
// `probes-guard.cjs` beside the protect build): a server started with plain `node server.js` gets its
// dependencies' probes where no install or build script ran (`npm ci --ignore-scripts`, `--omit=dev` in a
// Docker stage, a platform's own build command), so node_modules is exactly as installed.
//
// Needs `npm run build` first (the package's `dist`), as the packed-package tests do.
const built = existsSync(join(repoRoot, 'dist', 'probes-guard.cjs')) && existsSync(join(repoRoot, 'dist', 'probe-canary.cjs'));

describe('what the guard\'s hooks instrument', () => {
  it('the --include of the step protect wrote, else what protect would write for a Node server', () => {
    const { dir, remove } = scratchDir('guard-include');
    const manifest = (data: object) => writeFileSync(join(dir, 'package.json'), JSON.stringify(data));
    try {
      manifest({ scripts: { build: 'patchstack-connect probes instrument --include "*,profile:advisories" --best-effort && vite build' } });
      expect(instrumentStepInclude(dir)).toEqual(['*', 'profile:advisories']);
      manifest({ scripts: { postinstall: '(patchstack-connect probes instrument --best-effort || true)' } });
      expect(instrumentStepInclude(dir)).toEqual(['*']);
      manifest({ scripts: { start: 'node server.js', test: 'patchstack-connect probes instrument' }, dependencies: { express: '5', ws: '8' }, devDependencies: { fastify: '5' } });
      expect(instrumentStepInclude(dir)).toBeNull();
      expect(defaultInclude(dir)).toEqual(['*', 'profile:advisories', 'profile:express', 'profile:realtime']);
      expect(defaultInclude(join(dir, 'missing'))).toEqual(['*', 'profile:advisories']);
    } finally {
      remove();
    }
  });
});

/** The registry's packages, the self-test and the preloaded line, as the started server logs them. */
const REPORT = [
  'setTimeout(() => {',
  '  const reg = globalThis.__patchstack_probes;',
  "  const packages = [...new Set((reg && reg.m ? reg.m : []).map((e) => String(e[2]).slice(0, String(e[2]).indexOf(':')).replace(/@[^@]*$/, '')))].sort();",
  "  console.log(JSON.stringify({ packages, files: reg && reg.m ? reg.m.filter((e) => String(e[2]).startsWith('express@')).length : 0, preloaded: globalThis[Symbol.for('@patchstack/connect.probesPreloaded')] ?? null }));",
  '  process.exit(0);',
  '}, 1500);',
].join('\n');

describe.skipIf(!built)('a Node server whose guard installs the load-time hooks, with no install or build script run', () => {
  const scratch = scratchDir('guard-hooks');
  const dir = scratch.dir;

  beforeAll(() => {
    // Connect as its package ships, Express as installed, and a pure ES module package; no script has run.
    const connect = join(dir, 'node_modules', '@patchstack', 'connect');
    mkdirSync(connect, { recursive: true });
    cpSync(join(repoRoot, 'package.json'), join(connect, 'package.json'));
    cpSync(join(repoRoot, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
    symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(dir, 'node_modules', 'typescript'));
    symlinkSync(join(repoRoot, 'node_modules', 'express'), join(dir, 'node_modules', 'express'));
    mkdirSync(join(dir, 'node_modules', 'esm-lib'));
    writeFileSync(join(dir, 'node_modules', 'esm-lib', 'package.json'), JSON.stringify({ name: 'esm-lib', version: '1.0.0', type: 'module', exports: './index.js' }));
    writeFileSync(join(dir, 'node_modules', 'esm-lib', 'index.js'), 'export function shout(s) { return String(s).toUpperCase(); }\n');
    // A package.json whose scripts do not matter: nothing in them ran, and there is no `probes instrument` step.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, dependencies: { express: '5', 'esm-lib': '1', '@patchstack/connect': '*' }, scripts: { start: 'node server.cjs' } }));
    mkdirSync(join(dir, 'patchstack'));
    copyFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.cjs'), join(dir, 'patchstack', 'guard.cjs'));
    copyFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.js'), join(dir, 'patchstack', 'guard.mjs'));
    writeFileSync(join(dir, 'server.cjs'), ['require("./patchstack/guard.cjs");', 'const express = require("express");', 'express();', REPORT].join('\n'));
    writeFileSync(join(dir, 'server.mjs'), ['import "./patchstack/guard.mjs";', 'import express from "express";', 'import { shout } from "esm-lib";', 'express(); shout("x");', REPORT].join('\n'));
  });
  afterAll(() => scratch.remove());

  const start = (file: string, env: Record<string, string | undefined> = {}) => {
    const run = spawnSync(process.execPath, [join(dir, file)], { cwd: dir, env: { ...process.env, NODE_OPTIONS: '', PATCHSTACK_PROBES: undefined, ...env }, encoding: 'utf8', timeout: 120_000 });
    const out = `${run.stdout}${run.stderr}`;
    return { out, report: JSON.parse(out.trim().split('\n').filter((line) => line.startsWith('{')).pop()!) as { packages: string[]; files: number; preloaded: number | null } };
  };

  it('a CommonJS entry that requires the guard first: Express carries probes in memory, and the self-test works', () => {
    const { out, report } = start('server.cjs');
    expect(report.packages).toContain('express');
    expect(report.files).toBeGreaterThan(5);
    expect(report.preloaded).toBe(0);
    expect(out).toMatch(/\[patchstack\] probe self-test: working/);
    // In memory only: node_modules is as installed.
    expect(readFileSync(join(repoRoot, 'node_modules', 'express', 'lib', 'express.js'), 'utf8')).not.toContain('__patchstack_probes');
  }, 120_000);

  it('an ES module entry: what loads after the guard carries probes, and a statically imported ES module package is counted and named', () => {
    const { out, report } = start('server.mjs');
    expect(report.packages).toContain('express');
    expect(report.packages).not.toContain('esm-lib');
    expect(report.preloaded).toBe(1);
    expect(out).toMatch(/\[patchstack\] probes: 1 package loaded before the guard \(esm-lib\) has no probes; run `npx @patchstack\/connect probes instrument` after install, or start with `node --import @patchstack\/connect\/probes\/register`/);
  }, 120_000);

  it('nothing after `protect --remove-probes` recorded the opt-out, and again once it is cleared', () => {
    const cli = spawnSync(process.execPath, [join(repoRoot, 'dist', 'cli.js'), 'protect', '--remove-probes'], { cwd: dir, env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 120_000 });
    expect(cli.status).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, '.patchstackrc.json'), 'utf8'))).toEqual({ probes: { enabled: false } });
    try {
      const { out, report } = start('server.cjs');
      expect(report).toEqual({ packages: [], files: 0, preloaded: null });
      expect(out).not.toMatch(/probe self-test: working/);
    } finally {
      rmSync(join(dir, '.patchstackrc.json'));
    }
    expect(start('server.cjs').report.packages).toContain('express');
  }, 120_000);

  it('nothing where PATCHSTACK_PROBES switches probes off', () => {
    const { report } = start('server.cjs', { PATCHSTACK_PROBES: '0' });
    expect(report).toEqual({ packages: [], files: 0, preloaded: null });
  }, 120_000);
});
