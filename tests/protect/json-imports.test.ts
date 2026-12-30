import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { allowJsonImports } from '../../src/protect/install/json-imports.js';
import { scaffoldGeneric } from '../../src/protect/install/generic.js';
import { runProtect } from '../../src/protect/install/index.js';
import { matchesGuardTemplate } from '../../src/protect/install/template-match.js';
import { templatesDir } from '../../src/protect/install/util.js';

// The TypeScript guard imports `./rules.json`. Under ts-node or `tsc` without `resolveJsonModule` that is
// error TS2732 and the app does not start, so `protect` turns the option on where the project leaves it off.

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const typescriptDir = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));

function project(files: Record<string, string>, withTypescript = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-json-imports-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { express: '4' } }));
  if (withTypescript) {
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(typescriptDir, join(dir, 'node_modules', 'typescript'), 'dir');
  }
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const tsconfig = (dir: string) => readFileSync(join(dir, 'tsconfig.json'), 'utf8');

/** What the project's compiler says of a guard-shaped file that imports the rules. */
function compiles(dir: string): string[] {
  writeFileSync(join(dir, 'rules.json'), '{"firewall":[]}');
  writeFileSync(join(dir, 'guard.ts'), 'import rules from "./rules.json";\nexport const count: number = rules.firewall.length;\n');
  const config = ts.readConfigFile(join(dir, 'tsconfig.json'), ts.sys.readFile);
  const options = { ...ts.parseJsonConfigFileContent(config.config, ts.sys, dir).options, noEmit: true, types: [] };
  const program = ts.createProgram([join(dir, 'guard.ts')], options);
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

describe('allowJsonImports', () => {
  it('turns resolveJsonModule on where it is off, keeping the layout and comments, once', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const text = '{\n  // the app\'s settings\n  "compilerOptions": {\n    "module": "commonjs",\n    "esModuleInterop": true\n  }\n}\n';
    const dir = project({ 'tsconfig.json': text });
    expect(compiles(dir).join('\n')).toMatch(/resolveJsonModule/);
    expect(allowJsonImports(dir)).toEqual(['tsconfig.json']);
    expect(tsconfig(dir)).toBe('{\n  // the app\'s settings\n  "compilerOptions": {\n    "resolveJsonModule": true,\n    "module": "commonjs",\n    "esModuleInterop": true\n  }\n}\n');
    expect(compiles(dir)).toEqual([]);
    expect(allowJsonImports(dir)).toEqual([]);
  });

  it('writes the comments above the first option once, as `tsc --init` lays them out', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const head = '{\n  // Visit https://aka.ms/tsconfig to read more about this file\n  "compilerOptions": {\n    // File Layout\n    // "rootDir": "./src",\n    // "outDir": "./dist",\n\n    // Environment Settings\n';
    const rest = '    "module": "nodenext",\n    "target": "esnext",\n    "types": [],\n  }\n}\n';
    const dir = project({ 'tsconfig.json': head + rest });
    expect(allowJsonImports(dir)).toEqual(['tsconfig.json']);
    expect(tsconfig(dir)).toBe(head + '    "resolveJsonModule": true,\n' + rest);
    // An option on the line of the brace gets a space.
    const inline = project({ 'tsconfig.json': '{ "compilerOptions": { "module": "commonjs" } }\n' });
    allowJsonImports(inline);
    expect(tsconfig(inline)).toBe('{ "compilerOptions": { "resolveJsonModule": true, "module": "commonjs" } }\n');
  });

  it('adds compilerOptions where there are none, or the option to an empty one', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const none = project({ 'tsconfig.json': '{ "include": ["src"] }' });
    expect(allowJsonImports(none)).toEqual(['tsconfig.json']);
    expect(JSON.parse(tsconfig(none))).toEqual({ compilerOptions: { resolveJsonModule: true }, include: ['src'] });
    const empty = project({ 'tsconfig.json': '{"compilerOptions":{}}' });
    expect(allowJsonImports(empty)).toEqual(['tsconfig.json']);
    expect(JSON.parse(tsconfig(empty))).toEqual({ compilerOptions: { resolveJsonModule: true } });
  });

  it('leaves the project\'s own choice, a config it extends, classic resolution, and a project with no compiler', () => {
    const off = '{"compilerOptions":{"module":"commonjs","resolveJsonModule":false}}';
    expect(allowJsonImports(project({ 'tsconfig.json': off }))).toEqual([]);
    const extended = project({ 'base.json': '{"compilerOptions":{"resolveJsonModule":true}}', 'tsconfig.json': '{"extends":"./base.json","compilerOptions":{"module":"commonjs"}}' });
    expect(allowJsonImports(extended)).toEqual([]);
    // TypeScript 5 resolves an ES module target the classic way unless told otherwise, and refuses the option there.
    expect(allowJsonImports(project({ 'tsconfig.json': '{"compilerOptions":{"module":"es2015"}}' }))).toEqual([]);
    expect(allowJsonImports(project({ 'tsconfig.json': '{"compilerOptions":{"module":"commonjs"}}' }, false))).toEqual([]);
    expect(allowJsonImports(project({}))).toEqual([]);
  });

  it('is done where the TypeScript guard is scaffolded, not for a JavaScript one', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = project({ 'tsconfig.json': '{"compilerOptions":{"module":"commonjs"}}', 'src/server.ts': '' });
    expect(scaffoldGeneric(dir, {}, 'generic-guard.ts', 'guard.ts').changed).toContain('tsconfig.json');
    const js = project({ 'tsconfig.json': '{"compilerOptions":{"module":"commonjs"}}', 'server.js': '' });
    expect(scaffoldGeneric(js, {}, 'generic-guard.cjs', 'guard.cjs').changed).not.toContain('tsconfig.json');
    expect(tsconfig(js)).toBe('{"compilerOptions":{"module":"commonjs"}}');
  });

  it.each([
    ['nodenext', 'import fallbackRules from "./rules.json" with { type: "json" };'],
    ['node18', 'import fallbackRules from "./rules.json" with { type: "json" };'],
    ['node16', 'import fallbackRules = require("./rules.json");'],
  ])('wires a %s ES module server that type-checks, builds with rules.json beside the guard, and loads', (mode, load) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = project({
      'tsconfig.json': `{ "compilerOptions": { "module": "${mode}", "strict": true, "skipLibCheck": true, "rootDir": "src", "outDir": "dist" } }\n`,
      'src/server.ts': 'import express from "express";\n\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n',
      // A stand-in for Connect's runtime, so the built guard can be loaded.
      'node_modules/@patchstack/connect/package.json': JSON.stringify({ name: '@patchstack/connect', type: 'module', exports: { './protect': './protect.js' } }),
      'node_modules/@patchstack/connect/protect.js':
        'export const createProtection = async () => ({});\nexport const sentinelAnswer = async () => false;\nexport const startGuardProbeRules = () => {};\nexport const VERIFY_HEADER = "x";\n',
    });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', type: 'module', main: 'src/server.ts', dependencies: { express: '4' } }));
    runProtect(dir, { probes: false });
    const server = readFileSync(join(dir, 'src/server.ts'), 'utf8');
    expect(server).toMatch(/from "\.\/patchstack\/guard\.js";/);
    const guard = readFileSync(join(dir, 'src/patchstack/guard.ts'), 'utf8');
    expect(guard).toContain(load);
    // What the project's compiler says, packages it cannot find aside (express is not installed here).
    const config = ts.readConfigFile(join(dir, 'tsconfig.json'), ts.sys.readFile);
    const options = { ...ts.parseJsonConfigFileContent(config.config, ts.sys, dir).options, types: ['node'], typeRoots: [join(typescriptDir, '..', '@types')] };
    const program = ts.createProgram([join(dir, 'src/server.ts')], options);
    const problems = ts.getPreEmitDiagnostics(program)
      .filter((d) => !(d.code === 2307 && /'express'/.test(ts.flattenDiagnosticMessageText(d.messageText, '\n'))))
      .filter((d) => d.code !== 7016)
      .map((d) => `${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
    expect(problems.filter((p) => /^(?:2307|2835|1543|2732|2823)\b/.test(p))).toEqual([]);
    // Built: the rules beside the guard, and Node loads the guard.
    expect(program.emit().emitSkipped).toBe(false);
    expect(existsSync(join(dir, 'dist/patchstack/guard.js'))).toBe(true);
    expect(existsSync(join(dir, 'dist/patchstack/rules.json'))).toBe(true);
    const loaded = execFileSync(process.execPath, ['--input-type=module', '-e',
      'const m = await import("./dist/patchstack/guard.js"); console.log(typeof m.patchstackMiddleware); process.exit(0);'], { cwd: dir, encoding: 'utf8' });
    expect(loaded.trim()).toBe('function');
    // Running it again changes nothing.
    expect(runProtect(dir, { probes: false }).changed ?? []).not.toContain('src/patchstack/guard.ts');
  });

  it('take a guard reformatted with single quotes and no semicolons as the one it wrote, however it loads its rules', () => {
    const template = readFileSync(join(templatesDir(), 'express-guard.ts'), 'utf8');
    const reformat = (source: string) => source.replace(/"([^"\\]*)"/g, "'$1'").replace(/;(\s*\/\/.*)?$/gm, '$1').replace(/^\(/gm, ';(');
    // As Prettier writes it: a line that starts with `(` is guarded by a leading semicolon.
    const loads = [
      "import fallbackRules from './rules.json' with { type: 'json' }",
      "import fallbackRules = require('./rules.json')",
    ];
    for (const load of loads) {
      const dir = project({});
      mkdirSync(join(dir, 'patchstack'));
      writeFileSync(join(dir, 'patchstack/guard.ts'), reformat(template).replace("import fallbackRules from './rules.json'", load));
      expect(readFileSync(join(dir, 'patchstack/guard.ts'), 'utf8')).toContain(load);
      expect(matchesGuardTemplate(dir, 'patchstack/guard.ts', 'express-guard.ts')).toBe(true);
    }
  });
});

// TypeScript 7's package exports only its version: the compiler is a native binary with no API to read
// tsconfig.json with. Its `tsc` still refuses the JSON import without the option (TS2732).
describe('allowJsonImports with TypeScript 7', () => {
  function ts7(files: Record<string, string>): string {
    const dir = project(files, false);
    const pkg = join(dir, 'node_modules', 'typescript');
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'typescript', version: '7.1.2', type: 'module', exports: { './package.json': './package.json', '.': './lib/version.cjs' } }));
    writeFileSync(join(pkg, 'lib', 'version.cjs'), "module.exports = { version: '7.1.2' };\n");
    return dir;
  }

  it('turns resolveJsonModule on in the same places, as text', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const text = '{\n  // the app\'s settings\n  "compilerOptions": {\n    /* layout */\n    "module": "node16",\n    "rootDir": "src"\n  },\n  "include": ["src"]\n}\n';
    const dir = ts7({ 'tsconfig.json': text });
    expect(allowJsonImports(dir)).toEqual(['tsconfig.json']);
    expect(tsconfig(dir)).toBe('{\n  // the app\'s settings\n  "compilerOptions": {\n    /* layout */\n    "resolveJsonModule": true,\n    "module": "node16",\n    "rootDir": "src"\n  },\n  "include": ["src"]\n}\n');
    expect(allowJsonImports(dir)).toEqual([]);
    const inline = ts7({ 'tsconfig.json': '{ "extends": "@tsconfig/node20", "compilerOptions": { "module": "commonjs" } }' });
    allowJsonImports(inline);
    expect(tsconfig(inline)).toBe('{ "extends": "@tsconfig/node20", "compilerOptions": { "resolveJsonModule": true, "module": "commonjs" } }');
    const none = ts7({ 'tsconfig.json': '{ "include": ["src"] }' });
    allowJsonImports(none);
    expect(JSON.parse(tsconfig(none))).toEqual({ compilerOptions: { resolveJsonModule: true }, include: ['src'] });
    const empty = ts7({ 'tsconfig.json': '{"compilerOptions":{}}' });
    allowJsonImports(empty);
    expect(JSON.parse(tsconfig(empty))).toEqual({ compilerOptions: { resolveJsonModule: true } });
  });

  it("leaves the project's own choice and a config it extends", () => {
    expect(allowJsonImports(ts7({ 'tsconfig.json': '{"compilerOptions":{"module":"node16","resolveJsonModule":false}}' }))).toEqual([]);
    expect(allowJsonImports(ts7({ 'base.json': '{"compilerOptions":{"resolveJsonModule":true}}', 'tsconfig.json': '{"extends":"./base","compilerOptions":{"module":"node16"}}' }))).toEqual([]);
  });

  it('is undone by protect --remove', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const text = '{\n  "compilerOptions": {\n    "module": "node16"\n  }\n}\n';
    const dir = ts7({ 'tsconfig.json': text, 'src/server.ts': '' });
    scaffoldGeneric(dir, {}, 'generic-guard.ts', 'guard.ts');
    expect(tsconfig(dir)).toContain('"resolveJsonModule": true');
    const { removeProtection } = await import('../../src/protect/install/remove.js');
    removeProtection(dir);
    expect(tsconfig(dir)).toBe(text);
  });
});
