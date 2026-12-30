import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { nodeRunsTypeScript } from '../../src/protect/install/node-typescript.js';
import { runProtect, runVerify } from '../../src/protect/install/index.js';

// An app whose script runs `node server.ts` is run by Node itself, which strips the types and loads each
// import as written: the guard has to be imported as `guard.ts`, and its rules with `with { type: "json" }`.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const built = existsSync(path.join(root, 'dist', 'protect.js'));
const requireHere = createRequire(import.meta.url);

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SERVER = [
  'import express from "express";',
  'const app = express();',
  'app.use(express.json());',
  'app.get("/", (_req, res) => { res.send("up"); });',
  'const server = app.listen(0, "127.0.0.1", () => { console.log("STARTED"); server.close(); });',
  '',
].join('\n');

function project(scripts: Record<string, string>, tsconfig: object): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-node-ts-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', type: 'module', scripts, dependencies: { express: '4' } }));
  writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(tsconfig));
  writeFileSync(path.join(dir, 'server.ts'), SERVER);
  mkdirSync(path.join(dir, 'node_modules', '@patchstack'), { recursive: true });
  symlinkSync(root, path.join(dir, 'node_modules', '@patchstack', 'connect'), 'dir');
  for (const name of ['express', 'typescript']) {
    symlinkSync(path.dirname(requireHere.resolve(`${name}/package.json`)), path.join(dir, 'node_modules', name), 'dir');
  }
  return dir;
}

const setScripts = (dir: string, scripts: Record<string, string>) => {
  const file = path.join(dir, 'package.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), scripts }));
};

/** `node server.ts`, as the start script runs it. Node before 23 needs the flag to strip types. */
function start(dir: string): string {
  const flags = Number(process.versions.node.split('.')[0]) < 23 ? ['--experimental-strip-types', '--no-warnings'] : [];
  const run = spawnSync(process.execPath, [...flags, 'server.ts'], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  return `${run.stdout}${run.stderr}`;
}

// What a compiler says of how a module is named or loaded: an import ending in `.ts` (5097), an import
// attribute (2823), a JSON import (2732), a module it cannot find (2307, 2834, 2835). The fixtures have no
// type packages for Node or Express, so what those would declare is not asked.
const LOADING = new Set([5097, 2823, 2732, 2307, 2834, 2835]);

/** What the project's own compiler options say of how the entry and the guard it imports are loaded. */
function typeErrors(dir: string): string[] {
  const config = ts.readConfigFile(path.join(dir, 'tsconfig.json'), ts.sys.readFile);
  const options = { ...ts.parseJsonConfigFileContent(config.config, ts.sys, dir).options, types: [], skipLibCheck: true };
  const program = ts.createProgram([path.join(dir, 'server.ts')], options);
  return ts.getPreEmitDiagnostics(program)
    .filter((d) => LOADING.has(d.code))
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

const BUNDLER = { compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', target: 'ES2022', noEmit: true, esModuleInterop: true, strict: true } };

describe('nodeRunsTypeScript', () => {
  const runs = (start: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ps-node-ts-scripts-'));
    dirs.push(dir);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { start } }));
    return nodeRunsTypeScript(dir);
  };

  it('sees Node run a TypeScript file, with or without options and settings in front', () => {
    for (const script of [
      'node server.ts',
      'node --watch src/main.ts',
      'node --env-file=.env server.ts',
      'node --env-file .env server.ts',
      'node --experimental-strip-types server.mts',
      'NODE_ENV=production node server.ts',
      'cross-env PORT=3000 node server.ts',
      'npm run build && node server.ts',
    ]) expect(runs(script), script).toBe(true);
  });

  it('counts another script only where it runs the entry being wired', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ps-node-ts-scripts-'));
    dirs.push(dir);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      scripts: { build: 'tsc', start: 'node dist/server.js', seed: 'node scripts/seed.ts', worker: 'node ./src/worker.ts' },
    }));
    expect(nodeRunsTypeScript(dir)).toBe(false);
    expect(nodeRunsTypeScript(dir, 'src/server.ts')).toBe(false);
    expect(nodeRunsTypeScript(dir, 'scripts/seed.ts')).toBe(true);
    expect(nodeRunsTypeScript(dir, 'src/worker.ts')).toBe(true);
  });

  it('leaves a loader, a compiled file and another runner to the compiler', () => {
    for (const script of [
      'tsx server.ts',
      'ts-node server.ts',
      'node --import tsx server.ts',
      'node --loader ts-node/esm server.ts',
      'node -r ts-node/register server.ts',
      'node dist/server.js',
      'vite build',
    ]) expect(runs(script), script).toBe(false);
  });
});

describe.runIf(built)('an app Node runs as TypeScript', () => {
  it('starts after protect, type-checks, and passes the check', { timeout: 60_000 }, () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = project({ dev: 'tsx server.ts', start: 'node server.ts' }, BUNDLER);
    expect(start(dir)).toContain('STARTED');

    runProtect(dir);
    const entry = readFileSync(path.join(dir, 'server.ts'), 'utf8');
    expect(entry).toContain('from "./patchstack/guard.ts"');
    expect(readFileSync(path.join(dir, 'patchstack', 'guard.ts'), 'utf8')).toContain('from "./rules.json" with { type: "json" }');
    expect(start(dir)).toContain('STARTED');
    expect(typeErrors(dir).join("\n")).toBe("");
    expect(runVerify(dir).wired).toBe(true);
  });

  it('repairs an app wired for a compiler once Node runs it, and the check fails until then', { timeout: 60_000 }, () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = project({ dev: 'tsx server.ts' }, { compilerOptions: { ...BUNDLER.compilerOptions, allowImportingTsExtensions: true } });
    runProtect(dir);
    // Run by tsx alone, as before: `.js` names the `.ts` guard and the rules import is plain.
    expect(readFileSync(path.join(dir, 'server.ts'), 'utf8')).toContain('from "./patchstack/guard.js"');
    expect(readFileSync(path.join(dir, 'patchstack', 'guard.ts'), 'utf8')).toContain('import fallbackRules from "./rules.json";');
    expect(runVerify(dir).wired).toBe(true);

    setScripts(dir, { dev: 'tsx server.ts', start: 'node server.ts' });
    expect(start(dir)).toMatch(/ERR_MODULE_NOT_FOUND/);
    expect(runVerify(dir).wired).toBe(false);

    runProtect(dir);
    expect(readFileSync(path.join(dir, 'server.ts'), 'utf8')).toContain('from "./patchstack/guard.ts"');
    expect(start(dir)).toContain('STARTED');
    expect(typeErrors(dir).join("\n")).toBe("");
    expect(runVerify(dir).wired).toBe(true);
  });

  it('fails the check where the guard still loads its rules without the attribute', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = project({ start: 'node server.ts' }, BUNDLER);
    runProtect(dir);
    const guard = path.join(dir, 'patchstack', 'guard.ts');
    writeFileSync(guard, readFileSync(guard, 'utf8').replace(' with { type: "json" }', ''));
    expect(start(dir)).toMatch(/ERR_IMPORT_ATTRIBUTE_MISSING/);
    const report = runVerify(dir);
    expect(report.wired).toBe(false);
  });
});

describe('a compiled server with a TypeScript script run by Node beside it', () => {
  const COMPILED = { build: 'tsc', start: 'node dist/server.js', seed: 'node scripts/seed.ts' };
  for (const [label, type, compilerOptions, specifier, rulesImport] of [
    ['commonjs', undefined, { module: 'commonjs', outDir: 'dist', esModuleInterop: true }, '"./patchstack/guard"', 'import fallbackRules from "./rules.json";'],
    ['node16', 'module', { module: 'node16', outDir: 'dist', esModuleInterop: true }, '"./patchstack/guard.js"', 'import fallbackRules = require("./rules.json");'],
  ] as const) {
    it(`wires it as before for the compiler (${label})`, () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const dir = project(COMPILED, { compilerOptions });
      if (type === undefined) {
        const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
        delete pkg.type;
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
      }
      runProtect(dir);
      expect(readFileSync(path.join(dir, 'server.ts'), 'utf8')).toContain(`import { patchstackMiddleware } from ${specifier};`);
      expect(readFileSync(path.join(dir, 'patchstack', 'guard.ts'), 'utf8')).toContain(rulesImport);
      expect(JSON.parse(readFileSync(path.join(dir, 'tsconfig.json'), 'utf8')).compilerOptions).not.toHaveProperty('allowImportingTsExtensions');
      expect(JSON.parse(readFileSync(path.join(dir, 'tsconfig.json'), 'utf8')).compilerOptions).not.toHaveProperty('rewriteRelativeImportExtensions');
      expect(typeErrors(dir).join('\n')).toBe('');
      expect(runVerify(dir).wired).toBe(true);
    });
  }
});

describe('a Fastify app Node runs as TypeScript, in a subfolder', () => {
  it('imports the plugin as guard.ts and loads its rules with the attribute', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = mkdtempSync(path.join(tmpdir(), 'ps-node-ts-fastify-'));
    dirs.push(dir);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'app', type: 'module', scripts: { start: 'node --env-file=.env src/server.ts' }, dependencies: { fastify: '5' },
    }));
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src', 'server.ts'), 'import Fastify from "fastify";\nconst app = Fastify();\napp.get("/", async () => "up");\nawait app.listen({ port: 3000 });\n');
    runProtect(dir);
    expect(readFileSync(path.join(dir, 'src', 'server.ts'), 'utf8')).toContain('from "./patchstack/guard.ts"');
    expect(readFileSync(path.join(dir, 'src', 'patchstack', 'guard.ts'), 'utf8')).toContain('from "./rules.json" with { type: "json" }');
  });
});
