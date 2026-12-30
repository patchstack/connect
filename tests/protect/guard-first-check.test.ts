import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { loadsBeforeGuard } from '../../src/protect/install/guard-first.js';

// The guard's load-time hooks add probes only to what loads after the guard. `protect` puts the guard's
// require first in the entry; `protect --check` names an entry where something loads above it, and
// `--check --strict` fails there. `--check --runtime --strict` fails where the started app's self-test
// says `partial`.

const root = resolve(__dirname, '../..');
const cli = join(root, 'dist', 'cli.js');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-guard-first-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { express: '5' } }, null, 2));
  writeFileSync(join(dir, 'server.js'), "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n");
  return dir;
}

const run = (dir: string, args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [cli, 'protect', ...args], {
  cwd: dir, encoding: 'utf8', timeout: 60_000,
  env: { ...process.env, HOME: dir, PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', PATCHSTACK_TELEMETRY: 'off', ...env },
});

/** The entry with its first line (the guard's require, as `protect` put it) moved below the next one. */
function guardSecond(dir: string): void {
  const lines = readFileSync(join(dir, 'server.js'), 'utf8').split('\n');
  expect(lines[0]).toMatch(/["']\.\/patchstack\/guard/);
  writeFileSync(join(dir, 'server.js'), [lines[1], lines[0], ...lines.slice(2)].join('\n'));
}

describe('what loads before the guard', () => {
  const isGuard = (specifier: string) => specifier.startsWith('./patchstack/guard');
  const before = (file: string, ...lines: string[]) => loadsBeforeGuard(ts, file, lines.join('\n'), isGuard);
  const GUARD = 'const { patchstackMiddleware } = require("./patchstack/guard.cjs");';

  it('counts nothing that loads no module', () => {
    expect(before('server.ts', 'import type { Request } from "express";', GUARD)).toBe(false);
    expect(before('server.ts', 'import { type Request } from "express";', GUARD)).toBe(true);
    expect(before('server.ts', 'interface Options { port: number }', 'type Port = number;', GUARD)).toBe(false);
    expect(before('server.js', 'const PORT = process.env.PORT || 3000;', GUARD)).toBe(false);
    expect(before('server.js', '"use strict";', GUARD)).toBe(false);
    expect(before('server.js', '#!/usr/bin/env node', GUARD)).toBe(false);
    expect(before('server.js', 'require("dotenv").config();', GUARD)).toBe(false);
    expect(before('server.js', GUARD, 'const express = require("express");')).toBe(false);
  });

  it('counts no Node built-in, which carries no probes', () => {
    expect(before('server.mjs', "import process from 'node:process';", "import path from 'path';", GUARD)).toBe(false);
    expect(before('server.js', 'const http = require("node:http");', 'const fs = require("fs");', GUARD)).toBe(false);
    expect(before('server.mjs', "import process from 'node:process';", "import express from 'express';", GUARD)).toBe(true);
  });

  it('counts a require or an import of a package above it', () => {
    expect(before('server.js', 'const express = require("express");', GUARD)).toBe(true);
    expect(before('server.js', 'const PORT = Number(require("./config").port);', GUARD)).toBe(true);
    expect(before('server.ts', 'import express from "express";', GUARD)).toBe(true);
  });
});

describe.skipIf(!existsSync(cli))('the guard first in the entry', () => {
  it('protect puts it first; --check names an entry where it is not, and --strict fails there', () => {
    const dir = app();
    expect(run(dir, []).status).toBe(0);
    expect(run(dir, ['--check', '--strict']).status).toBe(0);
    guardSecond(dir);
    const plain = run(dir, ['--check']);
    expect(plain.status, plain.stdout).toBe(0);
    expect(plain.stdout).toMatch(/✗ the guard is the first import in server\.js — packages server\.js loads above the guard get no probes/);
    const strict = run(dir, ['--check', '--strict']);
    expect(strict.status).toBe(1);
    expect(strict.stdout).toContain('a deploy starts the app without dormant probes ✗');
    // `protect` moves it back.
    expect(run(dir, []).status).toBe(0);
    expect(readFileSync(join(dir, 'server.js'), 'utf8').split('\n')[0]).toMatch(/require\(["']\.\/patchstack\/guard/);
    expect(run(dir, ['--check', '--strict']).status).toBe(0);
  }, 120_000);

  it('names nothing where the step already ran on disk', () => {
    const dir = app();
    expect(run(dir, []).status).toBe(0);
    guardSecond(dir);
    mkdirSync(join(dir, 'node_modules', '.patchstack-probes'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '.patchstack-probes', 'journal.ndjson'), '');
    const onDisk = run(dir, ['--check', '--strict']);
    expect(onDisk.stdout).not.toContain('the guard is the first import');
    expect(onDisk.status, onDisk.stdout).toBe(0);
    rmSync(join(dir, 'node_modules'), { recursive: true });
    expect(run(dir, ['--check', '--strict']).status).toBe(1);
  }, 120_000);

  it('in an ES module entry too: a CommonJS package imported above the guard runs before its hooks', () => {
    const dir = app();
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, type: 'module' }, null, 2));
    writeFileSync(join(dir, 'server.js'), "import express from 'express';\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n");
    expect(run(dir, []).status).toBe(0);
    expect(readFileSync(join(dir, 'server.js'), 'utf8').split('\n')[0]).toMatch(/^import .*["']\.\/patchstack\/guard/);
    const first = run(dir, ['--check', '--strict']);
    expect(first.stdout).not.toContain('the guard is the first import');
    expect(first.status, first.stdout).toBe(0);
    guardSecond(dir);
    expect(readFileSync(join(dir, 'server.js'), 'utf8').split('\n')[0]).toBe("import express from 'express';");
    const second = run(dir, ['--check', '--strict']);
    expect(second.stdout).toMatch(/✗ the guard is the first import in server\.js/);
    expect(second.status).toBe(1);
    expect(run(dir, []).status).toBe(0);
    expect(run(dir, ['--check', '--strict']).status).toBe(0);
  }, 120_000);

  it('--check --runtime reads a partial self-test; --strict fails where nothing in the project adds probes', () => {
    const dir = app();
    // Connect as its package ships (the hooks instrument files under node_modules, the canary among them).
    const connect = join(dir, 'node_modules', '@patchstack', 'connect');
    mkdirSync(connect, { recursive: true });
    cpSync(join(root, 'package.json'), join(connect, 'package.json'));
    cpSync(join(root, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
    for (const name of ['express', 'typescript']) symlinkSync(join(root, 'node_modules', name), join(dir, 'node_modules', name), 'dir');
    expect(run(dir, []).status).toBe(0);
    // Probes switched on by the environment alone: nothing in the project shows they run, and --strict fails.
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, scripts: { start: 'node server.js' } }, null, 2));
    guardSecond(dir);
    const env = { PATCHSTACK_PROBES: '1' };
    expect(run(dir, ['--check', '--strict'], env).status).toBe(1);
    const plain = run(dir, ['--check', '--runtime'], env);
    expect(plain.stdout).toContain('probe self-test: partial ✗');
    expect(plain.status, plain.stdout).toBe(0);
    // Under --strict the static line fails first; a self-test that is not `working` fails it too (unit-tested
    // with selfTestFailsStrict).
    const strict = run(dir, ['--check', '--runtime', '--strict'], env);
    expect(strict.stdout).toContain('dormant probes are optional and not set up');
    expect(strict.status).toBe(1);
  }, 180_000);
});
