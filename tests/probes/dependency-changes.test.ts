import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { wireProbes } from '../../src/protect/install/probes.js';

// The step `protect` wires runs again after every change to the dependencies: an added package, a version
// bump, a fresh `npm ci` tree and a pnpm layout each come out instrumented by the next install or build.
// The scripts run as the package manager runs them, through a shell, with `patchstack-connect` on PATH.

const cli = resolve(__dirname, '../../dist/cli.js');
const MARKER = '__patchstack_probes';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const source = (name: string, version: string) =>
  `exports.${name.replace(/-/g, '_')} = function parse(input) { return String(input).split("&").concat(${JSON.stringify(version)}); };\n`;

function writePackage(dir: string, name: string, version: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), source(name, version));
  return join(dir, 'index.js');
}

function app(scripts: Record<string, string>, stack: string): { dir: string; run: (script: string) => void; depend: (name: string, version: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'ps-dependency-changes-'));
  dirs.push(dir);
  const bin = join(dir, '.bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'patchstack-connect'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`, { mode: 0o755 });
  // The app's own build step, which these tests do not need to run.
  writeFileSync(join(bin, 'tsc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const manifest = { name: 'app', version: '1.0.0', scripts, dependencies: { express: '5' } as Record<string, string> };
  const save = () => writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
  save();
  writeFileSync(join(dir, 'server.js'), "const express = require('express');\nconst app = express();\napp.listen(3000);\n");
  expect(wireProbes(dir, stack).changed).toEqual(['package.json']);
  const wired = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as typeof manifest;
  Object.assign(manifest.scripts, wired.scripts);
  return {
    dir,
    run: (script) => {
      const command = manifest.scripts[script];
      expect(command, script).toContain('patchstack-connect probes instrument');
      const result = spawnSync('sh', ['-c', command!], {
        cwd: dir,
        encoding: 'utf8',
        // No request leaves the machine: the advisory lookup goes to a closed port and falls back to the bundled list.
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off' },
      });
      expect(result.status, result.stderr).toBe(0);
    },
    depend: (name, version) => {
      manifest.dependencies[name] = version;
      save();
    },
  };
}

const carries = (file: string) => readFileSync(file, 'utf8').includes(MARKER);

describe.skipIf(!existsSync(cli))('after a dependency change, the wired step', () => {
  it('instruments an added package, a bumped version and a fresh npm ci tree on the next install (postinstall)', () => {
    const { dir, run, depend } = app({ start: 'node server.js' }, 'express');
    const modules = join(dir, 'node_modules');
    depend('lib-a', '1.0.0');
    const a = writePackage(join(modules, 'lib-a'), 'lib-a', '1.0.0');
    run('postinstall');
    expect(carries(a)).toBe(true);

    // A new package in node_modules and package.json; the next full install runs postinstall again.
    depend('lib-b', '1.0.0');
    const b = writePackage(join(modules, 'lib-b'), 'lib-b', '1.0.0');
    run('postinstall');
    expect(carries(b)).toBe(true);
    expect(carries(a)).toBe(true);

    // A version bump replaces the package's files with the new release's, which carry no probes.
    depend('lib-a', '2.0.0');
    writePackage(join(modules, 'lib-a'), 'lib-a', '2.0.0');
    expect(carries(a)).toBe(false);
    run('postinstall');
    expect(carries(a)).toBe(true);
    expect(readFileSync(a, 'utf8')).toContain('"2.0.0"');

    // npm ci: node_modules removed and installed again, the record of the earlier run with it.
    rmSync(modules, { recursive: true, force: true });
    writePackage(join(modules, 'lib-a'), 'lib-a', '2.0.0');
    writePackage(join(modules, 'lib-b'), 'lib-b', '1.0.0');
    run('postinstall');
    expect(carries(a)).toBe(true);
    expect(carries(b)).toBe(true);
  });

  it('instruments the new version in a pnpm layout, where the bump is a new folder the link points at', () => {
    const { dir, run, depend } = app({ start: 'node server.js' }, 'express');
    const modules = join(dir, 'node_modules');
    depend('lib-a', '1.0.0');
    const one = writePackage(join(modules, '.pnpm', 'lib-a@1.0.0', 'node_modules', 'lib-a'), 'lib-a', '1.0.0');
    symlinkSync(join('.pnpm', 'lib-a@1.0.0', 'node_modules', 'lib-a'), join(modules, 'lib-a'), 'dir');
    run('postinstall');
    expect(carries(one)).toBe(true);

    depend('lib-a', '2.0.0');
    const two = writePackage(join(modules, '.pnpm', 'lib-a@2.0.0', 'node_modules', 'lib-a'), 'lib-a', '2.0.0');
    rmSync(join(modules, 'lib-a'));
    symlinkSync(join('.pnpm', 'lib-a@2.0.0', 'node_modules', 'lib-a'), join(modules, 'lib-a'), 'dir');
    run('postinstall');
    expect(carries(two)).toBe(true);
  });

  it('instruments the bumped version on the next build, and the restore before it leaves the new files alone (build wrapper)', () => {
    const { dir, run, depend } = app({ build: 'tsc', start: 'node dist/index.js' }, 'generic');
    const modules = join(dir, 'node_modules');
    depend('lib-a', '1.0.0');
    const a = writePackage(join(modules, 'lib-a'), 'lib-a', '1.0.0');
    run('build');
    expect(carries(a)).toBe(true);

    // An install between two builds brings 2.0.0: the next build's `probes restore` must not put 1.0.0 back.
    depend('lib-a', '2.0.0');
    writePackage(join(modules, 'lib-a'), 'lib-a', '2.0.0');
    depend('lib-b', '1.0.0');
    const b = writePackage(join(modules, 'lib-b'), 'lib-b', '1.0.0');
    run('build');
    expect(carries(a)).toBe(true);
    expect(readFileSync(a, 'utf8')).toContain('"2.0.0"');
    expect(carries(b)).toBe(true);
  });
});
