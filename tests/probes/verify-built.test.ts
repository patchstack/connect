import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { probeVerifyPassed, verifyProbes } from '../../src/probes/verify.js';
import { repoRoot, scratchDir } from './helpers.js';

// `probes verify` on built artefacts, the way an app ships: Connect installed from its package (`dist`), a
// production dependency, a guard with its fallback rules, then the server bundled with or without the
// build plugin, or left unbundled and instrumented on disk.
//
// Needs `npm run build` first (the package's `dist`), as the packed-package tests do.
const built = existsSync(join(repoRoot, 'dist', 'cli.js')) && existsSync(join(repoRoot, 'dist', 'probe-canary.cjs'));

const GUARD_INLINED = [
  "import { createProtection } from '@patchstack/connect/protect';",
  "import rules from './rules.json' with { type: 'json' };",
  "export const protection = await createProtection({ rules, mode: 'block' });",
].join('\n');

const GUARD_BESIDE = [
  "import { readFileSync } from 'node:fs';",
  "import { createProtection } from '@patchstack/connect/protect';",
  'const rules = JSON.parse(readFileSync(new URL("./rules.json", import.meta.url), "utf8"));',
  "export const protection = await createProtection({ rules, mode: 'block' });",
].join('\n');

const SERVER = [
  "import { protection } from './patchstack/guard.mjs';",
  "import { shout } from 'tiny-dep';",
  "console.log(shout('ok'));",
  'await protection.stop();',
].join('\n');

/** An app with Connect installed as its package ships, one production dependency, and a guard. */
function app(dir: string, guard: string): void {
  const connect = join(dir, 'node_modules', '@patchstack', 'connect');
  mkdirSync(connect, { recursive: true });
  cpSync(join(repoRoot, 'package.json'), join(connect, 'package.json'));
  cpSync(join(repoRoot, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
  symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(dir, 'node_modules', 'typescript'));
  const dep = join(dir, 'node_modules', 'tiny-dep');
  mkdirSync(dep, { recursive: true });
  writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'tiny-dep', version: '1.0.0', main: 'index.js' }));
  writeFileSync(join(dep, 'index.js'), "'use strict';\nfunction shout(text) {\n  return String(text).toUpperCase();\n}\nexports.shout = shout;\n");
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, type: 'module', dependencies: { '@patchstack/connect': '*', 'tiny-dep': '1.0.0' } }));
  mkdirSync(join(dir, 'patchstack'), { recursive: true });
  writeFileSync(join(dir, 'patchstack', 'guard.mjs'), guard);
  cpSync(join(repoRoot, 'src', 'protect', 'templates', 'rules.json'), join(dir, 'patchstack', 'rules.json'));
  writeFileSync(join(dir, 'server.mjs'), SERVER);
}

function cli(args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [join(repoRoot, 'dist', 'cli.js'), ...args], { encoding: 'utf8', env: { ...process.env, PATCHSTACK_TELEMETRY: 'off' } });
  return { status: result.status, stdout: result.stdout };
}

describe.skipIf(!built)('probes verify on a built artefact', () => {
  const scratch = scratchDir('verify-built');
  beforeAll(() => app(scratch.dir, GUARD_INLINED));
  afterAll(() => scratch.remove());

  async function bundle(out: string, plugins: unknown[], format: 'esm' | 'cjs' = 'esm'): Promise<string> {
    const esbuild = await import('esbuild');
    const outdir = join(scratch.dir, out);
    rmSync(outdir, { recursive: true, force: true });
    await esbuild.build({
      entryPoints: [join(scratch.dir, 'server.mjs')], bundle: true, platform: 'node', format, target: 'node22',
      outfile: join(outdir, format === 'esm' ? 'server.mjs' : 'server.cjs'), absWorkingDir: scratch.dir, logLevel: 'silent',
      external: ['typescript'], plugins: plugins as never[],
    });
    return outdir;
  }

  it('passes where the build plugin bundled the server: instrumented dependencies, the canary, rules inlined', async () => {
    const out = await bundle('build-plugin', [patchstackProbesEsbuild({ include: ['*'] })]);
    const report = verifyProbes(out);
    expect([...report.packages.keys()]).toContain('tiny-dep');
    expect(report.canary).toBe('instrumented');
    expect(report.rules).toEqual([expect.objectContaining({ ok: true, how: 'inlined in the file' })]);
    expect(probeVerifyPassed(report)).toBe(true);
    const run = cli(['probes', 'verify', out]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('probes verified ✓');
  });

  it('fails, exit 1, where the server was bundled without the plugin', async () => {
    const out = await bundle('build-plain', []);
    const report = verifyProbes(out);
    expect(report.packages.size).toBe(0);
    expect(report.canary).toBe('not_instrumented');
    expect(probeVerifyPassed(report)).toBe(false);
    const run = cli(['probes', 'verify', out]);
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('✗ no instrumented dependency in this output');
    expect(run.stdout).toContain('probes NOT verified ✗');
  });

  it('passes on an unbundled app after `probes instrument`, and fails once its rules file is gone', () => {
    const { dir, remove } = scratchDir('verify-disk');
    try {
      app(dir, GUARD_BESIDE);
      expect(probeVerifyPassed(verifyProbes(dir))).toBe(false);
      instrumentOnDisk(dir, {});
      const report = verifyProbes(dir);
      expect([...report.packages.keys()]).toContain('tiny-dep');
      expect(report.canary).toBe('instrumented');
      expect(report.rules).toEqual([{ file: 'patchstack/guard.mjs', ok: true, how: './rules.json beside it' }]);
      expect(probeVerifyPassed(report)).toBe(true);
      expect(cli(['probes', 'verify', dir]).status).toBe(0);

      rmSync(join(dir, 'patchstack', 'rules.json'));
      const missing = verifyProbes(dir);
      expect(missing.rules).toEqual([{ file: 'patchstack/guard.mjs', ok: false, how: './rules.json is not beside it' }]);
      expect(probeVerifyPassed(missing)).toBe(false);
      const run = cli(['probes', 'verify', dir]);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('✗ fallback rules for patchstack/guard.mjs: ./rules.json is not beside it');
    } finally {
      remove();
    }
  });

  it('fails where a CommonJS bundle reads the rules through import.meta.url, which it leaves empty', async () => {
    const { dir, remove } = scratchDir('verify-cjs');
    try {
      app(dir, GUARD_BESIDE.replace('export const protection = await createProtection', 'export const protection = createProtection'));
      writeFileSync(join(dir, 'server.mjs'), "import { protection } from './patchstack/guard.mjs';\nimport { shout } from 'tiny-dep';\nconsole.log(shout('ok'), typeof protection);\n");
      const esbuild = await import('esbuild');
      const out = join(dir, '.netlify', 'functions', 'api');
      await esbuild.build({
        entryPoints: [join(dir, 'server.mjs')], bundle: true, platform: 'node', format: 'cjs', target: 'node22',
        outfile: join(out, 'api.js'), absWorkingDir: dir, logLevel: 'silent', external: ['typescript'],
        plugins: [patchstackProbesEsbuild({ include: ['*'] })],
      });
      const report = verifyProbes(join(dir, '.netlify'));
      expect(report.rules).toEqual([expect.objectContaining({ file: 'functions/api/api.js', ok: false })]);
      expect(report.rules[0]!.how).toMatch(/CommonJS bundle leaves empty/);
      expect(probeVerifyPassed(report)).toBe(false);
    } finally {
      remove();
    }
  });

  it('passes a CommonJS bundle of the generated guard, whose rules the require fallback inlined', async () => {
    const { dir, remove } = scratchDir('verify-cjs-template');
    try {
      app(dir, readFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.js'), 'utf8'));
      writeFileSync(join(dir, 'server.mjs'), "import { patchstackMiddleware } from './patchstack/guard.mjs';\nimport { shout } from 'tiny-dep';\nconsole.log(shout('ok'), typeof patchstackMiddleware);\n");
      const esbuild = await import('esbuild');
      const out = join(dir, '.netlify', 'functions', 'api');
      await esbuild.build({
        entryPoints: [join(dir, 'server.mjs')], bundle: true, platform: 'node', format: 'cjs', target: 'node22',
        outfile: join(out, 'api.js'), absWorkingDir: dir, logLevel: 'silent', external: ['typescript'],
        plugins: [patchstackProbesEsbuild({ include: ['*'] })],
      });
      // The bundle still holds the `import.meta.url` read; the inlined rules are what the guard loads.
      expect(readFileSync(join(out, 'api.js'), 'utf8')).toMatch(/new URL\("\.\/rules\.json", import_meta\d*\.url\)/);
      const report = verifyProbes(join(dir, '.netlify'));
      expect(report.rules).toEqual([{ file: 'functions/api/api.js', ok: true, how: 'inlined in the file' }]);
      expect(probeVerifyPassed(report)).toBe(true);
    } finally {
      remove();
    }
  });

  it('passes an unbundled app whose guard adds the probes at load time, says so, and still checks its rules', () => {
    const { dir, remove } = scratchDir('verify-hooks');
    try {
      app(dir, readFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.js'), 'utf8'));
      // No `probes instrument` step and no record: the guard installs no hooks, and missing probes fail.
      expect(verifyProbes(dir).loadTimeHooks).toBe(false);
      expect(cli(['probes', 'verify', dir]).status).toBe(1);
      // The step `protect` writes into the scripts turns the hooks on, whether or not it ever ran.
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, scripts: { postinstall: 'patchstack-connect probes instrument --best-effort' } }));
      const report = verifyProbes(dir);
      expect(report.packages.size).toBe(0);
      expect(report.loadTimeHooks).toBe(true);
      expect(probeVerifyPassed(report)).toBe(true);
      const run = cli(['probes', 'verify', dir]);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('! probes are added at load time by the guard');
      expect(run.stdout).toContain('probes verify --runtime');

      rmSync(join(dir, 'patchstack', 'rules.json'));
      expect(cli(['probes', 'verify', dir]).status).toBe(1);
      cpSync(join(repoRoot, 'src', 'protect', 'templates', 'rules.json'), join(dir, 'patchstack', 'rules.json'));

      // Probes turned off for the project: the hooks add nothing, and the missing probes fail again.
      writeFileSync(join(dir, '.patchstackrc.json'), JSON.stringify({ probes: { enabled: false } }));
      expect(verifyProbes(dir).loadTimeHooks).toBe(false);
      expect(cli(['probes', 'verify', dir]).status).toBe(1);

      // A record that turns them on, with no step, counts too.
      writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
      writeFileSync(join(dir, '.patchstackrc.json'), JSON.stringify({ probes: { enabled: true } }));
      expect(verifyProbes(dir).loadTimeHooks).toBe(true);
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
    } finally {
      remove();
    }
  });
});
