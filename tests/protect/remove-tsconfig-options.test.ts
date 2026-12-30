import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProtect } from '../../src/protect/install/index.js';
import { unwireProbes } from '../../src/protect/install/probes.js';
import { removeProtection } from '../../src/protect/install/remove.js';

// `protect` may turn on two tsconfig.json options for a TypeScript guard: resolveJsonModule for its rules,
// and, where Node runs the server's TypeScript itself, the option that lets the entry import guard.ts.
// `protect --remove` takes each back out on its own terms.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const requireHere = createRequire(import.meta.url);
const SERVER = 'import express from "express";\nconst app = express();\napp.use(express.json());\napp.get("/", (_req, res) => { res.send("up"); });\napp.listen(3000);\n';
const NO_EMIT = '{\n  "compilerOptions": {\n    "module": "ESNext",\n    "moduleResolution": "bundler",\n    "noEmit": true\n  }\n}\n';
const JSON_IMPORT = { 'config.ts': 'import data from "./data.json" with { type: "json" };\nexport default data;\n', 'data.json': '{}' };

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(start: string, tsconfig: string, extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-rm-tsconfig-'));
  dirs.push(dir);
  writePackage(dir, start);
  writeFileSync(path.join(dir, 'tsconfig.json'), tsconfig);
  writeFileSync(path.join(dir, 'server.ts'), SERVER);
  for (const [file, text] of Object.entries(extra)) writeFileSync(path.join(dir, file), text);
  mkdirSync(path.join(dir, 'node_modules', '@patchstack'), { recursive: true });
  symlinkSync(root, path.join(dir, 'node_modules', '@patchstack', 'connect'), 'dir');
  for (const name of ['express', 'typescript']) symlinkSync(path.dirname(requireHere.resolve(`${name}/package.json`)), path.join(dir, 'node_modules', name), 'dir');
  return dir;
}
const writePackage = (dir: string, start: string) =>
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', type: 'module', scripts: { start }, dependencies: { express: '4' } }, null, 2));
const tsconfigOf = (dir: string) => readFileSync(path.join(dir, 'tsconfig.json'), 'utf8');
const quiet = () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
};
const remove = (dir: string) => {
  unwireProbes(dir);
  return removeProtection(dir);
};

describe('protect --remove and the tsconfig.json options protect turned on', () => {
  it('takes out the guard.ts option where the app set resolveJsonModule itself and imports JSON', () => {
    quiet();
    const tsconfig = '{\n  "compilerOptions": {\n    "module": "ESNext",\n    "moduleResolution": "bundler",\n    "resolveJsonModule": true,\n    "noEmit": true\n  }\n}\n';
    const dir = project('node server.ts', tsconfig, JSON_IMPORT);
    runProtect(dir);
    expect(tsconfigOf(dir)).toContain('"allowImportingTsExtensions"');
    const result = remove(dir);
    expect(tsconfigOf(dir)).toBe(tsconfig);
    expect(result.manual.join('\n')).not.toContain('resolveJsonModule');
  });

  it('takes out the guard.ts option and leaves resolveJsonModule on where the app now imports JSON', () => {
    quiet();
    const dir = project('node server.ts', NO_EMIT, JSON_IMPORT);
    runProtect(dir);
    const result = remove(dir);
    expect(tsconfigOf(dir)).not.toContain('"allowImportingTsExtensions"');
    expect(tsconfigOf(dir)).toContain('"resolveJsonModule"');
    expect(result.manual.join('\n')).toContain('"resolveJsonModule"');
  });

  it('takes out both options after protect ran again once Node ran the TypeScript itself', () => {
    quiet();
    const dir = project('tsx server.ts', NO_EMIT);
    runProtect(dir);
    writePackage(dir, 'node server.ts');
    runProtect(dir);
    expect(tsconfigOf(dir)).toContain('"allowImportingTsExtensions"');
    remove(dir);
    expect(tsconfigOf(dir)).toBe(NO_EMIT);
  });

  it('gives tsconfig.json back as it was where protect turned both on', () => {
    quiet();
    for (const tsconfig of [NO_EMIT, '{\n  "compilerOptions": {\n    "module": "NodeNext",\n    "outDir": "dist",\n    "strict": true\n  }\n}\n']) {
      const dir = project('node server.ts', tsconfig);
      runProtect(dir);
      remove(dir);
      expect(tsconfigOf(dir)).toBe(tsconfig);
    }
  });
});
