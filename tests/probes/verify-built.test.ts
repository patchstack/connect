import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { instrumentOnDisk, restoreOnDisk } from '../../src/probes/disk.js';
import { probeVerifyPassed, readZip, verifyProbes } from '../../src/probes/verify.js';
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

  it('judges the built output, not the installed canary, where a build beside node_modules carries probes', async () => {
    const { dir, remove } = scratchDir('verify-output');
    try {
      app(dir, GUARD_INLINED);
      const esbuild = await import('esbuild');
      await esbuild.build({
        entryPoints: [join(dir, 'server.mjs')], bundle: true, platform: 'node', format: 'esm', target: 'node22',
        outfile: join(dir, '.output', 'server', 'index.mjs'), absWorkingDir: dir, logLevel: 'silent',
        external: ['typescript', '@patchstack/connect/*'], plugins: [patchstackProbesEsbuild({ include: ['*'] })] as never[],
      });
      // node_modules was not instrumented: its canary carries no probe, and the build does not hold it.
      const report = verifyProbes(dir);
      expect(report.canary).toBe('absent');
      expect(probeVerifyPassed(report)).toBe(true);
      // Where no built output carries probes, the installed canary is the one the app calls.
      rmSync(join(dir, '.output'), { recursive: true });
      expect(verifyProbes(dir).canary).toBe('not_instrumented');
    } finally {
      remove();
    }
  });

  it('judges a server bundle that inlines Connect, not node_modules `probes instrument` changed after the build', async () => {
    const { dir, remove } = scratchDir('verify-inlined');
    try {
      app(dir, GUARD_INLINED);
      const esbuild = await import('esbuild');
      const build = (plugins: unknown[]) => esbuild.build({
        entryPoints: [join(dir, 'server.mjs')], bundle: true, platform: 'node', format: 'esm', target: 'node22',
        outfile: join(dir, 'dist', 'server.bundle.mjs'), absWorkingDir: dir, logLevel: 'silent', external: ['typescript'], plugins: plugins as never[],
      });
      await build([]);
      instrumentOnDisk(dir);
      // The bundle's own canary carries no probe: that is the one the server calls, and no load-time hooks reach it.
      const report = verifyProbes(dir);
      expect(report.canary).toBe('not_instrumented');
      expect(report.loadTimeHooks).toBe(false);
      expect(probeVerifyPassed(report)).toBe(false);
      await build([patchstackProbesEsbuild({ include: ['*'] })]);
      expect(verifyProbes(dir).canary).toBe('instrumented');
      expect(probeVerifyPassed(verifyProbes(dir))).toBe(true);
    } finally {
      remove();
    }
  });

  it('fails on an Angular app whose build makes a server, which bundles its dependencies where no probes reach', () => {
    const { dir, remove } = scratchDir('verify-angular');
    try {
      app(dir, GUARD_BESIDE);
      instrumentOnDisk(dir, {});
      expect(probeVerifyPassed(verifyProbes(dir))).toBe(true);
      const angular = (options: Record<string, unknown>) => writeFileSync(join(dir, 'angular.json'), JSON.stringify({
        projects: { shop: { architect: { build: { builder: '@angular/build:application', options: { browser: 'src/main.ts', ...options } } } } },
      }));
      angular({ server: 'src/main.server.ts', outputMode: 'server', ssr: { entry: 'src/server.ts' } });
      const report = verifyProbes(dir);
      expect(report.angularServer).toBe('shop');
      expect(probeVerifyPassed(report)).toBe(false);
      const run = cli(['probes', 'verify', dir]);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('✗ `ng build` bundles the server of the Angular project shop');
      // Prerendered only: no server to run.
      angular({ outputMode: 'static', ssr: true });
      expect(probeVerifyPassed(verifyProbes(dir))).toBe(true);
      // Nor without SSR.
      angular({});
      expect(probeVerifyPassed(verifyProbes(dir))).toBe(true);
    } finally {
      remove();
    }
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

  it('with --runtime, passes an app whose started self-test says working though no file carries probes on disk', () => {
    const { dir, remove } = scratchDir('verify-runtime');
    try {
      app(dir, '');
      rmSync(join(dir, 'patchstack', 'guard.mjs'));
      cpSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.cjs'), join(dir, 'patchstack', 'guard.cjs'));
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, main: 'server.js', scripts: { start: 'node server.js', postinstall: 'patchstack-connect probes instrument --best-effort' }, dependencies: { '@patchstack/connect': '*', 'tiny-dep': '1.0.0' } }));
      writeFileSync(join(dir, 'server.js'), [
        "const { patchstackMiddleware } = require('./patchstack/guard.cjs');",
        "const { shout } = require('tiny-dep');",
        "require('node:http').createServer((req, res) => patchstackMiddleware(req, res, () => res.end(shout('ok')))).listen(Number(process.env.PORT) || 3000);",
      ].join('\n'));
      expect(verifyProbes(dir).packages.size).toBe(0);
      const run = cli(['probes', 'verify', dir, '--runtime']);
      expect(run.stdout).toContain('probe self-test: working ✓');
      expect(run.stdout).toContain("! the files here carry no probes on disk; the started app's self-test says working");
      expect(run.stdout).toContain('probes verified ✓');
      expect(run.status).toBe(0);
    } finally {
      remove();
    }
  });

  /** An unbundled app whose guard adds the probes at load time (static verify passes), started by `server.js`. */
  function hooksApp(dir: string, server: string, manifest: Record<string, unknown> = {}): void {
    app(dir, '');
    rmSync(join(dir, 'patchstack', 'guard.mjs'));
    cpSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.cjs'), join(dir, 'patchstack', 'guard.cjs'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, main: 'server.js', scripts: { start: 'node server.js', postinstall: 'patchstack-connect probes instrument --best-effort' }, dependencies: { '@patchstack/connect': '*', 'tiny-dep': '1.0.0' }, ...manifest }));
    writeFileSync(join(dir, 'server.js'), server);
  }

  it('with --runtime, sends a request and reads a self-test line the app logs only then', () => {
    const { dir, remove } = scratchDir('verify-runtime-lazy');
    try {
      // A guard built on its first request (as `protectFetch` is) logs the self-test only once one arrives.
      hooksApp(dir, [
        'let seen = 0;',
        "require('node:http').createServer((req, res) => {",
        "  if (++seen === 2) console.log('[patchstack] probe self-test: working (canary probe fired)');",
        "  res.end('ok');",
        '}).listen(Number(process.env.PORT) || 3000);',
      ].join('\n'));
      const run = cli(['probes', 'verify', dir, '--runtime']);
      expect(run.stdout).toContain('probe self-test: working ✓');
      expect(run.status).toBe(0);
    } finally {
      remove();
    }
  });

  it('with --runtime, does not wait on an answer that never ends', () => {
    const { dir, remove } = scratchDir('verify-runtime-stream');
    try {
      // Every request is a stream of server-sent events that never ends.
      hooksApp(dir, [
        "require('node:http').createServer((req, res) => {",
        "  res.writeHead(200, { 'content-type': 'text/event-stream' });",
        "  setInterval(() => res.write('data: tick\\n\\n'), 100);",
        '}).listen(Number(process.env.PORT) || 3000);',
      ].join('\n'));
      const started = Date.now();
      const run = cli(['probes', 'verify', dir, '--runtime']);
      // Cut at the budget rather than read for as long as the stream lasts: could not be established.
      expect(run.stdout).toContain('could not be established');
      expect(run.status).toBe(2);
      expect(Date.now() - started).toBeLessThan(30_000);
    } finally {
      remove();
    }
  }, 60_000);

  it('with --runtime, rests on the files where it cannot start the app, as protect --check --runtime does', () => {
    const { dir, remove } = scratchDir('verify-runtime-unstartable');
    try {
      const server = "require('node:http').createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT) || 3000);";
      // A start script that is not `node <file>`: could not be established, exit 2, not a failure.
      hooksApp(dir, server, { scripts: { start: 'npm run build && node server.js', postinstall: 'patchstack-connect probes instrument --best-effort' } });
      const chained = cli(['probes', 'verify', dir, '--runtime']);
      expect(chained.stdout).toContain('probe self-test: not read, since the app was not started here');
      expect(chained.stdout).toContain('probes verified ✓');
      expect(chained.status).toBe(2);
      // Next.js, which this never starts: the note, and exit 0.
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, scripts: { start: 'next start', postinstall: 'patchstack-connect probes instrument --best-effort' }, dependencies: { '@patchstack/connect': '*', 'tiny-dep': '1.0.0', next: '15.0.0' } }));
      const next = cli(['probes', 'verify', dir, '--runtime']);
      expect(next.stdout).toContain('not available for Next.js');
      expect(next.status).toBe(0);
      // Files that fail still fail.
      rmSync(join(dir, 'patchstack', 'rules.json'));
      expect(cli(['probes', 'verify', dir, '--runtime']).status).toBe(1);
    } finally {
      remove();
    }
  });

  it('does not count framework internals or Connect in a bundled entry as missing probes', () => {
    const { dir, remove } = scratchDir('verify-entry-frameworks');
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, scripts: { start: 'node dist/server.cjs' } }));
      mkdirSync(join(dir, 'dist'), { recursive: true });
      const parts = ['react/index.js', 'react-dom/server.js', 'scheduler/index.js', '@patchstack/connect/dist/protect.cjs', 'typescript/lib/typescript.js'];
      writeFileSync(join(dir, 'dist', 'server.cjs'), parts.map((part) => `// node_modules/${part}\nvar x = 1;\n`).join(''));
      expect(verifyProbes(dir).entryBundle).toBeUndefined();
      // A dependency instrument does give probes to makes it a bundle that needs them.
      writeFileSync(join(dir, 'dist', 'server.cjs'), [...parts, 'lodash/lodash.js'].map((part) => `// node_modules/${part}\nvar x = 1;\n`).join(''));
      expect(verifyProbes(dir).entryBundle).toEqual({ file: 'dist/server.cjs', packages: ['lodash'], instrumented: false });
    } finally {
      remove();
    }
  });

  it('fails at the project root where the start script runs a bundle whose dependencies carry no probes', async () => {
    const { dir, remove } = scratchDir('verify-entry-bundle');
    try {
      app(dir, GUARD_BESIDE);
      writeFileSync(join(dir, 'entry.mjs'), "import { shout } from 'tiny-dep';\nconsole.log(shout('ok'));\n");
      const esbuild = await import('esbuild');
      const build = (outfile: string, plugins: unknown[]) => esbuild.build({
        entryPoints: [join(dir, 'entry.mjs')], bundle: true, platform: 'node', format: 'cjs', target: 'node22',
        outfile: join(dir, outfile), absWorkingDir: dir, logLevel: 'silent', external: ['typescript'], plugins: plugins as never[],
      });
      // Both built from the original files, before anything is instrumented on disk.
      await build('dist/server.cjs', []);
      await build('dist-probes/server.cjs', [patchstackProbesEsbuild({ include: ['*'] })]);
      instrumentOnDisk(dir, {});
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, scripts: { start: 'node dist/server.cjs' } }));
      // node_modules carries probes, and the server runs the bundle, which does not.
      const report = verifyProbes(dir);
      expect(report.packages.has('tiny-dep')).toBe(true);
      expect(report.entryBundle).toEqual({ file: 'dist/server.cjs', packages: ['tiny-dep'], instrumented: false });
      expect(probeVerifyPassed(report)).toBe(false);
      expect(probeVerifyPassed(report, 'working')).toBe(false);
      const run = cli(['probes', 'verify', dir]);
      expect(run.stdout).toContain("✗ the start script's entry dist/server.cjs bundles tiny-dep without probes");
      expect(run.status).toBe(1);
      // The same bundle built with the plugin passes.
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, scripts: { start: 'node dist-probes/server.cjs' } }));
      expect(verifyProbes(dir).entryBundle).toEqual({ file: 'dist-probes/server.cjs', packages: ['tiny-dep'], instrumented: true });
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
    } finally {
      remove();
    }
  });

  it('reads the JavaScript inside zipped functions, and the rules file zipped beside a guard', async () => {
    const out = await bundle('build-zip-source', [patchstackProbesEsbuild({ include: ['*'] })]);
    const functions = join(scratch.dir, '.netlify', 'functions');
    mkdirSync(functions, { recursive: true });
    writeFileSync(join(functions, 'api.zip'), zip({ 'api.mjs': readFileSync(join(out, 'server.mjs'), 'utf8') }));
    writeFileSync(join(functions, 'beside.zip'), zip({
      'lib/guard.mjs': GUARD_BESIDE,
      'lib/rules.json': readFileSync(join(repoRoot, 'src', 'protect', 'templates', 'rules.json'), 'utf8'),
    }, true));
    writeFileSync(join(functions, 'missing.zip'), zip({ 'lib/guard.mjs': GUARD_BESIDE }));
    const report = verifyProbes(functions);
    expect(report.zips).toEqual([{ file: 'api.zip', read: true }, { file: 'beside.zip', read: true }, { file: 'missing.zip', read: true }]);
    expect(report.files).toBe(3);
    expect([...report.packages.keys()]).toContain('tiny-dep');
    expect(report.canary).toBe('instrumented');
    expect(report.rules).toEqual([
      { file: 'api.zip!/api.mjs', ok: true, how: 'inlined in the file' },
      { file: 'beside.zip!/lib/guard.mjs', ok: true, how: './rules.json beside it' },
      { file: 'missing.zip!/lib/guard.mjs', ok: false, how: './rules.json is not beside it' },
    ]);
    rmSync(join(functions, 'missing.zip'));
    const run = cli(['probes', 'verify', functions]);
    expect(run.stdout).toContain('inside 2 zip archives too');
    expect(run.status).toBe(0);
  });
});

describe('zip archives in probes verify', () => {
  const rules = readFileSync(join(repoRoot, 'src', 'protect', 'templates', 'rules.json'), 'utf8');

  it('reads entry names written with backslashes as folders', () => {
    const { dir, remove } = scratchDir('verify-zip-backslash');
    try {
      writeFileSync(join(dir, 'fn.zip'), zip({ 'lib\\guard.mjs': GUARD_BESIDE, 'lib\\rules.json': rules }, true));
      expect(verifyProbes(dir).rules).toEqual([{ file: 'fn.zip!/lib/guard.mjs', ok: true, how: './rules.json beside it' }]);
    } finally {
      remove();
    }
  });

  it('says it could not read a truncated archive, and goes on', () => {
    const { dir, remove } = scratchDir('verify-zip-broken');
    try {
      const whole = zip({ 'lib/guard.mjs': GUARD_BESIDE, 'lib/rules.json': rules });
      writeFileSync(join(dir, 'broken.zip'), whole.subarray(0, whole.length - 30));
      writeFileSync(join(dir, 'garbage.zip'), Buffer.from('not a zip at all'));
      const report = verifyProbes(dir);
      expect(report.zips).toEqual([{ file: 'broken.zip', read: false }, { file: 'garbage.zip', read: false }]);
      expect(report.files).toBe(0);
      if (built) {
        const run = cli(['probes', 'verify', dir]);
        expect(run.stdout).toContain('? broken.zip: a zip archive this cannot read');
        expect(run.status).toBe(1);
      }
    } finally {
      remove();
    }
  });

  it('does not hold more than its cap of inflated text from one archive', () => {
    const { dir, remove } = scratchDir('verify-zip-cap');
    try {
      writeFileSync(join(dir, 'big.zip'), zip({ 'a.js': 'x'.repeat(600), 'b.js': 'y'.repeat(600) }, true));
      expect(readZip(join(dir, 'big.zip'), Infinity, 1000)).toBeNull();
      expect(readZip(join(dir, 'big.zip'), Infinity, 2000)!.size).toBe(2);
    } finally {
      remove();
    }
  });

  it('inflates no more JavaScript entries than it is asked for', () => {
    const { dir, remove } = scratchDir('verify-zip-limit');
    try {
      writeFileSync(join(dir, 'many.zip'), zip({ 'a.js': '1', 'b.js': '2', 'c.js': '3' }, true));
      expect([...readZip(join(dir, 'many.zip'), 2)!.keys()]).toEqual(['a.js', 'b.js']);
      expect(readZip(join(dir, 'many.zip'))!.size).toBe(3);
    } finally {
      remove();
    }
  });
});

describe('probes verify with the started app\'s self-test', () => {
  const report = { dir: '.', files: 1, packages: new Map(), canary: 'not_instrumented' as const, includedMissing: [], rules: [{ file: 'g.js', ok: true, how: 'inlined in the file' }], truncated: false, loadTimeHooks: false, zips: [], unimportedGuards: [], dependenciesElsewhere: false, runtime: null };

  it('passes only on working, whatever is on disk', () => {
    expect(probeVerifyPassed(report)).toBe(false);
    expect(probeVerifyPassed(report, 'working')).toBe(true);
    for (const result of ['partial', 'not_instrumented', 'hooks_missing', null]) expect(probeVerifyPassed(report, result)).toBe(false);
    expect(probeVerifyPassed({ ...report, packages: new Map([['express', 3]]), canary: 'instrumented' }, 'partial')).toBe(false);
  });

  it('still fails on rules that cannot load', () => {
    expect(probeVerifyPassed({ ...report, rules: [{ file: 'g.js', ok: false, how: 'x' }] }, 'working')).toBe(false);
  });
});

describe.skipIf(!built)('probes verify: guards, runtimes and output folders', () => {
  const HOOKS_GUARD = () => readFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.js'), 'utf8');
  const withScripts = (dir: string, scripts: Record<string, string>) => {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, scripts }));
  };

  it('fails where no file imports the generated guard, and passes once one does', () => {
    const { dir, remove } = scratchDir('verify-unimported-guard');
    try {
      app(dir, HOOKS_GUARD());
      withScripts(dir, { postinstall: 'patchstack-connect probes instrument --best-effort' });
      rmSync(join(dir, 'server.mjs'));
      writeFileSync(join(dir, 'app.js'), 'module.exports = async function (server) {};\n');
      const report = verifyProbes(dir);
      expect(report.unimportedGuards).toEqual(['patchstack/guard.mjs']);
      expect(probeVerifyPassed(report)).toBe(false);
      const run = cli(['probes', 'verify', dir]);
      expect(run.stdout).toContain('✗ patchstack/guard.mjs is not imported by any file here');
      expect(run.status).toBe(1);
      // Loaded by a package script, it runs.
      withScripts(dir, { postinstall: 'patchstack-connect probes instrument --best-effort', start: 'node --import ./patchstack/guard.mjs app.js' });
      expect(verifyProbes(dir).unimportedGuards).toEqual([]);
      // Loaded by a Dockerfile, a Procfile or an .env file, it runs.
      withScripts(dir, { postinstall: 'patchstack-connect probes instrument --best-effort' });
      for (const [file, text] of [['Dockerfile', 'FROM node:22\nCMD ["node", "--import", "./patchstack/guard.mjs", "app.js"]\n'], ['Procfile', 'web: node -r ./patchstack/guard.mjs app.js\n'], ['.env.production', 'NODE_OPTIONS="--import=./patchstack/guard.mjs"\n']]) {
        writeFileSync(join(dir, file!), text!);
        expect(verifyProbes(dir).unimportedGuards).toEqual([]);
        rmSync(join(dir, file!));
      }
      // A walk stopped at its limit may not have reached the importing file: not reported.
      expect(verifyProbes(dir).unimportedGuards).toEqual(['patchstack/guard.mjs']);
      expect(verifyProbes(dir, 1).unimportedGuards).toEqual([]);
      // Imported by the app, it runs.
      writeFileSync(join(dir, 'app.js'), "require('./patchstack/guard.mjs');\nmodule.exports = async function (server) {};\n");
      const passed = cli(['probes', 'verify', dir]);
      expect(passed.status).toBe(0);
      expect(passed.stdout).toContain('This shows the probes are in these files. Verify the folder you deploy after its final install');
    } finally {
      remove();
    }
  });

  it('passes a compiled output folder that holds no dependencies, and reads its ES module guard\'s rules', () => {
    const { dir, remove } = scratchDir('verify-tsc-output');
    try {
      mkdirSync(join(dir, 'patchstack'), { recursive: true });
      writeFileSync(join(dir, 'main.js'), 'import "./patchstack/guard.js";\nimport { start } from "tiny-dep";\nstart();\n');
      writeFileSync(join(dir, 'patchstack', 'guard.js'), 'import { createProtection, startGuardProbeRules } from "@patchstack/connect/protect";\nimport fallbackRules from "./rules.json";\nexport const protection = createProtection({ rules: fallbackRules });\nstartGuardProbeRules({});\n');
      cpSync(join(repoRoot, 'src', 'protect', 'templates', 'rules.json'), join(dir, 'patchstack', 'rules.json'));
      const report = verifyProbes(dir);
      expect(report.dependenciesElsewhere).toBe(true);
      expect(report.rules).toEqual([{ file: 'patchstack/guard.js', ok: true, how: './rules.json beside it' }]);
      const run = cli(['probes', 'verify', dir]);
      expect(run.stdout).toContain('? no dependency code in this folder');
      // Nothing here shows probes, or their absence: could not be established.
      expect(run.stdout).toContain('probes could not be established ?');
      expect(run.status).toBe(2);
      // A bundle whose bundler noted the dependencies in it is dependency code: without probes it fails.
      writeFileSync(join(dir, 'main.js'), '// node_modules/tiny-dep/index.js\nfunction start() {}\nimport "./patchstack/guard.js";\n');
      expect(verifyProbes(dir).dependenciesElsewhere).toBe(false);
      expect(cli(['probes', 'verify', dir]).status).toBe(1);
    } finally {
      remove();
    }
  });

  it('reads a TypeScript guard run under a loader, and its rules', () => {
    const { dir, remove } = scratchDir('verify-ts-guard');
    try {
      app(dir, '');
      rmSync(join(dir, 'patchstack', 'guard.mjs'));
      cpSync(join(repoRoot, 'src', 'protect', 'templates', 'generic-guard.ts'), join(dir, 'patchstack', 'guard.ts'));
      writeFileSync(join(dir, 'server.mjs'), "import './patchstack/guard.ts';\n");
      withScripts(dir, { start: 'tsx server.mjs', postinstall: 'patchstack-connect probes instrument --best-effort' });
      const report = verifyProbes(dir);
      expect(report.rules).toEqual([{ file: 'patchstack/guard.ts', ok: true, how: './rules.json beside it' }]);
      expect(report.loadTimeHooks).toBe(true);
      expect(report.unimportedGuards).toEqual([]);
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
    } finally {
      remove();
    }
  });

  it('gives no load-time hooks to an app Bun or Deno starts, and keeps them where Bun only installs', () => {
    const { dir, remove } = scratchDir('verify-bun-deno');
    try {
      app(dir, HOOKS_GUARD());
      const step = 'patchstack-connect probes instrument --best-effort';
      withScripts(dir, { start: 'node server.mjs', postinstall: step, preinstall: 'bun install' });
      expect(verifyProbes(dir).loadTimeHooks).toBe(true);
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
      for (const start of ['bun server.mjs', 'bun run server.mjs', 'deno run -A server.mjs']) {
        withScripts(dir, { start, postinstall: step });
        const report = verifyProbes(dir);
        expect(report.runtime).toBe(start.startsWith('deno') ? 'deno' : 'bun');
        expect(report.loadTimeHooks).toBe(false);
        const run = cli(['probes', 'verify', dir]);
        expect(run.stdout).toContain(`✗ the start command runs ${start.startsWith('deno') ? 'Deno' : 'Bun'}, where the load-time hooks do not run`);
        expect(run.status).toBe(1);
      }
      // A Cloudflare Worker: a wrangler config.
      withScripts(dir, { start: 'wrangler dev', postinstall: step });
      writeFileSync(join(dir, 'wrangler.toml'), 'name = "app"\nmain = "server.mjs"\n');
      expect(verifyProbes(dir)).toMatchObject({ runtime: 'workers', loadTimeHooks: false });
      const worker = cli(['probes', 'verify', dir]);
      expect(worker.stdout).toContain('✗ the app runs on Cloudflare Workers, where the load-time hooks do not run');
      expect(worker.status).toBe(1);
      rmSync(join(dir, 'wrangler.toml'));
      // A deno.json start task, with no package.json start script.
      withScripts(dir, { postinstall: step });
      writeFileSync(join(dir, 'deno.json'), JSON.stringify({ tasks: { start: 'deno run -A server.mjs' } }));
      expect(verifyProbes(dir).runtime).toBe('deno');
      // On disk, the probes run under any runtime.
      instrumentOnDisk(dir, {});
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
    } finally {
      remove();
    }
  });

  it('fails a folder that is not there, or holds no JavaScript', () => {
    const { dir, remove } = scratchDir('verify-empty');
    try {
      const missing = cli(['probes', 'verify', join(dir, 'nope')]);
      expect(missing.stdout).toContain('no such folder');
      expect(missing.status).toBe(1);
      const empty = cli(['probes', 'verify', dir]);
      expect(empty.stdout).toContain('no JavaScript files here');
      expect(empty.status).toBe(1);
    } finally {
      remove();
    }
  });

  it('reads the chunks a small start entry loads', () => {
    const { dir, remove } = scratchDir('verify-split-bundle');
    try {
      app(dir, GUARD_BESIDE);
      instrumentOnDisk(dir, {});
      withScripts(dir, { start: 'node dist/server.js' });
      mkdirSync(join(dir, 'dist'), { recursive: true });
      const chunk = (text: string) => writeFileSync(join(dir, 'dist', 'app-1.js'), text);
      writeFileSync(join(dir, 'dist', 'server.js'), "const { app } = await import('./app-1.js');\napp();\n");
      // Rollup's CommonJS helper, and no notes: nothing says what is in it.
      chunk('function getDefaultExportFromCjs(x) { return x; }\nexport const app = () => {};\n');
      expect(verifyProbes(dir).entryBundle).toEqual({ file: 'dist/app-1.js', packages: [], instrumented: false, unreadable: true, chunk: true });
      const run = cli(['probes', 'verify', dir]);
      expect(run.stdout).toContain("? dist/app-1.js, which the start script's entry loads, is a bundle with no notes");
      expect(run.status).toBe(2);
      // A large file with neither is one too, in the build's output.
      chunk(`export const app = () => {};\n${'// a line of ordinary code, forty long\n'.repeat(4000)}`);
      expect(verifyProbes(dir).entryBundle?.unreadable).toBe(true);
      // esbuild's notes name the packages.
      chunk('// node_modules/tiny-dep/index.js\nexport const app = () => {};\n');
      expect(verifyProbes(dir).entryBundle).toEqual({ file: 'dist/app-1.js', packages: ['tiny-dep'], instrumented: false, chunk: true });
      expect(cli(['probes', 'verify', dir]).status).toBe(1);
      // The app's own files are no bundle, however large, nor where they name a path in node_modules.
      const table = Array.from({ length: 4000 }, (_, i) => `export const x${i} = "a line of ordinary code";\n`).join('');
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, dependencies: { 'tiny-dep': '1.0.0' } }));
      chunk(`import { shout } from 'tiny-dep';\nexport const app = () => shout('./node_modules/tiny-dep/index.js');\n${table}`);
      expect(verifyProbes(dir).entryBundle).toBeUndefined();
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
      // Nor is the server Next.js writes for standalone output, with the app's config on one line.
      writeFileSync(join(dir, 'dist', 'server.js'), `const nextConfig = {"alias":"./node_modules/.cache/patchstack-probes/stub.mjs"${',"a":1'.repeat(500)}};\nprocess.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig);\n`);
      expect(verifyProbes(dir).entryBundle).toBeUndefined();
    } finally {
      remove();
    }
  });

  it('fails a file with dependency code and no probes beside one that carries them, by name', async () => {
    const { dir, remove } = scratchDir('verify-two-builds');
    try {
      const esbuild = await import('esbuild');
      app(dir, GUARD_BESIDE);
      withScripts(dir, { build: 'node build.mjs', start: 'node release/server.cjs' });
      writeFileSync(join(dir, 'server.cjs'), "const { shout } = require('tiny-dep');\nconsole.log(shout(require('./query.cjs').ask('ok')));\n");
      writeFileSync(join(dir, 'query.cjs'), "exports.ask = (text) => require('tiny-dep').shout(text);\n");
      const build = (name: string, plugin: boolean) => esbuild.build({
        entryPoints: [join(dir, name)], bundle: true, platform: 'node', format: 'cjs', outfile: join(dir, 'release', name), absWorkingDir: dir, logLevel: 'silent',
        external: name === 'server.cjs' ? ['./query.cjs'] : [], plugins: plugin ? [patchstackProbesEsbuild({ include: ['*'] }) as never] : [],
      });
      await build('server.cjs', true);
      await build('query.cjs', false);
      expect(verifyProbes(dir).entryBundle).toEqual({ file: 'release/query.cjs', packages: ['tiny-dep'], instrumented: false, chunk: true });
      const run = cli(['probes', 'verify', dir]);
      expect(run.stdout).toContain("✗ release/query.cjs, which the start script's entry loads, bundles tiny-dep without probes");
      expect(run.status).toBe(1);
      // Nuxt's own code, as in the self-test; with a dependency beside it the file still fails.
      const nuxt = '// node_modules/nuxt/dist/app/components/nuxt-link.js\nfunction link(to) {\n  return resolve(to);\n}\n';
      const query = readFileSync(join(dir, 'release', 'query.cjs'), 'utf8');
      writeFileSync(join(dir, 'release', 'query.cjs'), nuxt);
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
      writeFileSync(join(dir, 'release', 'query.cjs'), nuxt + query);
      expect(verifyProbes(dir).entryBundle).toMatchObject({ file: 'release/query.cjs', packages: ['tiny-dep'], instrumented: false });
      await build('query.cjs', true);
      expect(verifyProbes(dir).entryBundle).toMatchObject({ file: 'release/server.cjs', instrumented: true });
    } finally {
      remove();
    }
  });

  it('passes a chunk without probes where the plugin was told to leave its packages out', async () => {
    const { dir, remove } = scratchDir('verify-narrowed-plugin');
    try {
      const esbuild = await import('esbuild');
      app(dir, GUARD_BESIDE);
      cpSync(join(dir, 'node_modules', 'tiny-dep'), join(dir, 'node_modules', 'left-out'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', 'left-out', 'package.json'), JSON.stringify({ name: 'left-out', version: '1.0.0', main: 'index.js' }));
      withScripts(dir, { build: 'node build.mjs', start: 'node release/server.js' });
      writeFileSync(join(dir, 'server.mjs'), "import './patchstack/guard.mjs';\nimport { shout } from 'tiny-dep';\nconst { ask } = await import('./query.mjs');\nconsole.log(shout(ask('ok')));\n");
      writeFileSync(join(dir, 'query.mjs'), "import { shout } from 'left-out';\nexport const ask = (text) => shout(text);\n");
      const build = (options: object) => esbuild.build({
        entryPoints: [join(dir, 'server.mjs')], bundle: true, splitting: true, platform: 'node', format: 'esm', outdir: join(dir, 'release'), chunkNames: 'chunks/[name]-[hash]',
        absWorkingDir: dir, logLevel: 'silent', external: ['typescript', '@patchstack/connect/*', './patchstack/*'], plugins: [patchstackProbesEsbuild(options) as never],
      });
      for (const options of [{ exclude: ['left-out'] }, { include: ['tiny-dep'] }]) {
        restoreOnDisk(dir);
        rmSync(join(dir, 'release'), { recursive: true, force: true });
        await build(options);
        cpSync(join(dir, 'patchstack'), join(dir, 'release', 'patchstack'), { recursive: true });
        instrumentOnDisk(dir, {});
        expect(verifyProbes(dir).entryBundle).toMatchObject({ file: 'release/server.js', instrumented: true });
        expect(cli(['probes', 'verify', dir]).status).toBe(0);
      }
      // A map that does not say so, as an older version writes it, leaves the chunk to be judged by its probes.
      const map = join(dir, 'release', 'patchstack-probes.json');
      const { narrowed, ...older } = JSON.parse(readFileSync(map, 'utf8'));
      expect(narrowed).toBe(true);
      writeFileSync(map, JSON.stringify(older));
      expect(verifyProbes(dir).entryBundle).toMatchObject({ packages: ['left-out'], instrumented: false, chunk: true });
    } finally {
      remove();
    }
  });

  it('passes a build that bundles only the app\'s own code and guard, and leaves packages external', async () => {
    const { dir, remove } = scratchDir('verify-packages-external');
    try {
      const esbuild = await import('esbuild');
      app(dir, GUARD_INLINED);
      instrumentOnDisk(dir, {});
      withScripts(dir, { build: 'tsup', start: 'node dist/server.mjs' });
      const build = (external: Record<string, unknown>) => esbuild.build({ entryPoints: [join(dir, 'server.mjs')], bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'dist', 'server.mjs'), absWorkingDir: dir, logLevel: 'silent', legalComments: 'none', ...external });
      await build({ packages: 'external' });
      expect(verifyProbes(dir).entryBundle).toBeUndefined();
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
      // Connect alone left out: the dependencies are in it.
      for (const minifyWhitespace of [false, true]) {
        restoreOnDisk(dir);
        await build({ external: ['@patchstack/connect'], minifyWhitespace });
        instrumentOnDisk(dir, {});
        expect(cli(['probes', 'verify', dir]).status).toBe(1);
      }
    } finally {
      remove();
    }
  });

  it('cannot pass a build whose files neither carry probes nor import a dependency', () => {
    const { dir, remove } = scratchDir('verify-unseen');
    try {
      app(dir, GUARD_BESIDE);
      instrumentOnDisk(dir, {});
      withScripts(dir, { build: 'rollup -c', start: 'node release/server.js' });
      mkdirSync(join(dir, 'release'), { recursive: true });
      const chunk = (text: string) => writeFileSync(join(dir, 'release', 'app-1.js'), text);
      writeFileSync(join(dir, 'release', 'server.js'), "const { app } = await import('./app-1.js');\napp();\n");
      chunk('export const app=()=>String(1).toUpperCase();\n');
      expect(verifyProbes(dir).entryBundle).toEqual({ file: 'release/server.js', packages: [], instrumented: false, unreadable: true, unseen: true });
      const run = cli(['probes', 'verify', dir]);
      expect(run.stdout).toContain("? the start script's entry release/server.js and the files it loads carry no probes and import none of the app's dependencies");
      expect(run.status).toBe(2);
      expect(probeVerifyPassed(verifyProbes(dir), 'working')).toBe(false);
      // The same files from a compiler are the app's own.
      withScripts(dir, { build: 'tsc', start: 'node release/server.js' });
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
      withScripts(dir, { build: 'rollup -c', start: 'node release/server.js' });
      // One that leaves its dependencies in node_modules, or carries their probes, passes.
      chunk("import { shout } from 'tiny-dep';\nexport const app = () => shout('ok');\n");
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
      chunk('__patchstack_probes.r("k",1,"tiny-dep@1.0.0:index.js:",0);export const app=()=>{};\n');
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
    } finally {
      remove();
    }
  });

  it('cannot pass a start bundle it cannot read, and fails one that inlines the guard without probes', () => {
    const { dir, remove } = scratchDir('verify-unnoted-bundle');
    try {
      app(dir, GUARD_BESIDE);
      instrumentOnDisk(dir, {});
      withScripts(dir, { start: 'NODE_ENV=production node dist/server.cjs' });
      mkdirSync(join(dir, 'dist'), { recursive: true });
      // Webpack production output: no notes of the packages in it, and no probes.
      writeFileSync(join(dir, 'dist', 'server.cjs'), `(()=>{var __webpack_modules__={1:e=>{e.exports=function(t){return String(t).toUpperCase()}}};${'var x=1;'.repeat(300)}})();\n`);
      const report = verifyProbes(dir);
      expect(report.entryBundle).toEqual({ file: 'dist/server.cjs', packages: [], instrumented: false, unreadable: true });
      const run = cli(['probes', 'verify', dir]);
      expect(run.stdout).toContain("? the start script's entry dist/server.cjs is a bundle with no notes");
      expect(run.status).toBe(2);
      // The guard inlined in it, without probes: the dependencies are in it too, and carry none.
      writeFileSync(join(dir, 'dist', 'server.cjs'), `const rules = { rules: [{ id: "ps-fallback-sql" }] };\nmodule.exports = rules;\n`);
      expect(verifyProbes(dir).entryBundle).toEqual({ file: 'dist/server.cjs', packages: [], instrumented: false });
      expect(cli(['probes', 'verify', dir]).status).toBe(1);
    } finally {
      remove();
    }
  });

  it('counts the load-time hooks a start script loads, as under Yarn Plug\'n\'Play', () => {
    const { dir, remove } = scratchDir('verify-start-hooks');
    try {
      app(dir, GUARD_BESIDE);
      writeFileSync(join(dir, '.pnp.cjs'), '');
      expect(cli(['probes', 'verify', dir]).status).toBe(1);
      withScripts(dir, { start: 'node -r ./.pnp.cjs --import @patchstack/connect/probes/register server.mjs' });
      expect(verifyProbes(dir).loadTimeHooks).toBe(true);
      expect(cli(['probes', 'verify', dir]).status).toBe(0);
    } finally {
      remove();
    }
  });

  it('does not take Connect\'s own files for guards when pointed at node_modules', () => {
    const { dir, remove } = scratchDir('verify-node-modules');
    try {
      app(dir, GUARD_BESIDE);
      instrumentOnDisk(dir, {});
      const report = verifyProbes(join(dir, 'node_modules'));
      expect(report.rules).toEqual([]);
      expect(report.unimportedGuards).toEqual([]);
      expect(cli(['probes', 'verify', join(dir, 'node_modules')]).status).toBe(0);
    } finally {
      remove();
    }
  });
});

/** A zip archive of these files: stored, or deflated. */
function zip(files: Record<string, string>, deflate = false): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const body = deflate ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
