import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { expressAdapter } from '../../src/protect/install/adapters/express.js';
import { fastifyAdapter } from '../../src/protect/install/adapters/fastify.js';
import { nestjsAdapter } from '../../src/protect/install/adapters/nestjs.js';
import { parses } from '../../src/protect/install/source-scope.js';

/**
 * The guard's import is the entry's first.
 *
 * The guard applies its configuration and patch probe rules as it loads. A package the entry loads above
 * it has run its load-time code by then, so those rules see none of it, and the rule state reports a
 * restart as still needed after every restart. A shebang, the directive prologue, comments and the
 * statements that load the environment from a file at the head of the file stay above it; nothing else does.
 */
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-guard-first-'));
  dirs.push(dir);
  for (const [rel, contents] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, contents);
  }

  return dir;
}

const wire = (adapter: typeof expressAdapter, cwd: string) => adapter.wire(cwd, { cwd, force: false } as never);
const lines = (cwd: string, rel: string) => readFileSync(join(cwd, rel), 'utf8').split('\n');
const guardLine = (all: string[]) => all.findIndex((line) => /require\(|import\b/.test(line) && /patchstack\/guard/.test(line));

const EXPRESS_PKG = JSON.stringify({ name: 'fixture', dependencies: { express: '^4.19.2' } });
const EXPRESS_ESM_PKG = JSON.stringify({ name: 'fixture', type: 'module', dependencies: { express: '^4.19.2' } });

const CJS_ENTRY = [
  '#!/usr/bin/env node',
  '/*',
  ' * Example server. Licensed under the example licence.',
  ' */',
  "'use strict';",
  '',
  "const express = require('express');",
  "const cors = require('cors');",
  '',
  'const app = express();',
  'app.use(express.json());',
  'app.use(cors());',
  "app.get('/', (req, res) => res.send('ok'));",
  'app.listen(3000);',
  '',
].join('\n');

describe('a new install puts the guard first', () => {
  it('CommonJS: below the shebang, header comment and "use strict", above every require', () => {
    const cwd = project({ 'package.json': EXPRESS_PKG, 'server.js': CJS_ENTRY });
    expect(wire(expressAdapter, cwd).ok).toBe(true);

    const all = lines(cwd, 'server.js');
    expect(all.slice(0, 6)).toEqual(CJS_ENTRY.split('\n').slice(0, 6));
    expect(all[6]).toBe('const { patchstackMiddleware } = require("./patchstack/guard.cjs");');
    expect(all[7]).toBe("const express = require('express');");
    expect(parses(join(cwd, 'server.js'))).toBe(true);
    expect(expressAdapter.verify(cwd).wired).toBe(true);
  });

  it('ES module: the guard import is the first import statement', () => {
    const cwd = project({
      'package.json': EXPRESS_ESM_PKG,
      'server.js': [
        '// Example server.',
        "import express from 'express';",
        "import cors from 'cors';",
        '',
        'const app = express();',
        'app.use(express.json());',
        'app.use(cors());',
        'app.listen(3000);',
        '',
      ].join('\n'),
    });
    expect(wire(expressAdapter, cwd).ok).toBe(true);

    const all = lines(cwd, 'server.js');
    expect(all[0]).toBe('// Example server.');
    expect(all[1]).toBe('import { patchstackMiddleware } from "./patchstack/guard.js";');
    expect(all.findIndex((line) => line.startsWith('import ')) ).toBe(1);
    expect(expressAdapter.verify(cwd).wired).toBe(true);
  });

  it('TypeScript: first in a Fastify entry', () => {
    const cwd = project({
      'package.json': JSON.stringify({ name: 'fixture', type: 'module', dependencies: { fastify: '^5.0.0' } }),
      'src/server.ts': [
        "import Fastify from 'fastify';",
        "import type { FastifyInstance } from 'fastify';",
        'export type App = FastifyInstance;',
        "import cors from '@fastify/cors';",
        '',
        'const app = Fastify();',
        'app.register(cors);',
        'app.listen({ port: 3000 });',
        '',
      ].join('\n'),
    });
    expect(wire(fastifyAdapter as never, cwd).ok).toBe(true);

    const all = lines(cwd, 'src/server.ts');
    expect(guardLine(all)).toBe(0);
    expect(all[1]).toBe("import Fastify from 'fastify';");
    expect(fastifyAdapter.verify(cwd).wired).toBe(true);
  });

  it('TypeScript: first in a NestJS bootstrap, with the app created inside a function', () => {
    const cwd = project({
      'package.json': JSON.stringify({ name: 'fixture', dependencies: { '@nestjs/core': '^10.0.0' } }),
      'src/main.ts': [
        "import 'reflect-metadata';",
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        '',
        'async function bootstrap() {',
        '  const app = await NestFactory.create(AppModule);',
        '  await app.listen(3000);',
        '}',
        'bootstrap();',
        '',
      ].join('\n'),
      'src/app.module.ts': 'export class AppModule {}\n',
    });
    expect(wire(nestjsAdapter as never, cwd).ok).toBe(true);

    const all = lines(cwd, 'src/main.ts');
    expect(guardLine(all)).toBe(0);
    expect(nestjsAdapter.verify(cwd).wired).toBe(true);
  });

  it('keeps a statement that loads the environment above the guard, which reads it as it loads', () => {
    const cwd = project({
      'package.json': EXPRESS_PKG,
      'server.js': [
        "'use strict';",
        "require('dotenv').config();",
        "const express = require('express');",
        '',
        'const app = express();',
        'app.use(express.json());',
        'app.listen(3000);',
        '',
      ].join('\n'),
    });
    expect(wire(expressAdapter, cwd).ok).toBe(true);

    const all = lines(cwd, 'server.js');
    expect(all[1]).toBe("require('dotenv').config();");
    expect(guardLine(all)).toBe(2);
    expect(all[3]).toBe("const express = require('express');");
  });

  it('keeps a bound loader and its call above the guard', () => {
    const cwd = project({
      'package.json': EXPRESS_ESM_PKG,
      'server.js': [
        "import 'dotenv/config';",
        "import express from 'express';",
        '',
        'const app = express();',
        'app.use(express.json());',
        'app.listen(3000);',
        '',
      ].join('\n'),
    });
    expect(wire(expressAdapter, cwd).ok).toBe(true);
    expect(guardLine(lines(cwd, 'server.js'))).toBe(1);

    const cjs = project({
      'package.json': EXPRESS_PKG,
      'server.js': [
        "const dotenv = require('dotenv');",
        'dotenv.config({ path: ".env.local" });',
        "const express = require('express');",
        '',
        'const app = express();',
        'app.use(express.json());',
        'app.listen(3000);',
        '',
      ].join('\n'),
    });
    expect(wire(expressAdapter, cjs).ok).toBe(true);
    expect(guardLine(lines(cjs, 'server.js'))).toBe(2);
  });

  it('keeps the guard above the app\'s imports when the environment is loaded below them', () => {
    // An ES module runs `dotenv.config()` after every import, wherever it is written: below it, the guard
    // would only load after `express`.
    const esm = project({
      'package.json': EXPRESS_ESM_PKG,
      'server.js': [
        "import dotenv from 'dotenv';",
        "import express from 'express';",
        'dotenv.config();',
        '',
        'const app = express();',
        'app.use(express.json());',
        'app.listen(3000);',
        '',
      ].join('\n'),
    });
    expect(wire(expressAdapter, esm).ok).toBe(true);
    const all = lines(esm, 'server.js');
    expect(all[0]).toBe("import dotenv from 'dotenv';");
    expect(guardLine(all)).toBe(1);
    expect(all[2]).toBe("import express from 'express';");

    // The same where the loader is called before the app's imports: nothing but loaders comes first.
    const head = project({
      'package.json': EXPRESS_ESM_PKG,
      'server.js': ["import dotenv from 'dotenv';", 'dotenv.config();', "import express from 'express';", 'const app = express();', 'app.use(express.json());', 'app.listen(3000);', ''].join('\n'),
    });
    expect(wire(expressAdapter, head).ok).toBe(true);
    expect(guardLine(lines(head, 'server.js'))).toBe(2);

    // CommonJS: a loader below an app require does not take the guard below that require.
    const cjs = project({
      'package.json': EXPRESS_PKG,
      'server.js': ["const express = require('express');", "require('dotenv').config();", '', 'const app = express();', 'app.use(express.json());', 'app.listen(3000);', ''].join('\n'),
    });
    expect(wire(expressAdapter, cjs).ok).toBe(true);
    expect(guardLine(lines(cjs, 'server.js'))).toBe(0);
  });

  it('does not keep an ordinary call above the guard because its name sounds like configuration', () => {
    const cwd = project({
      'package.json': EXPRESS_PKG,
      'server.js': [
        "const config = require('./config');",
        'config.load();',
        "const express = require('express');",
        '',
        'const app = express();',
        'app.use(express.json());',
        'app.listen(3000);',
        '',
      ].join('\n'),
      'config.js': 'module.exports = { load() {} };\n',
    });
    expect(wire(expressAdapter, cwd).ok).toBe(true);
    expect(guardLine(lines(cwd, 'server.js'))).toBe(0);
  });
});

describe('an entry wired with the guard below other imports', () => {
  // How `protect` used to wire it: the binding after the last require.
  const OLD_WIRING = [
    "'use strict';",
    "const express = require('express');",
    "const cors = require('cors'); // cross-origin",
    'const { patchstackMiddleware } = require("./patchstack/guard.cjs"); // managed',
    '',
    'const app = express();',
    'app.use(express.json());',
    '// #region patchstack (managed by patchstack-connect protect — do not edit)',
    'app.use(patchstackMiddleware);',
    '// #endregion patchstack',
    'app.use(cors());',
    'app.listen(3000);',
    '',
  ].join('\n');

  const MOVED = [
    "'use strict';",
    'const { patchstackMiddleware } = require("./patchstack/guard.cjs"); // managed',
    "const express = require('express');",
    "const cors = require('cors'); // cross-origin",
    '',
    'const app = express();',
    'app.use(express.json());',
    '// #region patchstack (managed by patchstack-connect protect — do not edit)',
    'app.use(patchstackMiddleware);',
    '// #endregion patchstack',
    'app.use(cors());',
    'app.listen(3000);',
    '',
  ].join('\n');

  function oldInstall(): string {
    const cwd = project({ 'package.json': EXPRESS_PKG, 'server.js': OLD_WIRING.replace(/^.*patchstack\/guard.*\n/m, '').replace(/\/\/ #region[^]*?#endregion patchstack\n/, '') });
    // The guard file the installer writes, so the binding is recognised as the guard's.
    wire(expressAdapter, cwd);
    writeFileSync(join(cwd, 'server.js'), OLD_WIRING);

    return cwd;
  }

  it('moves the binding to the top on a re-run, and changes nothing else', () => {
    const cwd = oldInstall();
    const result = wire(expressAdapter, cwd);

    expect(result.ok).toBe(true);
    expect(result.changed).toContain('server.js');
    expect(readFileSync(join(cwd, 'server.js'), 'utf8')).toBe(MOVED);
    expect(expressAdapter.verify(cwd).wired).toBe(true);
  });

  it('is idempotent: a second run leaves the file as the first left it', () => {
    const cwd = oldInstall();
    wire(expressAdapter, cwd);
    const second = wire(expressAdapter, cwd);

    expect(second.changed).not.toContain('server.js');
    expect(readFileSync(join(cwd, 'server.js'), 'utf8')).toBe(MOVED);
    expect(readFileSync(join(cwd, 'server.js'), 'utf8').match(/patchstack\/guard/g)).toHaveLength(1);
  });

  it('moves an ES module import above the others', () => {
    const cwd = project({
      'package.json': EXPRESS_ESM_PKG,
      'server.js': ["import express from 'express';", 'const app = express();', 'app.use(express.json());', 'app.listen(3000);', ''].join('\n'),
    });
    wire(expressAdapter, cwd);
    const wired = readFileSync(join(cwd, 'server.js'), 'utf8').split('\n');
    const binding = wired.splice(guardLine(wired), 1)[0]!;
    wired.splice(1, 0, binding); // below `import express`
    writeFileSync(join(cwd, 'server.js'), wired.join('\n'));

    wire(expressAdapter, cwd);
    const all = lines(cwd, 'server.js');
    expect(guardLine(all)).toBe(0);
    expect(all[1]).toBe("import express from 'express';");
  });

  it('leaves a binding that shares its line with other code where it is', () => {
    const cwd = oldInstall();
    const shared = OLD_WIRING.replace(
      "const cors = require('cors'); // cross-origin\nconst { patchstackMiddleware }",
      "const cors = require('cors'); const { patchstackMiddleware }",
    );
    writeFileSync(join(cwd, 'server.js'), shared);

    expect(wire(expressAdapter, cwd).ok).toBe(true);
    expect(readFileSync(join(cwd, 'server.js'), 'utf8')).toBe(shared);
    expect(expressAdapter.verify(cwd).wired).toBe(true);
  });
});

describe('settings a .env file sets, wherever the entry loads it', () => {
  // The Express guard builds its protection once the entry's own startup code has run, reading its
  // settings then: a `.env` the entry loads after its imports (`dotenv.config()` in an ES module runs after
  // every import) or below the guard is read all the same. `dotenv` and the protection are stand-ins: the
  // one sets process.env from the file as dotenv does, the other records the options it is built with.
  const TEMPLATES = join(fileURLToPath(new URL('../../', import.meta.url)), 'src', 'protect', 'templates');
  const DOTENV = 'module.exports.config = function config() {\n  for (const line of require("fs").readFileSync(".env", "utf8").split("\\n")) {\n    const at = line.indexOf("=");\n    if (at > 0 && process.env[line.slice(0, at)] === undefined) process.env[line.slice(0, at)] = line.slice(at + 1);\n  }\n};\n';
  const PROTECT = (commonjs: boolean) => [
    'const createProtection = async (options) => { globalThis.__psBuilt = options; return {}; };',
    'const startGuardProbeRules = () => false;',
    'const sentinelAnswer = async () => null;',
    'const VERIFY_HEADER = "x-verify";',
    commonjs ? 'module.exports = { createProtection, startGuardProbeRules, sentinelAnswer, VERIFY_HEADER };' : 'export { createProtection, startGuardProbeRules, sentinelAnswer, VERIFY_HEADER };',
    '',
  ].join('\n');

  function start(template: string, entry: string[]): Record<string, unknown> {
    const commonjs = template.endsWith('.cjs');
    const guard = commonjs ? 'guard.cjs' : 'guard.mjs';
    let source = readFileSync(join(TEMPLATES, template), 'utf8').replace('"@patchstack/connect/protect"', JSON.stringify(commonjs ? './protect.cjs' : './protect.mjs'));
    if (template.endsWith('.ts')) source = transformSync(source.replace(/^import fallbackRules from .*$/m, 'const fallbackRules = {};'), { loader: 'ts', format: 'esm' }).code;
    const cwd = project({
      'package.json': JSON.stringify({ name: 'fixture', type: commonjs ? 'commonjs' : 'module' }),
      '.env': 'PATCHSTACK_MODE=dry-run\nPATCHSTACK_WAF_TOKEN=token-from-env\nPATCHSTACK_ENVIRONMENT=sandbox\n',
      'rules.json': '{}',
      'node_modules/dotenv/package.json': JSON.stringify({ name: 'dotenv', main: 'main.js', exports: { '.': './main.js', './config': './config.js' } }),
      'node_modules/dotenv/main.js': DOTENV,
      'node_modules/dotenv/config.js': 'require("./main.js").config();\n',
      'protect.cjs': PROTECT(true),
      'protect.mjs': PROTECT(false),
      [guard]: source,
      [commonjs ? 'main.cjs' : 'main.mjs']: [...entry, 'setTimeout(() => console.log(JSON.stringify(globalThis.__psBuilt ?? null)), 50);', ''].join('\n'),
    });
    const env: Record<string, string> = {};
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'SYSTEMROOT']) if (process.env[key] !== undefined) env[key] = process.env[key]!;
    const stdout = execFileSync(process.execPath, [commonjs ? 'main.cjs' : 'main.mjs'], { cwd, env, encoding: 'utf8', timeout: 30_000 });
    return JSON.parse(stdout.trim().split('\n').pop()!);
  }
  const FROM_ENV = { mode: 'dry-run', token: 'token-from-env', refreshMs: 15000 };

  it.each(['express-guard.js', 'express-guard.ts'])('%s, ES module: `import dotenv` above the guard, `dotenv.config()` below the imports', (template) => {
    expect(start(template, ["import dotenv from 'dotenv';", "import './guard.mjs';", "import 'node:path';", 'dotenv.config();'])).toMatchObject(FROM_ENV);
  });

  it.each(['express-guard.js', 'express-guard.ts'])('%s, ES module: `import "dotenv/config"` above the guard', (template) => {
    expect(start(template, ["import 'dotenv/config';", "import './guard.mjs';"])).toMatchObject(FROM_ENV);
  });

  it('express-guard.cjs: `require("dotenv").config()` above the guard, and below it', () => {
    expect(start('express-guard.cjs', ["require('dotenv').config();", "require('./guard.cjs');"])).toMatchObject(FROM_ENV);
    expect(start('express-guard.cjs', ["require('./guard.cjs');", "require('dotenv').config();"])).toMatchObject(FROM_ENV);
  });
});

describe('taking the guard out again', () => {
  it('removing the managed import line and region gives back the entry as it was', () => {
    const cwd = project({ 'package.json': EXPRESS_PKG, 'server.js': CJS_ENTRY });
    wire(expressAdapter, cwd);

    const removed = readFileSync(join(cwd, 'server.js'), 'utf8')
      .replace(/^.*patchstack\/guard.*\n/m, '')
      .replace(/\n\/\/ #region patchstack[^]*?\/\/ #endregion patchstack\n/, '');

    expect(removed).toBe(CJS_ENTRY);
  });
});
