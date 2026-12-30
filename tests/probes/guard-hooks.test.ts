import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot, scratchDir } from './helpers.js';
import { defaultInclude, hooksInclude, importedFiles, importedPackages, instrumentStepInclude } from '../../src/probes/guard.js';
import { instrumentOnDisk, restoreOnDisk } from '../../src/probes/disk.js';
import { loadTimeCacheDir } from '../../src/probes/plan-cache.js';

const STEP = '(patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort || true)';

// The load-time hooks a generated Node guard installs as it loads (`startGuardProbeRules` requires
// `probes-guard.cjs` beside the protect build): a server started with plain `node server.js` gets its
// dependencies' probes where no install or build script ran (`npm ci --ignore-scripts`, `--omit=dev` in a
// Docker stage, a platform's own build command), so node_modules is exactly as installed.
//
// Needs `npm run build` first (the package's `dist`), as the packed-package tests do.
const built = existsSync(join(repoRoot, 'dist', 'probes-guard.cjs')) && existsSync(join(repoRoot, 'dist', 'probe-canary.cjs'));

describe('the plan cache of the load-time hooks', () => {
  it('goes to the system\'s temporary folder where node_modules/.cache cannot be written', () => {
    const { dir, remove } = scratchDir('guard-cache');
    try {
      mkdirSync(join(dir, 'node_modules'));
      expect(loadTimeCacheDir(dir)).toBe(join(dir, 'node_modules', '.cache', 'patchstack-probes'));
      const other = join(dir, 'ro');
      mkdirSync(other);
      writeFileSync(join(other, 'node_modules'), 'a file, not a folder');
      expect(loadTimeCacheDir(other)).toMatch(/patchstack-probes-[^/]+$/);
      expect(loadTimeCacheDir(other)?.startsWith(join(other, 'node_modules'))).toBe(false);
    } finally {
      remove();
    }
  });
});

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

  it('without `*`: the packages with advisories and the framework profiles, so a cold start parses only those', () => {
    expect(hooksInclude(['*', 'profile:advisories', 'profile:express'])).toEqual(['profile:advisories', 'profile:express']);
    expect(hooksInclude(['*'])).toEqual(['profile:advisories']);
    expect(hooksInclude(['express', 'profile:realtime'])).toEqual(['express', 'profile:realtime']);
  });

  it('counts the packages an ES module entry imports, type-only imports left out', () => {
    expect(importedPackages('import type { Request } from "express";\nimport type * as T from "zod";\nimport { shout } from "esm-lib";\nimport "@scope/pkg/sub";\nimport fs from "node:fs";\n'))
      .toEqual(['esm-lib', '@scope/pkg']);
  });

  it('reads re-exports too, and the app\'s own files an entry imports', () => {
    const source = 'import { a } from "./lib/a.js";\nexport { b } from "../b.mjs";\nexport * from "re-lib";\nexport type { T } from "./types.js";\nimport "#internal";\n';
    expect(importedPackages(source)).toEqual(['re-lib']);
    expect(importedFiles(source)).toEqual(['./lib/a.js', '../b.mjs']);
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
    // A CommonJS package with no advisories and no framework profile.
    mkdirSync(join(dir, 'node_modules', 'plain-lib'));
    writeFileSync(join(dir, 'node_modules', 'plain-lib', 'package.json'), JSON.stringify({ name: 'plain-lib', version: '1.0.0', main: 'index.js' }));
    writeFileSync(join(dir, 'node_modules', 'plain-lib', 'index.js'), 'exports.split = function split(s) { return String(s).split(","); };\n');
    // The step `protect` writes, which never ran (`npm ci --ignore-scripts`).
    manifest({ start: 'node server.cjs', postinstall: STEP });
    mkdirSync(join(dir, 'patchstack'));
    copyFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.cjs'), join(dir, 'patchstack', 'guard.cjs'));
    copyFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.js'), join(dir, 'patchstack', 'guard.mjs'));
    writeFileSync(join(dir, 'server.cjs'), ['require("./patchstack/guard.cjs");', 'const express = require("express");', 'require("plain-lib").split("a,b");', 'express();', REPORT].join('\n'));
    // Express required above the guard.
    writeFileSync(join(dir, 'late.cjs'), ['const express = require("express");', 'require("./patchstack/guard.cjs");', 'express();', REPORT].join('\n'));
    writeFileSync(join(dir, 'server.mjs'), ['import "./patchstack/guard.mjs";', 'import express from "express";', 'import { shout } from "esm-lib";', 'express(); shout("x");', REPORT].join('\n'));
    // The ES module package imported one file below the entry, and a package whose code is all under dist/.
    mkdirSync(join(dir, 'lib'));
    writeFileSync(join(dir, 'lib', 'shout.mjs'), 'export { shout } from "esm-lib";\n');
    writeFileSync(join(dir, 'chain.mjs'), ['import "./patchstack/guard.mjs";', 'import { shout } from "./lib/shout.mjs";', 'shout("x");', REPORT].join('\n'));
    mkdirSync(join(dir, 'node_modules', 'dist-lib', 'dist'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'dist-lib', 'package.json'), JSON.stringify({ name: 'dist-lib', version: '1.0.0', type: 'module', exports: './dist/index.js' }));
    writeFileSync(join(dir, 'node_modules', 'dist-lib', 'dist', 'index.js'), 'export function whisper(s) { return String(s).toLowerCase(); }\n');
    writeFileSync(join(dir, 'dist.mjs'), ['import "./patchstack/guard.mjs";', 'import { whisper } from "dist-lib";', 'whisper("X");', REPORT].join('\n'));
  });
  afterAll(() => scratch.remove());

  function manifest(scripts: Record<string, string>): void {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, main: 'chain.mjs', dependencies: { express: '5', 'esm-lib': '1', 'plain-lib': '1', '@patchstack/connect': '*' }, scripts }));
  }
  const NOTHING = { packages: [], files: 0, preloaded: null };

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
    // The step's `*` is left out: a package with no advisories and no profile is not parsed.
    expect(report.packages).not.toContain('plain-lib');
    // In memory only: node_modules is as installed.
    expect(readFileSync(join(repoRoot, 'node_modules', 'express', 'lib', 'express.js'), 'utf8')).not.toContain('__patchstack_probes');
  }, 120_000);

  it('every dependency where the app\'s own include has `*`', () => {
    const { report } = start('server.cjs', { PATCHSTACK_PROBES_INCLUDE: '*' });
    expect(report.packages).toEqual(expect.arrayContaining(['express', 'plain-lib']));
  }, 120_000);

  it('an ES module entry: what loads after the guard carries probes, and a statically imported ES module package is counted and named', () => {
    const { out, report } = start('server.mjs', { PATCHSTACK_PROBES_INCLUDE: '*' });
    expect(report.packages).toContain('express');
    expect(report.packages).not.toContain('esm-lib');
    expect(report.preloaded).toBe(1);
    expect(out).toMatch(/\[patchstack\] probes: 1 package loaded before the guard \(esm-lib\) has no probes; put the guard first in the entry, run `npx @patchstack\/connect probes instrument` after install, or start with `node --import @patchstack\/connect\/probes\/register`/);
    expect(out).toMatch(/\[patchstack\] probe self-test: partial \(/);
    expect(out).not.toMatch(/probe self-test: working/);
  }, 120_000);

  it('an ES module entry started with the register preload: the guard adds no hooks, and nothing is counted as unprobed', () => {
    const { out, report } = start('server.mjs', { PATCHSTACK_PROBES_INCLUDE: '*', NODE_OPTIONS: '--import @patchstack/connect/probes/register' });
    // The preload's hooks probed the statically imported package before the guard ran.
    expect(report.packages).toEqual(expect.arrayContaining(['express', 'esm-lib']));
    expect(report.preloaded).toBeNull();
    expect(out).not.toMatch(/loaded before the guard/);
    expect(out).toMatch(/\[patchstack\] probe self-test: working/);
  }, 120_000);

  it('an ES module package imported through the app\'s own file below the entry is counted, started by file or as `node .`', () => {
    for (const entry of ['chain.mjs', '.']) {
      const { out, report } = start(entry, { PATCHSTACK_PROBES_INCLUDE: '*' });
      expect(report.packages).not.toContain('esm-lib');
      expect(report.preloaded).toBe(1);
      expect(out).toMatch(/\[patchstack\] probes: 1 package loaded before the guard \(esm-lib\) has no probes/);
      expect(out).toMatch(/\[patchstack\] probe self-test: partial \(/);
    }
  }, 120_000);

  it('a package the include selects only by a file pattern, as a profile does, is counted', () => {
    const { out, report } = start('dist.mjs', { PATCHSTACK_PROBES_INCLUDE: 'dist-lib/dist/**' });
    expect(report.preloaded).toBe(1);
    expect(out).toMatch(/\[patchstack\] probes: 1 package loaded before the guard \(dist-lib\) has no probes/);
    expect(out).toMatch(/\[patchstack\] probe self-test: partial \(/);
  }, 120_000);

  it('a CommonJS entry that requires a framework above the guard: the self-test says partial, not working', () => {
    const { out, report } = start('late.cjs');
    expect(report.packages).not.toContain('express');
    // Express and the packages it loads with advisories (body-parser, qs, …).
    expect(report.preloaded).toBeGreaterThan(1);
    expect(out).toMatch(/\[patchstack\] probes: \d+ packages loaded before the guard \([^)]*\bexpress\b[^)]*\) have no probes/);
    expect(out).toMatch(/\[patchstack\] probe self-test: partial \(/);
  }, 120_000);

  it('nothing where the app set no probes up (no step, no record), and again with `"enabled": true`', () => {
    manifest({ start: 'node server.cjs' });
    try {
      expect(start('server.cjs').report).toEqual(NOTHING);
      writeFileSync(join(dir, '.patchstackrc.json'), JSON.stringify({ probes: { enabled: true } }));
      expect(start('server.cjs').report.packages).toContain('express');
    } finally {
      rmSync(join(dir, '.patchstackrc.json'), { force: true });
      manifest({ start: 'node server.cjs', postinstall: STEP });
    }
  }, 120_000);

  it('nothing where the step ran: the installed dependencies carry probes already', () => {
    const canary = join(dir, 'node_modules', '@patchstack', 'connect', 'dist', 'probe-canary.cjs');
    const original = readFileSync(canary, 'utf8');
    instrumentOnDisk(dir, { include: ['no-such-package'] });
    try {
      expect(readFileSync(canary, 'utf8')).toContain('__patchstack_probes');
      const { out, report } = start('server.cjs');
      expect(report.packages).not.toContain('express');
      expect(out).toMatch(/probe self-test: working/);
    } finally {
      restoreOnDisk(dir);
    }
    expect(readFileSync(canary, 'utf8')).toBe(original);
  }, 120_000);

  it('nothing where the probe state the guard holds switches probes off', () => {
    writeFileSync(join(dir, 'patchstack', 'rules.json'), JSON.stringify({ firewall: [], probes_off: true }));
    try {
      expect(start('server.cjs').report).toEqual(NOTHING);
    } finally {
      rmSync(join(dir, 'patchstack', 'rules.json'));
    }
  }, 120_000);

  it('nothing after `protect --remove-probes` recorded the opt-out, and again once it is cleared', () => {
    const cli = spawnSync(process.execPath, [join(repoRoot, 'dist', 'cli.js'), 'protect', '--remove-probes'], { cwd: dir, env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 120_000 });
    expect(cli.status).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, '.patchstackrc.json'), 'utf8'))).toEqual({ probes: { enabled: false } });
    try {
      // The record alone stops them, with the step back in place.
      manifest({ start: 'node server.cjs', postinstall: STEP });
      const { out, report } = start('server.cjs');
      expect(report).toEqual(NOTHING);
      expect(out).not.toMatch(/probe self-test: working/);
    } finally {
      rmSync(join(dir, '.patchstackrc.json'));
    }
    expect(start('server.cjs').report.packages).toContain('express');
  }, 120_000);

  it('nothing where PATCHSTACK_PROBES switches probes off', () => {
    const { report } = start('server.cjs', { PATCHSTACK_PROBES: '0' });
    expect(report).toEqual(NOTHING);
  }, 120_000);
});
