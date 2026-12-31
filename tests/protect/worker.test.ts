import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { checksGuard } from '../../src/build-hook.js';
import { runProtect, runVerify } from '../../src/protect/install/index.js';
import { probeChecks } from '../../src/protect/install/probes.js';
import { removeProtection } from '../../src/protect/install/remove.js';
import { repairGuard } from '../../src/protect/install/repair.js';

// A Cloudflare Worker without a framework: the default export of wrangler's `main` goes through the guard.

// Setting up an app parses its sources and loads the compiler: over 5 seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const cli = path.resolve(import.meta.dirname, '../../dist/cli.js');
const dirs: string[] = [];
afterEach(() => {
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  vi.restoreAllMocks();
});
const quiet = () => {
  for (const name of ['log', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation(() => {});
};
const put = (dir: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};
const read = (dir: string, file: string) => readFileSync(path.join(dir, file), 'utf8');
const JSONC = '{\n  // the entry\n  "main": "./src/index.ts",\n  "compatibility_date": "2026-01-01",\n  "compatibility_flags": ["nodejs_compat"],\n}\n';

function project(files: Record<string, string>, dependencies: Record<string, string> = { hono: '^4.0.0' }): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-worker-'));
  dirs.push(dir);
  const all = { 'package.json': JSON.stringify({ name: 'w', type: 'module', dependencies }), 'wrangler.jsonc': JSONC, ...files };
  for (const [file, text] of Object.entries(all)) if (text !== '') put(dir, file, text);
  return dir;
}

const HONO = "import { Hono } from 'hono';\nconst app = new Hono();\napp.get('/', (c) => c.text('ok'));\nexport default app;\n";
const wired = { status: 'wired', adapter: 'cloudflare-worker' };

const FORMS: Record<string, Record<string, string>> = {
  'an object literal': { 'src/index.ts': 'export default {\n  async fetch(request: Request) {\n    return new Response(request.url);\n  },\n};\n' },
  'an object typed with satisfies': { 'src/index.ts': '/** The worker. */\nimport x from "./x";\n\nexport default {\n\tfetch: () => x,\n\tasync scheduled() {},\n} satisfies ExportedHandler<Env>;\n' },
  'an object under a name': { 'src/index.ts': 'const worker: ExportedHandler<Env> = { fetch() { return new Response(); } };\nexport class Counter {}\nexport default worker;\n' },
  'an app instance': { 'src/index.ts': HONO },
  'a chain on a new app': { 'src/index.ts': "import { Hono } from 'hono';\nexport default new Hono().get('/', (c) => c.text('ok'));\n" },
  "a router's factory": { 'src/index.ts': "import { AutoRouter } from 'itty-router';\nconst router = AutoRouter();\nexport default router;\n" },
  'an instance of a class of its own': { 'src/index.ts': 'class Server { fetch() { return new Response(); } }\nexport default new Server();\n' },
  'an app from another file': { 'src/index.ts': "import { app } from './app.js'; export default app;\n", 'src/app.ts': "import { Hono } from 'hono';\nconst app = new Hono();\nexport { app };\n" },
  'a wrapper around a handler': { 'src/index.ts': "import * as Sentry from '@sentry/cloudflare';\nimport { withSentry } from '@sentry/cloudflare';\nexport default withSentry(() => ({}), { fetch: () => new Response() });\n" },
  'CRLF line endings': { 'src/index.ts': HONO.replaceAll('\n', '\r\n') },
  'JavaScript and wrangler.toml': { 'index.js': 'export default { fetch: () => new Response("ok") }', 'wrangler.jsonc': '', 'wrangler.toml': "main = 'index.js'\n\n[env.staging]\nname = \"s\"\n" },
};

describe('protect on a Cloudflare Worker', () => {
  it.each(Object.entries(FORMS))('wires %s, checks it, and gives the file back', (_name, files) => {
    quiet();
    const dir = project(files);
    const file = Object.keys(files)[0]!;
    expect(runProtect(dir)).toMatchObject(wired);
    const after = read(dir, file);
    expect(after).toContain('export default patchstackWorker(');
    // The guard's import is the first statement.
    const tree = ts.createSourceFile(file, after, ts.ScriptTarget.Latest, true);
    expect(tree.statements[0]!.getText()).toMatch(/^import \{ protectFetch \} from "\.\/patchstack\/guard";$/);
    expect(runVerify(dir)).toMatchObject({ wired: true, stack: 'Cloudflare Worker' });
    runProtect(dir);
    expect(read(dir, file)).toBe(after);
    expect(removeProtection(dir).manual).toEqual([]);
    expect(read(dir, file)).toBe(files[file]);
    expect(existsSync(path.join(dir, path.dirname(file), 'patchstack'))).toBe(false);
  });

  it('keeps the guard out of a front end\'s src/', () => {
    quiet();
    const dir = project({ 'wrangler.jsonc': JSONC.replace('src/index', 'worker/index'), 'worker/index.ts': HONO, 'src/main.ts': 'document.title = "x";\n' });
    expect(runProtect(dir)).toMatchObject(wired);
    expect(read(dir, 'worker/index.ts')).toContain('from "../patchstack/guard"');
  });

  it('takes a file a formatter went over as it is', () => {
    quiet();
    const dir = project({ 'src/index.ts': HONO });
    runProtect(dir);
    const names = '["fetch", "scheduled", "queue", "email", "tail", "tailStream", "trace", "connect", "test"]';
    const formatted = read(dir, 'src/index.ts').replace(names, `[\n    ${names.slice(1, -1).replaceAll('"', "'").replaceAll(', ', ',\n    ')},\n  ]`).replaceAll('"', "'");
    put(dir, 'src/index.ts', formatted);
    expect(runVerify(dir).wired).toBe(true);
    runProtect(dir);
    expect(read(dir, 'src/index.ts')).toBe(formatted);
    removeProtection(dir);
    expect(read(dir, 'src/index.ts')).toBe(HONO);
  });

  it('warns where process.env stays empty', () => {
    quiet();
    const dir = project({ 'src/index.ts': HONO, 'wrangler.jsonc': '{ "main": "src/index.ts", "compatibility_date": "2026-01-01" }' });
    expect(runProtect(dir)).toMatchObject(wired);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain('process.env stays empty');
    expect(runVerify(dir).checks.some((check) => check.label.includes('process.env') && !check.ok)).toBe(true);
  });

  const MANUAL: Record<string, [Record<string, string>, RegExp]> = {
    'a WorkerEntrypoint class': [{ 'src/index.ts': 'import { WorkerEntrypoint } from "cloudflare:workers";\nexport default class extends WorkerEntrypoint { fetch() { return new Response(); } }\n' }, /is a class.*protectFetch\(\(r: Request\) => this\.handle\(r\)\)/],
    'a class under a name': [{ 'src/index.ts': 'class Api extends Base {}\nexport default Api;\n' }, /is a class/],
    'the service-worker syntax': [{ 'src/index.ts': 'addEventListener("fetch", (event) => event.respondWith(new Response("ok")));\n' }, /service-worker syntax.*respondWith\(protectFetch/],
    'a re-export': [{ 'src/index.ts': 'export { default } from "./app";\n', 'src/app.ts': HONO }, /import worker from "\.\/app"; export default worker;/],
    'build output': [{ 'src/index.ts': HONO, 'dist/index.js': HONO, 'wrangler.jsonc': '{ "main": "dist/index.js" }' }, /dist\/index\.js, which a build writes/],
    'environments with entries of their own': [{ 'src/index.ts': HONO, 'src/b.ts': HONO, 'wrangler.jsonc': '{ "main": "src/index.ts", "env": { "b": { "main": "src/b.ts" } } }' }, /src\/index\.ts, src\/b\.ts for env\.b/],
    'a value nothing in the source tells': [{ 'src/index.ts': 'import { make } from "some-lib";\nexport default make();\n' }, /could not be read from the source/],
  };
  it.each(Object.entries(MANUAL))('leaves %s to a person, and says what to write', (_name, [files, message]) => {
    quiet();
    const dir = project(files);
    const result = runProtect(dir);
    expect(result).toMatchObject({ status: 'scaffolded', adapter: 'generic', plan: expect.stringMatching(message) });
    for (const [file, text] of Object.entries(files)) expect(read(dir, file)).toBe(text);
    const report = runVerify(dir);
    expect(report.wired).toBe(false);
    expect(report.checks.map((check) => check.hint).join('\n')).toMatch(message);
  });

  describe("with Cloudflare's own config file", () => {
    const config = (worker: string) => `import { defineConfig } from "cf/config";\nexport default defineConfig({ worker: { name: "w", compatibilityDate: "2026-01-01", compatibilityFlags: ["nodejs_compat"], ${worker} } });\n`;

    it.each([
      ['wrangler.jsonc', '{ "main": "src/index.ts", "env": { "preview": { "main": "./src/index.ts" }, "production": { "main": "src/prod.ts" } } }'],
      ['wrangler.toml', 'main = "src/index.ts"\n[env.preview]\nmain = "src/index.ts"\n[env.production]\nmain = "src/prod.ts"\n'],
    ])('leaves it to a person where an environment in %s has an entry of its own', (name, text) => {
      quiet();
      const dir = project({ 'src/index.ts': HONO, 'src/prod.ts': HONO, 'wrangler.jsonc': '', 'cloudflare.config.ts': config('entrypoint: "src/index.ts"'), [name]: text });
      expect(runProtect(dir)).toMatchObject({ status: 'scaffolded', plan: expect.stringContaining('src/index.ts, src/prod.ts') });
      expect(read(dir, 'src/index.ts')).toBe(HONO);
      expect(runVerify(dir).wired).toBe(false);
    });

    it('wires the entrypoint it names, and leaves the wrangler config that is no longer read', () => {
      quiet();
      const before = '{ "main": "src/index.ts" }\n';
      const files = { 'src/index.ts': HONO, 'wrangler.jsonc': before, 'cloudflare.config.ts': config('entrypoint: "./src/index.ts", env: { API: bindings.worker({ entrypoint: "Named" }) }') };
      const dir = project(files);
      expect(runProtect(dir, { probes: true })).toMatchObject(wired);
      expect(read(dir, 'wrangler.jsonc')).toBe(before);
      expect(JSON.parse(read(dir, 'package.json')).scripts.postinstall).toContain('probes instrument');
      const report = runVerify(dir);
      expect(report.wired).toBe(true);
      expect(report.checks.some((check) => check.label.includes('process.env'))).toBe(false);
      removeProtection(dir);
      expect(read(dir, 'src/index.ts')).toBe(HONO);
    });

    it('claims no probes from a wrangler config or a build script', () => {
      const step = 'npx --offline @patchstack/connect probes instrument --include "*" --best-effort';
      const dir = project({ 'src/index.ts': HONO, 'wrangler.jsonc': JSON.stringify({ main: 'src/index.ts', build: { command: step } }), 'cloudflare.config.ts': config('entrypoint: "src/index.ts"') });
      const check = () => probeChecks(dir, false).find((c) => c.label.includes('deploy` bundles'));
      expect(probeChecks(dir, false).filter((c) => c.ok && !c.optional && /wrangler|deploy/.test(c.label))).toEqual([]);
      put(dir, 'package.json', JSON.stringify({ name: 'w', scripts: { build: 'patchstack-connect probes instrument --best-effort && cf build' }, dependencies: { hono: '^4.0.0' } }));
      expect(check()).toMatchObject({ label: expect.stringContaining('cloudflare.config.ts'), ok: false });
      put(dir, 'package.json', JSON.stringify({ name: 'w', scripts: { postinstall: 'patchstack-connect probes instrument --best-effort' }, dependencies: { hono: '^4.0.0' } }));
      expect(check()).toMatchObject({ ok: true });
    });

    it.each([
      ['an imported entrypoint', 'entrypoint', /`entrypoint` in cloudflare\.config\.ts is not a plain string/],
      ['another entry than the wrangler config', 'entrypoint: "src/other.ts"', /cloudflare\.config\.ts and wrangler\.jsonc name more than one entry \(src\/other\.ts, src\/index\.ts\)/],
    ])('leaves %s to a person', (_name, worker, message) => {
      quiet();
      const dir = project({ 'src/index.ts': HONO, 'src/other.ts': HONO, 'cloudflare.config.ts': config(worker) });
      expect(runProtect(dir)).toMatchObject({ status: 'scaffolded', plan: expect.stringMatching(message) });
      expect(read(dir, 'src/index.ts')).toBe(HONO);
    });

    it('does not miss the wrangler step after a move to it', () => {
      quiet();
      const dir = project({ 'src/index.ts': HONO });
      runProtect(dir, { probes: true });
      put(dir, 'cloudflare.config.ts', config('entrypoint: "src/index.ts"'));
      expect(repairGuard(dir, { install: false })).toEqual({ repaired: [], nextBuild: false, warnings: [] });
      rmSync(path.join(dir, 'wrangler.jsonc'));
      expect(repairGuard(dir, { install: false })).toEqual({ repaired: [], nextBuild: false, warnings: [] });
    });
  });

  it('adds nothing to a guard wired by hand, in the entry or behind it', () => {
    quiet();
    for (const files of [
      { 'src/index.ts': "import { protectFetch } from './patchstack/guard';\nimport { app } from './app';\nexport default { fetch: protectFetch(app.fetch) };\n", 'src/app.ts': "import { Hono } from 'hono';\nexport const app = new Hono();\n" },
      { 'src/index.ts': "import worker from './app';\nexport default worker;\n", 'src/app.ts': "import { protectFetch } from './patchstack/guard';\nexport default { fetch: protectFetch(() => new Response('ok')) };\n" },
    ]) {
      const dir = project({ ...files, 'src/patchstack/guard.ts': readFileSync(path.resolve(import.meta.dirname, '../../src/protect/templates/generic-guard.ts'), 'utf8') });
      runProtect(dir);
      expect(runVerify(dir)).toMatchObject({ wired: true, stack: 'generic' });
      for (const [file, text] of Object.entries(files)) expect(read(dir, file)).toBe(text);
    }
  });

  it('leaves an app with a framework to its own adapter', () => {
    quiet();
    const dir = project({ 'src/index.ts': HONO, 'app/page.tsx': 'export default function P() { return null; }\n' }, { next: '^15.0.0', hono: '^4.0.0' });
    expect(runProtect(dir)).toMatchObject({ adapter: 'nextjs' });
    expect(read(dir, 'src/index.ts')).toBe(HONO);

    // Also where that adapter cannot finish: the app's hooks file is in the way.
    const kit = project({ 'src/index.ts': HONO, 'src/hooks.server.ts': 'export const handle = ({ event, resolve }) => resolve(event);\n' }, { '@sveltejs/kit': '^2.0.0' });
    for (let run = 0; run < 2; run++) expect(runProtect(kit)).toMatchObject({ status: 'scaffolded', adapter: 'sveltekit' });
    expect(read(kit, 'src/index.ts')).toBe(HONO);
  });

  it('writes a missing guard file for an entry wired by hand, and leaves the entry', () => {
    quiet();
    const own = "import { protectFetch } from './patchstack/guard';\nexport default { fetch: protectFetch(() => new Response('ok')) };\n";
    const dir = project({ 'src/index.ts': own });
    runProtect(dir);
    expect(read(dir, 'src/index.ts')).toBe(own);
    expect(runVerify(dir)).toMatchObject({ wired: true, stack: 'generic' });
  });

  it('is put back by the next build once the entry is rewritten', () => {
    quiet();
    const dir = project({ 'src/index.ts': HONO });
    runProtect(dir);
    const own = HONO.replace("c.text('ok')", "c.text('new')").replace('export default app;', 'export default { fetch: app.fetch };');
    put(dir, 'src/index.ts', own);
    expect(repairGuard(dir, { install: false })).toEqual({ repaired: ['src/index.ts'], nextBuild: false, warnings: [] });
    expect(runVerify(dir).wired).toBe(true);
    const after = read(dir, 'src/index.ts');
    expect(repairGuard(dir, { install: false })).toEqual({ repaired: [], nextBuild: false, warnings: [] });
    // Only the use of the wrapper is gone: it is not written a second time.
    put(dir, 'src/index.ts', after.replace('patchstackWorker({ fetch: app.fetch })', '{ fetch: app.fetch }'));
    expect(repairGuard(dir, { install: false }).repaired).toEqual(['src/index.ts']);
    expect(read(dir, 'src/index.ts')).toBe(after);
  });

  it.each([
    ['the wrapper and the import, without the call', (text: string) => text.replace('patchstackWorker(app)', 'app')],
    ['the call, without the rest', (text: string) => text.replace(/[\s\S]*(import \{ Hono)/, '$1').replace(/\/\/ #region patchstack[\s\S]*#endregion patchstack\n/, '')],
    ['the import alone', () => `import { protectFetch } from "./patchstack/guard";\n${HONO}`],
    ['the import twice', (text: string) => `import { protectFetch } from "./patchstack/guard";\n${text}`],
  ])('is made whole where a merge kept %s', (_name, change) => {
    quiet();
    const dir = project({ 'src/index.ts': HONO });
    expect(runProtect(dir)).toMatchObject(wired);
    const whole = read(dir, 'src/index.ts');
    put(dir, 'src/index.ts', change(whole));
    expect(read(dir, 'src/index.ts')).not.toBe(whole);
    expect(runVerify(dir).wired).toBe(false);
    expect(repairGuard(dir, { install: false })).toMatchObject({ repaired: ['src/index.ts'], warnings: [] });
    expect(read(dir, 'src/index.ts')).toBe(whole);
  });

  it('follows an entry moved to another folder with its wiring', () => {
    quiet();
    const dir = project({ 'src/index.ts': HONO });
    expect(runProtect(dir)).toMatchObject(wired);
    put(dir, 'src/http/index.ts', read(dir, 'src/index.ts'));
    rmSync(path.join(dir, 'src/index.ts'));
    put(dir, 'wrangler.jsonc', JSONC.replace('src/index', 'src/http/index'));
    expect(runVerify(dir).wired).toBe(false);
    expect(repairGuard(dir, { install: false })).toMatchObject({ repaired: ['src/http/index.ts'], warnings: [] });
    expect(read(dir, 'src/http/index.ts')).toContain('import { protectFetch } from "../patchstack/guard";');
    expect(runVerify(dir).wired).toBe(true);
  });

  const PLAIN = 'export default { fetch: () => new Response("prod") };\n';
  const config = (extra: object) => JSON.stringify({ main: 'src/index.ts', compatibility_date: '2026-01-01', compatibility_flags: ['nodejs_compat'], ...extra });
  const protectedApp = (files: Record<string, string> = {}) => {
    quiet();
    const dir = project({ 'src/index.ts': HONO, ...files });
    expect(runProtect(dir)).toMatchObject(wired);
    return dir;
  };
  const guardCheck = (dir: string) => runVerify(dir).checks.find((check) => check.label.startsWith('guard imported'));
  const BY_HAND = "import { protectFetch } from './patchstack/guard';\nexport default { fetch: protectFetch(() => new Response('prod')) };\n";

  it.each([
    ['an environment', { 'wrangler.jsonc': config({ env: { preview: { main: 'src/index.ts' }, production: { main: 'src/prod.ts' } } }) }],
    ["Cloudflare's own config beside wrangler's", { 'cloudflare.config.ts': "export default { worker: { entrypoint: './src/index.ts' } };\n", 'wrangler.jsonc': config({ main: 'src/prod.ts' }) }],
    ["an import in Cloudflare's own config", { 'cloudflare.config.ts': "import entry from './src/prod.ts';\nexport default { worker: { entrypoint: entry } };\n", 'wrangler.jsonc': '{}' }],
  ])('is not wired while an entry named by %s is not, though the old one is', (_name, files) => {
    const dir = protectedApp();
    for (const [file, text] of Object.entries({ 'src/prod.ts': PLAIN, ...files })) put(dir, file, text);
    expect(guardCheck(dir)).toMatchObject({ ok: false, label: 'guard imported and called in a server entry (not in src/prod.ts)' });
    expect(runVerify(dir).wired).toBe(false);
    expect(repairGuard(dir, { install: false })).toEqual({ repaired: [], nextBuild: false, warnings: [expect.stringContaining('not in src/prod.ts')] });
    expect(runProtect(dir)).toMatchObject({ status: 'scaffolded', plan: expect.stringContaining('protectFetch') });
    expect(spawnSync(process.execPath, [cli, 'protect'], { cwd: dir, encoding: 'utf8' }).status).toBe(1);
    expect(read(dir, 'src/prod.ts')).toBe(PLAIN);
    put(dir, 'src/prod.ts', BY_HAND);
    expect(runVerify(dir).wired).toBe(true);
    expect(repairGuard(dir, { install: false })).toEqual({ repaired: [], nextBuild: false, warnings: [] });
  });

  it.each([
    ['on its own', PLAIN],
    ['that uses a helper of the old one', "import { helper } from './index';\nexport default { fetch: () => new Response(helper) };\n"],
    ['that names the guard in a comment of a file it imports', "import './note';\nexport default { fetch: () => new Response() };\n"],
  ])('follows `main` to another file %s, with the old one still there', (_name, prod) => {
    const dir = protectedApp({ 'src/index.ts': `${HONO}export const helper = 'x';\n`, 'src/note.ts': "// import { protectFetch } from './patchstack/guard'; protectFetch(x)\n" });
    const old = read(dir, 'src/index.ts');
    put(dir, 'src/prod.ts', prod);
    put(dir, 'wrangler.jsonc', config({ main: 'src/prod.ts' }));
    expect(runVerify(dir).wired).toBe(false);
    expect(repairGuard(dir, { install: false })).toEqual({ repaired: ['src/prod.ts'], nextBuild: false, warnings: [] });
    expect(read(dir, 'src/prod.ts')).toContain('patchstackWorker(');
    expect(read(dir, 'src/index.ts')).toBe(old);
    expect(runVerify(dir).wired).toBe(true);
    expect(repairGuard(dir, { install: false })).toEqual({ repaired: [], nextBuild: false, warnings: [] });
    expect(removeProtection(dir).manual).toEqual([]);
    expect(read(dir, 'src/prod.ts')).toBe(prod);
    expect(read(dir, 'src/index.ts')).toBe(`${HONO}export const helper = 'x';\n`);
  });

  it('warns where the new `main` cannot be wrapped', () => {
    const dir = protectedApp({ 'src/prod.ts': 'export default class { fetch() { return new Response(); } }\n' });
    put(dir, 'wrangler.jsonc', config({ main: 'src/prod.ts' }));
    expect(runVerify(dir).wired).toBe(false);
    expect(repairGuard(dir, { install: false })).toEqual({ repaired: [], nextBuild: false, warnings: [expect.stringContaining('not in src/prod.ts')] });
  });

  it.each([
    ['in it', { 'src/prod.ts': BY_HAND }],
    ['in the old entry it serves', { 'src/prod.ts': "import app from './index';\nexport default { fetch: (request) => app.fetch(request) };\n" }],
    ['behind an alias', { 'src/prod.ts': "import app from '@/lib/app';\nexport default app;\n", 'src/lib/app.ts': BY_HAND.replace('./patchstack', '../patchstack'), 'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }' }],
    ['behind an alias only the bundler knows', { 'src/prod.ts': "import app from '~lib';\nexport default app;\n", 'src/lib/app.ts': BY_HAND.replace('./patchstack', '../patchstack') }],
    ['behind a re-export', { 'src/prod.ts': "export { default } from './lib/app.js';\n", 'src/lib/app.ts': BY_HAND.replace('./patchstack', '../patchstack') }],
  ])('keeps a new `main` guarded by hand %s', (_name, files) => {
    const dir = protectedApp(files);
    put(dir, 'wrangler.jsonc', config({ main: 'src/prod.ts' }));
    expect(runVerify(dir)).toMatchObject({ wired: true });
    expect(repairGuard(dir, { install: false })).toEqual({ repaired: [], nextBuild: false, warnings: [] });
  });

  it('asks nothing of an entry that takes no requests', () => {
    const dir = protectedApp({ 'src/cron.ts': 'export default { async scheduled() {} };\n' });
    put(dir, 'wrangler.jsonc', config({ env: { cron: { main: 'src/cron.ts' } } }));
    expect(runVerify(dir).wired).toBe(true);
  });

  it('is checked by the build command wrangler runs, not by the same command run directly', () => {
    expect(checksGuard('probes', 'instrument', { WRANGLER_COMMAND: 'deploy', npm_lifecycle_event: 'npx' })).toBe(true);
    expect(checksGuard('probes', 'instrument', { npm_lifecycle_event: 'npx' })).toBe(false);
  });
});

describe('the wrapped export', () => {
  /** The wrapper `protect` writes, with a guard that marks what goes through it. */
  function load(source: string): any {
    quiet();
    const dir = project({ 'src/index.ts': source });
    expect(runProtect(dir)).toMatchObject(wired);
    const { outputText } = ts.transpileModule(read(dir, 'src/index.ts'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const module = { exports: {} as any };
    const protectFetch = (handler: any) => (...args: unknown[]) => ['guarded', handler(...args)];
    new Function('module', 'exports', 'require', outputText)(module, module.exports, () => ({ protectFetch }));
    return module.exports;
  }

  it('runs each handler with its arguments and its own object as `this`', () => {
    const { default: worker, Counter } = load('export class Counter {}\nexport default {\n  name: "w",\n  fetch(request: any, env: any, ctx: any) { return [this.name, request, env, ctx]; },\n  scheduled(event: any) { return [this.name, event]; },\n} as any;\n');
    expect(worker.fetch('r', 'e', 'c')).toEqual(['guarded', ['w', 'r', 'e', 'c']]);
    expect(worker.scheduled.call(undefined, 'cron')).toEqual(['w', 'cron']);
    expect([worker.name, typeof Counter, 'queue' in worker]).toEqual(['w', 'function', false]);
  });

  it('keeps the methods, getters and private fields of an instance, and leaves the instance as it was', () => {
    const { default: worker, server } = load('class Server {\n  #n = 1;\n  get count() { return this.#n; }\n  fetch() { return this.count; }\n  async queue() { return this.#n; }\n  other() { return "other"; }\n}\nexport const server = new Server();\nexport default server;\n');
    // Spread, as wrangler's own dev wrapper does, the handlers are still there.
    expect({ ...worker }.fetch()).toEqual(['guarded', 1]);
    expect(worker.other()).toBe('other');
    expect(server.fetch()).toBe(1);
    return expect({ ...worker }.queue()).resolves.toBe(1);
  });

  it('takes a frozen object', () => {
    expect(load('export default Object.freeze({ fetch: () => 1 });\n'.replace('Object.freeze({ fetch: () => 1 })', 'worker').replace('export', 'const worker = { fetch: () => 1 };\nObject.freeze(worker);\nexport')).default.fetch()).toEqual(['guarded', 1]);
  });
});
