import { afterEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wireBuildScripts } from '../src/setup.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

it('scans when npm adds or removes one package, and lets npm remove the CLI itself', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ps-package-change-'));
  dirs.push(cwd);
  const local = (name: string, extra: object = {}): void => {
    mkdirSync(join(cwd, name));
    writeFileSync(join(cwd, name, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...extra }));
  };
  local('synthetic-cli', { bin: { 'patchstack-connect': 'cli.cjs' } });
  writeFileSync(
    join(cwd, 'synthetic-cli/cli.cjs'),
    '#!/usr/bin/env node\nrequire("node:fs").appendFileSync("events.txt", process.env.npm_lifecycle_event + "\\n");\n',
    { mode: 0o755 },
  );
  local('synthetic-added');
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ name: 'synthetic-app', private: true, dependencies: { 'synthetic-cli': 'file:./synthetic-cli' } }),
  );
  wireBuildScripts(cwd, 'npm');

  const npm = (...args: string[]): string[] => {
    rmSync(join(cwd, 'events.txt'), { force: true });
    const run = spawnSync('npm', [...args, '--offline', '--no-audit', '--no-fund'], {
      cwd, encoding: 'utf8', shell: process.platform === 'win32',
    });
    expect(run.status, run.stderr).toBe(0);
    const events = join(cwd, 'events.txt');
    return existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : [];
  };

  expect(npm('install')).toContain('postinstall');
  expect(npm('install', './synthetic-added')).toEqual(['dependencies']);
  expect(npm('uninstall', 'synthetic-added')).toEqual(['dependencies']);
  expect(npm('uninstall', 'synthetic-cli')).toEqual([]);
}, 60_000);
