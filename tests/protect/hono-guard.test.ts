import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { runProtect, runVerify } from '../../src/protect/install/index.js';
import { installTemplate } from '../../src/protect/install/template-upgrade.js';

// A Hono app on Node, an ES module compiled by `tsc` under NodeNext: the generic guard `protect` scaffolds
// compiles there (its JSON import carries the attribute NodeNext requires, with or without a TypeScript of
// the project's own for `protect` to ask), takes `app.fetch.bind(app)` as the documented wiring writes it,
// starts under node, and `--check` counts it as the guard it wrote.

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const typescriptDir = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));

const TSCONFIG = `{
  // As a Hono starter writes it.
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "rootDir": "src",
  },
  "include": ["src"]
}
`;

// Hono's `fetch` signature, declared here: the package itself is not installed in the fixture.
const ENTRY = [
  'import { protectFetch } from "./patchstack/guard.js";',
  '',
  'interface ExecutionContext { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void }',
  'class Hono<E extends { Bindings?: object } = { Bindings: { TOKEN?: string } }> {',
  '  fetch = (request: Request, Env?: E["Bindings"] | {}, executionCtx?: ExecutionContext): Response | Promise<Response> =>',
  '    new Response("ok " + new URL(request.url).pathname);',
  '}',
  'type Serve = (options: { fetch: (request: Request, ...rest: never[]) => Response | Promise<Response>; port?: number }) => void;',
  '',
  'const app = new Hono();',
  'export const options: Parameters<Serve>[0] = { fetch: protectFetch(app.fetch.bind(app)), port: 3000 };',
  'export default { fetch: protectFetch(app.fetch.bind(app)) };',
  '',
].join('\n');

function project(withTypescript: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-hono-guard-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'links', type: 'module', main: 'src/index.ts',
    scripts: { build: 'tsc', start: 'node dist/index.js' }, dependencies: { hono: '4', '@hono/node-server': '1' },
  }));
  writeFileSync(join(dir, 'tsconfig.json'), TSCONFIG);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/index.ts'), 'export {};\n');
  const connect = join(dir, 'node_modules/@patchstack/connect');
  mkdirSync(connect, { recursive: true });
  // A stand-in for Connect's runtime, so the built guard can be loaded.
  writeFileSync(join(connect, 'package.json'), JSON.stringify({ name: '@patchstack/connect', type: 'module', exports: { './protect': { types: './protect.d.ts', default: './protect.js' } } }));
  writeFileSync(join(connect, 'protect.d.ts'), 'export declare function createProtection(options: unknown): Promise<any>;\nexport declare function sentinelAnswer(header: unknown): Promise<string | null>;\nexport declare function startGuardProbeRules(...args: unknown[]): void;\nexport declare const VERIFY_HEADER: string;\n');
  writeFileSync(join(connect, 'protect.js'), 'export const createProtection = async () => ({});\nexport const sentinelAnswer = async () => false;\nexport const startGuardProbeRules = () => {};\nexport const VERIFY_HEADER = "x";\n');
  if (withTypescript) symlinkSync(typescriptDir, join(dir, 'node_modules', 'typescript'), 'dir');
  return dir;
}

describe('the generic guard on a Hono NodeNext server', () => {
  it.each([
    ['with the project\'s own TypeScript', true],
    ['with no TypeScript installed when protect runs', false],
  ])('%s: compiles, starts, and --check passes', (_label, withTypescript) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = project(withTypescript);
    runProtect(dir, { probes: false });
    expect(readFileSync(join(dir, 'src/patchstack/guard.ts'), 'utf8')).toContain('import fallbackRules from "./rules.json" with { type: "json" };');
    writeFileSync(join(dir, 'src/index.ts'), ENTRY);

    const config = ts.readConfigFile(join(dir, 'tsconfig.json'), ts.sys.readFile);
    const options = { ...ts.parseJsonConfigFileContent(config.config, ts.sys, dir).options, types: ['node'], typeRoots: [join(typescriptDir, '..', '@types')] };
    const program = ts.createProgram([join(dir, 'src/index.ts')], options);
    const problems = ts.getPreEmitDiagnostics(program)
      .map((d) => `${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
    expect(problems).toEqual([]);
    expect(program.emit().emitSkipped).toBe(false);
    expect(existsSync(join(dir, 'dist/patchstack/rules.json'))).toBe(true);
    const started = execFileSync(process.execPath, ['--input-type=module', '-e',
      'const m = await import("./dist/index.js"); console.log(typeof m.default.fetch, typeof m.options.fetch); process.exit(0);'], { cwd: dir, encoding: 'utf8' });
    expect(started.trim()).toBe('function function');

    const verified = runVerify(dir);
    expect(verified.checks.find((check) => check.label === 'guard helper implementation verified')?.ok).toBe(true);
    expect(verified.wired).toBe(true);
  });

  it.each([false, true])('replaces a generic guard a previous release wrote unchanged, keeping its site identity (an older one: %s)', (older) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const current = readFileSync(new URL('../../src/protect/templates/generic-guard.ts', import.meta.url), 'utf8');
    // As 0.6.5 wrote it: `patchstackKoa` passed the request on as it was, and a missing body stayed undefined.
    const last = current
      .replace('fetchGuard()(request, ...rest)', 'fetchGuard()(request)')
      .replace('  req: { method?: string; url?: string };\n  res: object;\n', '  req: unknown;\n')
      .replace(/ {2}\/\/ The rest of the request runs as a probe request:[^\n]*\n[^\n]*ctx\.res\);\n/, '  return next();\n')
      .replace('string>, body: body ?? null }', 'string>, body }');
    const previous = !older ? last : last
      .replace(/^\/\/ `any` for the arguments after the request:[^\n]*\n\/\/[^\n]*\n/m, '')
      .replace('(request: Request, ...rest: any[]) => unknown>(handler: H): H {', '(request: Request, ...rest: unknown[]) => unknown>(handler: H): H {')
      // That release also read the environment by property access.
      .replace(/process\.env\["(\w+)"\]/g, 'process.env.$1');
    expect(previous).not.toBe(current);
    const dir = mkdtempSync(join(tmpdir(), 'ps-hono-upgrade-'));
    dirs.push(dir);
    const site = '0b0f0c4e-1d2a-4c3b-9a8e-7f6d5c4b3a21';
    writeFileSync(join(dir, 'guard.ts'), previous.replace('__PATCHSTACK_SITE_UUID__', site));
    expect(installTemplate(dir, 'guard.ts', 'generic-guard.ts')).toBe(true);
    expect(readFileSync(join(dir, 'guard.ts'), 'utf8')).toBe(current.replace('__PATCHSTACK_SITE_UUID__', site));
  });
});
