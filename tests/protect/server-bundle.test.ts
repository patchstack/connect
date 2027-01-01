import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { probeChecks, unwireProbes, wireProbes } from '../../src/protect/install/probes.js';

// A build script that bundles the server for Node (esbuild --bundle --platform=node) puts the dependency
// files into the bundle as they are when it runs: `probes instrument` goes before it, and `protect
// --check` fails a build script that bundles first.

const root = resolve(__dirname, '../..');
const cli = join(root, 'dist', 'cli.js');
const esbuild = join(root, 'node_modules', '.bin', 'esbuild');
const BUNDLE = 'esbuild server.js --bundle --platform=node --external:@patchstack/connect --outfile=dist/server.cjs';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(build: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-server-bundle-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { express: '5', 'lib-a': '1.0.0' }, scripts: { build, start: 'node dist/server.cjs' } }, null, 2));
  writeFileSync(join(dir, 'server.js'), "const express = require('express');\nconst { parse } = require('lib-a');\nconst app = express();\napp.get('/', (req, res) => res.json(parse(req.query.q)));\napp.listen(3000);\n");
  for (const [name, source] of [['express', 'module.exports = () => ({ get() {}, listen() {} });\n'], ['lib-a', 'exports.parse = function parse(input) { return String(input).split("&"); };\n']]) {
    mkdirSync(join(dir, 'node_modules', name!), { recursive: true });
    writeFileSync(join(dir, 'node_modules', name!, 'package.json'), JSON.stringify({ name, version: name === 'express' ? '5.0.0' : '1.0.0', main: 'index.js' }));
    writeFileSync(join(dir, 'node_modules', name!, 'index.js'), source!);
  }
  return dir;
}

const buildScript = (dir: string) => (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts: { build: string } }).scripts.build;

describe('a build script that bundles the server for Node', () => {
  it('gets probes instrument before the bundle, and keeps it there on a second run', () => {
    const dir = app(`tsc --noEmit && ${BUNDLE}`);
    wireProbes(dir, 'express');
    const parts = buildScript(dir).split(' && ');
    expect(parts[0]).toBe('patchstack-connect probes restore --best-effort');
    expect(parts[1]).toBe('tsc --noEmit');
    expect(parts[2]).toMatch(/^patchstack-connect probes instrument /);
    expect(parts[3]).toBe(BUNDLE);
    expect(parts).toHaveLength(4);
    const wired = buildScript(dir);
    wireProbes(dir, 'express');
    expect(buildScript(dir)).toBe(wired);
  });

  it('knows a rollup bundle for the server where the start script runs its output', () => {
    const rolled = (config: string) => {
      const dir = app('rollup -c && cp -R patchstack dist/');
      writeFileSync(join(dir, 'rollup.config.js'), config);
      wireProbes(dir, 'express');
      return buildScript(dir).split(' && ').findIndex((part) => / probes instrument /.test(part)) === 1;
    };
    expect(rolled("export default { input: 'server.js', output: { dir: './dist', format: 'es' } };\n")).toBe(true);
    expect(rolled("export default { input: 'server.js', output: { file: 'dist/server.cjs', format: 'cjs' } };\n")).toBe(true);
    // Another output, a browser build, or one beside the server's.
    expect(rolled("export default { input: 'src/client.js', output: { dir: 'dist', format: 'es' } };\n")).toBe(false);
    expect(rolled("export default { input: 'app.js', output: { dir: 'public', format: 'es' } };\n")).toBe(false);
    expect(rolled("export default { input: 'app.js', output: { file: 'dist/app.js', format: 'iife' } };\n")).toBe(false);
    expect(rolled("export default [{ input: 'server.js', output: { dir: 'dist' } }, { input: 'app.js', output: { dir: 'dist' } }];\n")).toBe(false);
  });

  it('knows a rollup build of several inputs for Node by the built-ins it leaves out', () => {
    const rolled = (input: string, external: string, dir = 'release/node') => {
      const at = app('rollup -c');
      const manifest = JSON.parse(readFileSync(join(at, 'package.json'), 'utf8'));
      manifest.scripts.start = `node ${dir}/server.js`;
      writeFileSync(join(at, 'package.json'), JSON.stringify(manifest));
      writeFileSync(join(at, 'rollup.config.js'), `export default { input: ${input}, output: { dir: '${dir}', format: 'es' }, ${external} };\n`);
      wireProbes(at, 'express');
      return buildScript(at).split(' && ').findIndex((part) => / probes instrument /.test(part)) === 1;
    };
    const NODE = "external: (id) => id.startsWith('node:') || id.includes('patchstack')";
    expect(rolled("['server.js', 'jobs.js']", NODE)).toBe(true);
    expect(rolled("['server.js', 'jobs.js']", 'external: [/^node:/]', 'dist')).toBe(true);
    expect(rolled("{ server: 'src/main.js', jobs: 'src/jobs.js' }", "external: ['http', 'fs']")).toBe(true);
    // Nothing says it is for Node, an input for the browser, inputs it cannot read, or none the start script runs.
    expect(rolled("['server.js', 'jobs.js']", 'plugins: []')).toBe(false);
    expect(rolled("['server.js', 'client.js']", NODE)).toBe(false);
    expect(rolled("['server.js', ...pages]", NODE)).toBe(false);
    expect(rolled("['main.js', 'jobs.js']", NODE)).toBe(false);
  });

  it('knows a tsup build that bundles dependencies for Node, and keeps any other apart', () => {
    const built = (config: string, build = 'tsup') => {
      const dir = app(`${build} && cp -R patchstack dist/`);
      writeFileSync(join(dir, 'tsup.config.ts'), config);
      const said: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { said.push(String(line)); });
      try {
        wireProbes(dir, 'express');
      } finally {
        spy.mockRestore();
      }
      const parts = buildScript(dir).split(' && ');
      return { first: parts.findIndex((part) => / probes instrument /.test(part)) < parts.indexOf(build), warned: / runs tsup, and its config does not show/.test(said.join('\n')) };
    };
    const FIRST = { first: true, warned: false };
    expect(built("export default { entry: ['server.js', 'jobs.js'], platform: 'node', noExternal: ['express'] };\n")).toEqual(FIRST);
    expect(built("export default { entry: ['src/server.ts'], noExternal: [/.*/] };\n")).toEqual(FIRST);
    expect(built("export default { entry: ['src/index.ts'], noExternal: [/.*/] };\n", 'tsup --platform node')).toEqual(FIRST);
    // A browser build in the same config, or one that may be.
    expect(built("export default [{ entry: ['server.js'], platform: 'node', noExternal: ['express'] }, { entry: ['app.js'], platform: 'browser' }];\n")).toEqual({ first: false, warned: true });
    expect(built("export default [{ entry: ['server.js'], platform: 'node', noExternal: ['express'] }, { entry: ['app.js'] }];\n")).toEqual({ first: false, warned: true });
    expect(built("export default { entry: ['server.js', 'client.js'], noExternal: ['express'] };\n")).toEqual({ first: false, warned: true });
    // Dependencies stay outside by default: the step after the build reaches them.
    expect(built("export default { entry: ['server.js'], platform: 'node' };\n")).toEqual({ first: false, warned: false });
  });

  it('puts the originals back straight after the bundle where a browser build follows it, instruments again at the end, once, and removal takes it all out', () => {
    const original = `${BUNDLE} && vite build`;
    const dir = app(original);
    wireProbes(dir, 'express');
    const parts = buildScript(dir).split(' && ');
    expect(parts[0]).toBe('patchstack-connect probes restore --best-effort');
    expect(parts[1]).toMatch(/^patchstack-connect probes instrument /);
    expect(parts.slice(2, 5)).toEqual([BUNDLE, 'patchstack-connect probes restore --best-effort', 'vite build']);
    expect(parts[5]).toBe(parts[1]);
    expect(parts).toHaveLength(6);
    const wired = buildScript(dir);
    wireProbes(dir, 'express');
    expect(buildScript(dir)).toBe(wired);
    // A script wired before this, with no restore after the bundle and no step at the end, gets both.
    writeFileSync(join(dir, 'package.json'), readFileSync(join(dir, 'package.json'), 'utf8').replace(`${BUNDLE} && patchstack-connect probes restore --best-effort && vite build && ${parts[5]!.replace(/"/g, '\\"')}`, `${BUNDLE} && vite build`));
    expect(buildScript(dir)).toBe(`${parts[0]} && ${parts[1]} && ${BUNDLE} && vite build`);
    wireProbes(dir, 'express');
    expect(buildScript(dir)).toBe(wired);
    expect(unwireProbes(dir).changed).toContain('package.json');
    expect(buildScript(dir)).toBe(original);
  });

  it('ends with node_modules instrumented, externals included, where a browser build follows a bundle that leaves a package out', () => {
    const bundle = 'esbuild server.js --bundle --platform=node --external:lib-a --external:@patchstack/connect --outfile=dist/server.cjs';
    const dir = app(`${bundle} && vite build`);
    wireProbes(dir, 'express');
    const parts = buildScript(dir).split(' && ');
    // The browser build reads the originals (a restore before it, no instrument between); the step is last.
    const vite = parts.indexOf('vite build');
    expect(parts[vite - 1]).toBe('patchstack-connect probes restore --best-effort');
    expect(parts[parts.length - 1]).toMatch(/^patchstack-connect probes instrument /);
    if (!existsSync(cli) || !existsSync(esbuild)) return;
    const bin = join(dir, '.bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'patchstack-connect'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`, { mode: 0o755 });
    symlinkSync(esbuild, join(bin, 'esbuild'));
    // The browser build, as a script that records whether lib-a carries probes when it runs.
    writeFileSync(join(bin, 'vite'), `#!/bin/sh\nif grep -q __patchstack_probes node_modules/lib-a/index.js; then echo probes > vite-saw; else echo originals > vite-saw; fi\n`, { mode: 0o755 });
    const result = spawnSync('sh', ['-c', buildScript(dir)], {
      cwd: dir, encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(readFileSync(join(dir, 'vite-saw'), 'utf8').trim()).toBe('originals');
    expect(readFileSync(join(dir, 'node_modules', 'lib-a', 'index.js'), 'utf8')).toContain('__patchstack_probes');
  }, 60_000);

  it('ends with the step where the bundle leaves every package out (--packages=external)', () => {
    const bundle = 'esbuild server.js --bundle --platform=node --packages=external --outfile=dist/server.cjs';
    const dir = app(`${bundle} && vite build`);
    wireProbes(dir, 'express');
    const parts = buildScript(dir).split(' && ');
    expect(parts.slice(0, 3)).toEqual(['patchstack-connect probes restore --best-effort', bundle, 'vite build']);
    expect(parts[3]).toMatch(/^patchstack-connect probes instrument /);
    expect(parts).toHaveLength(4);
  });

  it('moves a step written after the bundle to before it', () => {
    const dir = app(`patchstack-connect probes restore --best-effort && ${BUNDLE} && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort`);
    expect(probeChecks(dir, false)).toContainEqual(expect.objectContaining({ ok: false, deploy: true, label: `the server bundle is built after \`probes instrument\` (package.json: \`${BUNDLE}\`)` }));
    expect(wireProbes(dir, 'express').changed).toContain('package.json');
    expect(buildScript(dir)).toBe(`patchstack-connect probes restore --best-effort && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort && ${BUNDLE}`);
    expect(probeChecks(dir, false).some((c) => c.label.startsWith('the server bundle is built after'))).toBe(false);
  });

  it.skipIf(!existsSync(cli) || !existsSync(esbuild))('fails protect --check --strict where the bundle comes first, even with the guard\'s load-time hooks', () => {
    const dir = app(BUNDLE);
    const env = { ...process.env, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' };
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, 'protect', ...args], { cwd: dir, encoding: 'utf8', env });
    expect(run().status).toBe(0);
    expect(run('--check', '--strict').stdout).not.toContain('the server bundle is built after');
    const scripts = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    scripts.scripts.build = `patchstack-connect probes restore --best-effort && ${BUNDLE} && patchstack-connect probes instrument --best-effort`;
    writeFileSync(join(dir, 'package.json'), JSON.stringify(scripts, null, 2));
    const strict = run('--check', '--strict');
    expect(strict.stdout).toContain('✗ the server bundle is built after `probes instrument`');
    expect(strict.status).toBe(1);
  }, 60_000);

  it.skipIf(!existsSync(cli) || !existsSync(esbuild))('bundles the instrumented files when the wired build script runs', () => {
    const dir = app(BUNDLE);
    wireProbes(dir, 'express');
    const bin = join(dir, '.bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'patchstack-connect'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`, { mode: 0o755 });
    symlinkSync(esbuild, join(bin, 'esbuild'));
    const result = spawnSync('sh', ['-c', buildScript(dir)], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(readFileSync(join(dir, 'dist', 'server.cjs'), 'utf8')).toContain('__patchstack_probes');
  }, 60_000);
});

// webpack and rollup say in their config whether they bundle for Node: where the command or config says so,
// and nothing in it builds for the browser, the step goes before them as it does for esbuild.
describe('a webpack or rollup build of the server', () => {
  const RESTORE = 'patchstack-connect probes restore --best-effort';
  const wiredWith = (build: string, files: Record<string, string>) => {
    const dir = app(build);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const said: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => { said.push(String(line)); });
    try {
      wireProbes(dir, 'express');
    } finally {
      spy.mockRestore();
    }
    return { dir, parts: buildScript(dir).split(' && '), said: said.join('\n') };
  };

  it('puts the step before webpack --target node', () => {
    const { parts } = wiredWith('webpack --mode production --target node', {});
    expect(parts[0]).toBe(RESTORE);
    expect(parts[1]).toMatch(/^patchstack-connect probes instrument /);
    expect(parts[2]).toBe('webpack --mode production --target node');
    expect(parts).toHaveLength(3);
  });

  it("puts the step before webpack where its config's only target is node, and --check sees nothing to fix", () => {
    const { parts, dir } = wiredWith('webpack --mode production', { 'webpack.config.js': "module.exports = { entry: './server.js', target: 'node', output: { filename: 'server.cjs' } };\n" });
    expect(parts[1]).toMatch(/^patchstack-connect probes instrument /);
    expect(parts[2]).toBe('webpack --mode production');
    expect(probeChecks(dir).some((line) => /bundles the server before/.test(line.hint ?? ''))).toBe(false);
  });

  it('puts the step before rollup -c where the config resolves for node and builds no browser output', () => {
    const config = "import resolve from '@rollup/plugin-node-resolve';\nexport default { input: 'server.js', output: { file: 'dist/server.cjs', format: 'cjs' }, plugins: [resolve({ exportConditions: ['node'] })] };\n";
    const { parts } = wiredWith('rollup -c', { 'rollup.config.mjs': config });
    expect(parts[1]).toMatch(/^patchstack-connect probes instrument /);
    expect(parts[2]).toBe('rollup -c');
  });

  it('moves a step written after a node-only rollup build to before it', () => {
    const config = "import { builtinModules } from 'node:module';\nexport default { input: 'server.js', output: { file: 'dist/server.cjs', format: 'cjs' }, external: builtinModules };\n";
    // Wired by a version that put the step after any rollup build.
    const { dir, parts: before } = wiredWith('rollup -c', {});
    expect(before[1]).toBe('rollup -c');
    writeFileSync(join(dir, 'rollup.config.mjs'), config);
    expect(probeChecks(dir).some((line) => /bundles the server before/.test(line.hint ?? ''))).toBe(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    wireProbes(dir, 'express');
    vi.restoreAllMocks();
    const parts = buildScript(dir).split(' && ');
    expect(parts.indexOf('rollup -c')).toBeGreaterThan(parts.findIndex((part) => /probes instrument/.test(part)));
  });

  it('keeps the step after a webpack config that also builds for the browser, and says the server bundle is not covered', () => {
    const config = "module.exports = [{ entry: './server.js', target: 'node' }, { entry: './client.js' }];\n";
    const { parts, said } = wiredWith('webpack', { 'webpack.config.js': config });
    expect(parts[0]).toBe(RESTORE);
    expect(parts[1]).toBe('webpack');
    expect(parts[2]).toMatch(/^patchstack-connect probes instrument /);
    expect(said).toMatch(/runs webpack, and its config does not show it bundles the server for Node only.*carries no probes: put `patchstack-connect probes instrument[^`]*` before webpack.*PatchstackProbesWebpackPlugin/s);
  });

  it('says a rollup build whose config it cannot find is not covered', () => {
    const { parts, said } = wiredWith('rollup -c', {});
    expect(parts[2]).toMatch(/^patchstack-connect probes instrument /);
    expect(said).toMatch(/runs rollup, and its config does not show/);
  });
});
