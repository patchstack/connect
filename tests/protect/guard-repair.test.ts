import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProtect, runVerify } from '../../src/protect/install/index.js';
import { removeProtection } from '../../src/protect/install/remove.js';
import { repairGuard } from '../../src/protect/install/repair.js';
import { matchesGuardTemplate } from '../../src/protect/install/template-match.js';
import { readGuardRecord } from '../../src/protect/install/rules-record.js';
import { checksGuard } from '../../src/build-hook.js';
import { trackChanges, writeProjectFileSync } from '../../src/safe-file.js';

// Every install and build checks that the guard `protect` connected still is, and puts it back. An app
// builder rewrites a whole file, so that is how each test loses it.

// Setting up an app parses its sources and loads the compiler: over 5 seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const cli = path.resolve(import.meta.dirname, '../../dist/cli.js');
const dirs: string[] = [];
afterEach(() => {
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

const put = (dir: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};
const read = (dir: string, file: string) => readFileSync(path.join(dir, file), 'utf8');
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-repair-'));
  dirs.push(dir);
  for (const [file, text] of Object.entries(files)) put(dir, file, text);
  return dir;
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const at = path.join(entry.parentPath, entry.name);
    if (entry.isFile() && !at.includes('node_modules')) out[path.relative(dir, at)] = `${readFileSync(at, 'utf8')}\0${statSync(at).mtimeMs}`;
  }
  return out;
}

const quiet = () => {
  for (const name of ['log', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation(() => {});
};
const build = (dir: string) => repairGuard(dir, { install: false });
const install = (dir: string) => repairGuard(dir, { install: true });
const NOTHING = { repaired: [], nextBuild: false, warnings: [] };

const EXPRESS = "import express from 'express';\nconst app = express();\napp.use(express.json());\napp.get('/', (req, res) => res.send('ok'));\napp.listen(3000);\n";
const EXPRESS_AGAIN = "// Rewritten\nimport express from 'express';\n\nconst app   = express();\napp.use(express.json());\napp.get('/new', (req, res) => res.send('new'));\napp.listen(3000);\n";
const expressApp = (extra: Record<string, string> = {}) => project({
  'package.json': json({ name: 'app', type: 'module', scripts: { start: 'node server.js' }, dependencies: { express: '^5.0.0' } }),
  'server.js': EXPRESS,
  ...extra,
});

const ROUTE = 'export async function GET(request) {\n  return Response.json({ ok: true });\n}\n';
const TANSTACK_PACKAGE = json({ name: '@tanstack/react-start', exports: { './package.json': './package.json', './server-entry': { import: './server.js' } } });
const ROOT_ROUTE = 'import { Outlet } from "react-router";\nexport default function Root() { return <Outlet />; }\n';
const NEST = "import { NestFactory } from '@nestjs/core';\nimport { AppModule } from './app.module';\nasync function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(3000);\n}\nbootstrap();\n";

/** Each app as it is before `protect`, and what an app builder leaves of it (null: the file is deleted). */
const STACKS: Record<string, { files: Record<string, string>; lost: Record<string, string | null>; repaired: string[] }> = {
  express: { files: { 'package.json': json({ name: 'a', type: 'module', dependencies: { express: '^5.0.0' } }), 'server.js': EXPRESS }, lost: { 'server.js': EXPRESS_AGAIN }, repaired: ['server.js'] },
  fastify: {
    files: { 'package.json': json({ name: 'a', type: 'module', dependencies: { fastify: '^5.0.0' } }), 'server.js': "import Fastify from 'fastify';\nconst app = Fastify();\napp.listen({ port: 3000 });\n" },
    lost: { 'server.js': "import Fastify from 'fastify';\nconst app = Fastify({ logger: true });\napp.listen({ port: 3000 });\n" }, repaired: ['server.js'],
  },
  nestjs: {
    files: { 'package.json': json({ name: 'a', dependencies: { '@nestjs/core': '^11.0.0' } }), 'src/main.ts': NEST },
    lost: { 'src/main.ts': NEST.replace('3000', '4000') }, repaired: ['src/main.ts'],
  },
  nextjs: {
    files: { 'package.json': json({ name: 'a', dependencies: { next: '^15.0.0' } }), 'app/api/one/route.js': ROUTE },
    lost: { 'middleware.ts': null, 'app/api/one/route.js': ROUTE, 'app/api/two/route.js': ROUTE },
    repaired: ['middleware.ts', 'app/api/one/route.js', 'app/api/two/route.js'],
  },
  sveltekit: { files: { 'package.json': json({ name: 'a', devDependencies: { '@sveltejs/kit': '^2.0.0' } }), 'src/routes/+page.svelte': '<p>ok</p>\n' }, lost: { 'src/hooks.server.ts': null }, repaired: ['src/hooks.server.ts'] },
  astro: { files: { 'package.json': json({ name: 'a', dependencies: { astro: '^5.0.0' } }), 'src/pages/index.astro': '<p>ok</p>\n' }, lost: { 'src/middleware.ts': null }, repaired: ['src/middleware.ts'] },
  nuxt: { files: { 'package.json': json({ name: 'a', dependencies: { nuxt: '^4.0.0' } }), 'app/app.vue': '<template><p>ok</p></template>\n' }, lost: { 'server/middleware/patchstack.ts': null }, repaired: ['server/middleware/patchstack.ts'] },
  'react-router': {
    files: { 'package.json': json({ name: 'a', dependencies: { 'react-router': '^8.0.0' }, devDependencies: { '@react-router/dev': '^8.0.0' } }), 'react-router.config.ts': 'export default {\n  ssr: true,\n};\n', 'app/root.tsx': ROOT_ROUTE },
    lost: { 'app/root.tsx': ROOT_ROUTE.replace('<Outlet />', '<main><Outlet /></main>') }, repaired: ['app/root.tsx'],
  },
  'tanstack-start': {
    files: { 'package.json': json({ name: 'a', type: 'module', dependencies: { '@tanstack/react-start': '^1.168.0' } }), 'node_modules/@tanstack/react-start/package.json': TANSTACK_PACKAGE, 'src/routes/index.tsx': 'export const x = 1;\n' },
    lost: { 'src/server.ts': null }, repaired: ['src/server.ts'],
  },
};

describe('a guard wired by hand in a server no framework is recognised in', () => {
  const HTTP = "import http from 'node:http';\nhttp.createServer((req, res) => res.end('ok')).listen(3000);\n";
  const GUARDED = "import { patchstackHeadersMiddleware } from './patchstack/guard.js';\nimport http from 'node:http';\nhttp.createServer((req, res) => patchstackHeadersMiddleware(req, res, () => res.end('ok'))).listen(3000);\n";
  const started = (start: string, files: Record<string, string>) => {
    quiet();
    const dir = project({ 'package.json': json({ name: 'a', type: 'module', scripts: { start } }), 'old.js': GUARDED, ...files });
    expect(runProtect(dir)).toMatchObject({ status: 'scaffolded', adapter: 'generic' });
    return dir;
  };

  it('is not wired once `start` names another server file', () => {
    const dir = started('node old.js', {});
    expect(runVerify(dir).wired).toBe(true);
    put(dir, 'new.js', HTTP);
    put(dir, 'package.json', json({ name: 'a', type: 'module', scripts: { start: 'node new.js' } }));
    expect(runVerify(dir).wired).toBe(false);
    expect(build(dir)).toEqual({ ...NOTHING, warnings: [expect.stringContaining('not in new.js')] });
    put(dir, 'new.js', GUARDED);
    expect(runVerify(dir).wired).toBe(true);
    expect(build(dir)).toEqual(NOTHING);
  });

  it.each([
    ['is imported by the file it names', 'node new.js', { 'new.js': `import './old.js';\n${HTTP}` }],
    ['is started by a file that serves nothing itself', 'node new.js', { 'new.js': "import { fork } from 'node:child_process';\nfork('./old.js');\n" }],
    ['is loaded by a name made at run time', 'node new.js', { 'new.js': `await import(process.env.APP);\n${HTTP}` }],
    ['is the other server it runs', 'concurrently "node new.js" "node old.js"', { 'new.js': HTTP }],
    ['is what the image runs', 'node new.js', { 'new.js': HTTP, Dockerfile: 'FROM node:24\nCMD ["node", "old.js"]\n' }],
    ['is behind a command that names no file', 'some-runner', {}],
  ])('stays wired where the guarded file %s', (_name, start, files) => {
    expect(runVerify(started(start, files)).wired).toBe(true);
  });

  const SERVES = "import { createServer } from 'node:http';\ncreateServer(() => {}).listen(3000);\n";
  it.each([
    ["tsconfig's outDir", { start: 'node lib/index.js' }, { 'tsconfig.json': json({ compilerOptions: { outDir: './lib' } }), 'lib/index.js': SERVES }],
    ['an --outDir', { build: 'tsc --outDir server-dist', start: 'node ./server-dist/index.js' }, { 'server-dist/index.js': SERVES }],
    ['an --outfile', { build: 'esbuild old.js --bundle --outfile=server.js', start: 'node server.js' }, { 'server.js': SERVES }],
  ])('stays wired where `start` runs what the build wrote: %s', (_name, scripts, files) => {
    const dir = started('', {});
    for (const [file, text] of Object.entries(files)) put(dir, file, text);
    put(dir, 'package.json', json({ name: 'a', type: 'module', scripts }));
    expect(runVerify(dir).wired).toBe(true);
  });

  it('stays wired where production has a start script of its own', () => {
    const dir = started('', { 'dev.js': SERVES });
    put(dir, 'package.json', json({ name: 'a', type: 'module', scripts: { start: 'node dev.js', 'start:prod': 'node old.js' } }));
    expect(runVerify(dir).wired).toBe(true);
  });
});

describe('a guard an app has lost is put back', () => {
  it.each(Object.entries(STACKS))('%s', (adapter, { files, lost, repaired }) => {
    quiet();
    const dir = project(files);
    expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter });
    expect(readGuardRecord(dir)).toEqual({ adapter, probes: [] });
    const wired = tree(dir);
    expect(build(dir)).toEqual(NOTHING);
    expect(tree(dir)).toEqual(wired);

    for (const [file, text] of Object.entries(lost)) {
      if (text === null) rmSync(path.join(dir, file));
      else put(dir, file, text);
    }
    expect(runVerify(dir).wired && adapter !== 'nextjs').toBe(false);
    const result = build(dir);
    expect(result.warnings).toEqual([]);
    expect([...result.repaired].sort()).toEqual([...repaired].sort());
    expect(runVerify(dir).wired).toBe(true);

    const after = tree(dir);
    expect(build(dir)).toEqual(NOTHING);
    expect(install(dir)).toEqual(NOTHING);
    expect(tree(dir)).toEqual(after);
  });

  it('keeps every line of the rewritten file as it is', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    const own = EXPRESS_AGAIN.replaceAll('\n', '\r\n');
    put(dir, 'server.js', own);
    build(dir);
    let at = 0;
    for (const line of own.split('\r\n')) {
      at = read(dir, 'server.js').indexOf(line, at);
      expect(at).toBeGreaterThanOrEqual(0);
    }
  });

  it('follows an entry that moved', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    rmSync(path.join(dir, 'server.js'));
    put(dir, 'src/index.js', EXPRESS_AGAIN);
    put(dir, 'package.json', read(dir, 'package.json').replace('node server.js', 'node src/index.js'));
    expect(build(dir).repaired).toContain('src/index.js');
    expect(runVerify(dir).wired).toBe(true);
  });

  it('guards a new server file that `start` names, beside the old one', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    const old = read(dir, 'server.js');
    put(dir, 'main.js', EXPRESS_AGAIN);
    put(dir, 'package.json', read(dir, 'package.json').replace('node server.js', 'node main.js'));
    expect(build(dir)).toMatchObject({ repaired: ['main.js'], warnings: [] });
    expect(read(dir, 'server.js')).toBe(old);
    expect(runVerify(dir).wired).toBe(true);
    expect(build(dir)).toEqual(NOTHING);
  });

  it('warns where the guard is on an app of another file that may be mounted', () => {
    quiet();
    const dir = expressApp({ 'server.js': EXPRESS.replace('app.listen(3000);', "import http from 'node:http';\nhttp.createServer(app).listen(3000);") });
    runProtect(dir);
    put(dir, 'main.js', EXPRESS_AGAIN);
    put(dir, 'package.json', read(dir, 'package.json').replace('node server.js', 'node main.js'));
    expect(build(dir)).toEqual({ ...NOTHING, warnings: ['main.js creates an app without the guard'] });
    expect(read(dir, 'main.js')).toBe(EXPRESS_AGAIN);
  });

  it('wraps a new Next.js route where the rest is connected', () => {
    quiet();
    const dir = project(STACKS.nextjs!.files);
    runProtect(dir);
    put(dir, 'app/api/two/route.js', ROUTE);
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['app/api/two/route.js'] });
    // One it cannot wrap is a known gap, listed by `protect --check`: no line in every build.
    put(dir, 'app/api/three/route.js', "export { GET } from '../two/route.js';\n");
    expect(build(dir).repaired).toEqual([]);
  });

  it('leaves Next.js route handlers that are static, or may be, as they are, also one an earlier version wrapped', () => {
    quiet();
    const dir = project({ ...STACKS.nextjs!.files, 'app/api/old/route.js': ROUTE });
    runProtect(dir);
    const wrapped = `export const dynamic = 'force-static';\n${read(dir, 'app/api/old/route.js')}`;
    const plain = 'export const revalidate = 60;\nexport async function GET() {\n  return Response.json({ ok: true });\n}\n';
    put(dir, 'app/api/old/route.js', wrapped);
    const maybe = wrapped.replace("dynamic = 'force-static'", 'revalidate = 60');
    put(dir, 'app/api/maybe/route.js', maybe);
    put(dir, 'app/api/cached/route.js', plain);
    put(dir, 'app/api/fixed/route.js', plain.replace('revalidate = 60', "dynamic = 'force-static'"));
    const before = tree(dir);
    expect(build(dir)).toEqual(NOTHING);
    expect(tree(dir)).toEqual(before);
    // Nor on the way, where something else is put back.
    rmSync(path.join(dir, 'middleware.ts'));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['middleware.ts'] });
    expect(read(dir, 'app/api/old/route.js')).toBe(wrapped);
    expect(read(dir, 'app/api/maybe/route.js')).toBe(maybe);
    expect(runVerify(dir)).toMatchObject({ wired: true, checks: expect.arrayContaining([expect.objectContaining({ label: 'static route handlers are left static', ok: false, optional: true })]) });
    runProtect(dir);
    expect(read(dir, 'app/api/old/route.js')).not.toContain('psProtection');
    expect(read(dir, 'app/api/cached/route.js')).toBe(plain);
  });

  it('writes missing guard and rules files again', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    rmSync(path.join(dir, 'patchstack/rules.json'));
    expect(build(dir).repaired).toEqual(['patchstack/rules.json']);
    rmSync(path.join(dir, 'patchstack'), { recursive: true });
    expect(build(dir).repaired.sort()).toEqual(['patchstack/guard.js', 'patchstack/rules.json']);
    expect(build(dir)).toEqual(NOTHING);
  });

  it('knows an app set up before there was a record by its guard helper', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    put(dir, '.patchstack-rules.json', json({ rules: JSON.parse(read(dir, '.patchstack-rules.json')).rules }));
    const wired = tree(dir);
    expect(build(dir)).toEqual(NOTHING);
    expect(tree(dir)).toEqual(wired);
    put(dir, 'server.js', EXPRESS_AGAIN);
    expect(build(dir).repaired).toEqual(['server.js']);
    expect(readGuardRecord(dir)).toMatchObject({ adapter: 'express' });
  });

  it('checks each package from a workspace root, and leaves one that never had a guard', () => {
    quiet();
    const pkg = (name: string) => json({ name, type: 'module', scripts: { start: 'node server.js' }, dependencies: { express: '^5.0.0' } });
    const dir = project({
      'package.json': json({ name: 'root', private: true, workspaces: ['apps/*'] }),
      'apps/api/package.json': pkg('api'), 'apps/api/server.js': EXPRESS,
      'apps/other/package.json': pkg('other'), 'apps/other/server.js': EXPRESS,
    });
    runProtect(path.join(dir, 'apps/api'));
    put(dir, 'apps/api/server.js', EXPRESS_AGAIN);
    expect(install(dir)).toEqual({ ...NOTHING, repaired: ['apps/api/server.js'] });
    expect(read(dir, 'apps/other/server.js')).toBe(EXPRESS);
  });
});

describe('the build wiring for dormant probes', () => {
  const viteApp = () => project({
    'package.json': json({ name: 'a', type: 'module', scripts: { build: 'vite build --ssr server.js', start: 'node dist/server.js' }, dependencies: { express: '^5.0.0' }, devDependencies: { vite: '^7.0.0' } }),
    'vite.config.js': 'export default { build: { ssr: true } };\n',
    'server.js': EXPRESS,
  });

  it('puts back the build plugin and the step', () => {
    quiet();
    const dir = viteApp();
    runProtect(dir, { probes: true });
    expect(readGuardRecord(dir)).toMatchObject({ probes: expect.arrayContaining(['step', 'plugin']) });
    expect(build(dir)).toEqual(NOTHING);

    put(dir, 'vite.config.js', 'export default { build: { ssr: true, minify: false } };\n');
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['vite.config.js'] });
    expect(read(dir, 'vite.config.js')).toContain('patchstackProbes()');

    const pkg = JSON.parse(read(dir, 'package.json'));
    pkg.scripts.build = 'vite build --ssr server.js';
    put(dir, 'package.json', json(pkg));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['package.json'], nextBuild: true });
    expect(JSON.parse(read(dir, 'package.json')).scripts.build).toContain('probes instrument');
    expect(build(dir)).toEqual(NOTHING);
  });

  it('leaves it out where probes are switched off or were never added', () => {
    quiet();
    const dir = viteApp();
    runProtect(dir, { probes: true });
    put(dir, 'vite.config.js', 'export default {};\n');
    put(dir, '.patchstackrc.json', json({ probes: { enabled: false } }));
    expect(build(dir)).toEqual(NOTHING);

    const without = viteApp();
    runProtect(without);
    put(without, 'server.js', EXPRESS_AGAIN);
    expect(build(without).repaired).toEqual(['server.js']);
    expect(read(without, 'vite.config.js')).not.toContain('patchstack');
  });
});

describe('an app whose guard is not to be connected is left alone', () => {
  const untouched = (dir: string, warnings: unknown = []) => {
    const before = tree(dir);
    expect(build(dir)).toEqual({ ...NOTHING, warnings });
    expect(install(dir)).toEqual({ ...NOTHING, warnings });
    expect(tree(dir)).toEqual(before);
  };

  it('never set up', () => untouched(expressApp()));

  it('scaffolded and left to finish by hand, with a warning', () => {
    quiet();
    const dir = project({
      'package.json': json({ name: 'a', type: 'module', scripts: { start: 'node server.js' }, dependencies: { hono: '^4.0.0' } }),
      'server.js': "import { Hono } from 'hono';\nimport { serve } from '@hono/node-server';\nconst app = new Hono();\nserve(app);\n",
    });
    expect(runProtect(dir).status).toBe('scaffolded');
    untouched(dir, [expect.stringContaining('the guard is not connected')]);
    // Express arrives later: `protect` never connected it, so neither does a build.
    put(dir, 'package.json', json({ name: 'a', type: 'module', scripts: { start: 'node server.js' }, dependencies: { express: '^5.0.0' } }));
    put(dir, 'server.js', EXPRESS);
    untouched(dir, [expect.stringContaining('the guard is not connected')]);
  });

  it('that protect scaffolded and could not connect, once the reason is gone', () => {
    quiet();
    const dir = project({ ...STACKS['react-router']!.files, 'app/root.tsx': `export const middleware = [mine];\n${ROOT_ROUTE}` });
    expect(runProtect(dir).status).toBe('scaffolded');
    expect(readGuardRecord(dir)).toBe('not-connected');
    put(dir, 'app/root.tsx', ROOT_ROUTE);
    untouched(dir, [expect.stringContaining('the guard is not connected')]);
  });

  it('taken out with protect --remove, also where files are left for a person', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    removeProtection(dir);
    expect(existsSync(path.join(dir, '.patchstack-rules.json'))).toBe(false);
    untouched(dir);

    const edited = expressApp();
    runProtect(edited);
    put(edited, 'patchstack/guard.js', `${read(edited, 'patchstack/guard.js')}\nexport const mine = 1;\n`);
    removeProtection(edited);
    put(edited, 'server.js', EXPRESS);
    expect(readGuardRecord(edited)).toBe('removed');
    untouched(edited);
    // Setting it up again is what connects it again.
    rmSync(path.join(edited, 'patchstack/guard.js'));
    runProtect(edited);
    expect(readGuardRecord(edited)).toMatchObject({ adapter: 'express' });
  });

  it('opted out with "repairGuard": false, in the app or at its workspace root', () => {
    quiet();
    const dir = expressApp({ '.patchstackrc.json': json({ repairGuard: false }) });
    runProtect(dir);
    put(dir, 'server.js', EXPRESS_AGAIN);
    untouched(dir);

    const root = project({
      'package.json': json({ name: 'root', private: true, workspaces: ['apps/*'] }), '.patchstackrc.json': json({ repairGuard: false }),
      'apps/api/package.json': read(dir, 'package.json'), 'apps/api/server.js': EXPRESS,
    });
    runProtect(path.join(root, 'apps/api'));
    put(root, 'apps/api/server.js', EXPRESS_AGAIN);
    untouched(path.join(root, 'apps/api'));
  });

  it('wired by hand in a shape of its own', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    put(dir, 'guard-setup.js', "import { patchstackMiddleware } from './patchstack/guard.js';\nexport const protect = (app) => app.use(patchstackMiddleware);\n");
    put(dir, 'server.js', "import express from 'express';\nimport { protect } from './guard-setup.js';\nconst app = express();\nprotect(app);\napp.listen(3000);\n");
    untouched(dir);
  });
});

describe('what cannot be put back is said, and nothing is half written', () => {
  it('a server the parser cannot read', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    put(dir, 'server.js', "import express from 'express';\nconst app = express(;\napp.listen(3000);\n");
    const before = tree(dir);
    expect(build(dir)).toEqual({ ...NOTHING, warnings: [expect.stringContaining('the guard is not connected')] });
    expect(tree(dir)).toEqual(before);
  });

  it("a hooks file of the app's own where the guard's was", () => {
    quiet();
    const dir = project(STACKS.sveltekit!.files);
    runProtect(dir);
    put(dir, 'src/hooks.server.ts', 'export const handle = async ({ event, resolve }) => resolve(event);\n');
    rmSync(path.join(dir, 'src/patchstack.rules.json'));
    const contents = () => Object.entries(tree(dir)).map(([file, text]) => [file, text.split('\0')[0]]);
    const before = contents();
    expect(build(dir).warnings).toHaveLength(1);
    // Taken back: the rules file the installer writes is not left without a guard.
    expect(contents()).toEqual(before);
  });

  it.each([
    ['React Router without a server', STACKS['react-router']!, { 'react-router.config.ts': "import type { Config } from '@react-router/dev/config';\nexport default {\n  ssr: false,\n} satisfies Config;\n" }],
    ['a Next.js static export', STACKS.nextjs!, { 'next.config.mjs': "const nextConfig = { output: 'export' };\nexport default nextConfig;\n" }],
  ])('an app that became %s', (_name, { files, lost }, config) => {
    quiet();
    const dir = project(files);
    expect(runProtect(dir).status).toBe('wired');
    for (const [file, text] of Object.entries({ ...lost, ...config })) {
      if (text === null) rmSync(path.join(dir, file)); else put(dir, file, text);
    }
    const before = tree(dir);
    expect(build(dir)).toEqual(NOTHING);
    expect(tree(dir)).toEqual(before);
    // `protect` itself wires no such app either.
    const fresh = project({ ...files, ...config });
    const plain = tree(fresh);
    expect(runProtect(fresh, { probes: true }).status).toBe('not-applicable');
    expect(tree(fresh)).toEqual(plain);
    expect(runVerify(fresh).applicable).toBe(false);
    // A server beside it is what gets the guard.
    const { dependencies, ...rest } = JSON.parse(files['package.json']!) as { dependencies: Record<string, string> };
    const beside = project({ ...files, ...config, 'package.json': json({ ...rest, type: 'module', dependencies: { ...dependencies, express: '^5.0.0' } }), 'server.js': EXPRESS });
    expect(runProtect(beside)).toMatchObject({ status: 'wired', adapter: 'express' });
  });

  it.each([
    ['react-router', 'app/root.tsx', 'react-router.config.ts', 'export default { ssr: false };\n', 'ssr: false (react-router.config.ts)'],
    ['nextjs', 'app/api/one/route.js', 'next.config.mjs', "export default { output: 'export' };\n", "output: 'export' (next.config.mjs)"],
  ])('%s, wired and then built without a server: named, until protect --remove', (stack, file, config, text, setting) => {
    quiet();
    const dir = project(STACKS[stack]!.files);
    const own = read(dir, file);
    expect(runProtect(dir).status).toBe('wired');
    put(dir, config, text);
    const before = tree(dir);
    expect(build(dir)).toEqual({ ...NOTHING, serverless: { setting, files: [file] } });
    expect(tree(dir)).toEqual(before);
    removeProtection(dir);
    expect(read(dir, file)).toBe(own);
    expect(build(dir)).toEqual(NOTHING);
  });

  it('a second server with no guard', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    put(dir, 'admin.js', EXPRESS.replace('3000', '4000'));
    expect(build(dir)).toEqual({ ...NOTHING, warnings: [expect.stringContaining('admin.js')] });
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('a folder that cannot be written', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    put(dir, 'server.js', EXPRESS_AGAIN);
    chmodSync(dir, 0o555);
    try {
      expect(build(dir).warnings).toHaveLength(1);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(read(dir, 'server.js')).toBe(EXPRESS_AGAIN);
  });

  it('an install before the source is copied says nothing', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    rmSync(path.join(dir, 'server.js'));
    rmSync(path.join(dir, 'patchstack'), { recursive: true });
    const before = tree(dir);
    expect(install(dir)).toEqual(NOTHING);
    expect(tree(dir)).toEqual(before);
  });
});

describe('part of the wiring kept by a rewrite or a merge', () => {
  const setUp = (stack: string, extra: Record<string, string> = {}) => {
    quiet();
    const dir = project({ ...STACKS[stack]!.files, ...extra });
    expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: stack });
    return dir;
  };
  const drop = (dir: string, file: string, line: RegExp) => {
    const before = read(dir, file);
    put(dir, file, before.replace(line, ''));
    expect(read(dir, file)).not.toBe(before);
  };
  const count = (dir: string, file: string, text: string) => read(dir, file).split(text).length - 1;
  const RR_IMPORT = /import \{ patchstackRootMiddleware \}.*\n/;
  const RR_EXPORT = /export const middleware = .*\n/;

  it.each([['the import', RR_EXPORT], ['the export', RR_IMPORT]])('React Router: %s', (_name, line) => {
    const dir = setUp('react-router');
    drop(dir, 'app/root.tsx', line);
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['app/root.tsx'] });
    expect(count(dir, 'app/root.tsx', 'import { patchstackRootMiddleware }')).toBe(1);
    expect(count(dir, 'app/root.tsx', 'export const middleware = [patchstackRootMiddleware];')).toBe(1);
    expect(runVerify(dir).wired).toBe(true);
    expect(build(dir)).toEqual(NOTHING);
  });

  it.each([
    ['our name taken', "import { patchstackRootMiddleware } from './mine';\nconsole.log(patchstackRootMiddleware);\n"],
    ['a middleware function', 'export function middleware() {}\n'],
    ['a middleware kept private', 'const middleware = 1;\nconsole.log(middleware);\n'],
  ])('React Router, %s: left alone, with a warning', (_name, own) => {
    const dir = setUp('react-router');
    put(dir, 'app/root.tsx', ROOT_ROUTE.replace('\n', `\n${own}`));
    const before = tree(dir);
    expect(build(dir)).toEqual({ ...NOTHING, warnings: [expect.stringContaining('not connected')] });
    expect(tree(dir)).toEqual(before);
  });

  it.each([
    ['a comment in the list', 'export const middleware = [\n  // patchstackRootMiddleware\n];\n'],
    ['a string in the list', "export const middleware = ['patchstackRootMiddleware'];\n"],
    ['a member of the same name', 'export const middleware = [own.patchstackRootMiddleware];\n'],
  ])('React Router, %s: not wired, left alone, with a warning', (_name, own) => {
    const dir = setUp('react-router');
    put(dir, 'app/root.tsx', read(dir, 'app/root.tsx').replace(RR_EXPORT, own));
    expect(runVerify(dir).wired).toBe(false);
    const before = tree(dir);
    expect(build(dir)).toEqual({ ...NOTHING, warnings: [expect.stringContaining('not connected')] });
    expect(tree(dir)).toEqual(before);
    const checked = spawnSync(process.execPath, [cli, 'protect'], { cwd: dir, encoding: 'utf8' });
    expect(checked.status, checked.stdout + checked.stderr).toBe(1);
  });

  it('React Router: the guard under a name of the app is wired', () => {
    const dir = setUp('react-router');
    put(dir, 'app/root.tsx', read(dir, 'app/root.tsx').replace('import { patchstackRootMiddleware }', 'import { patchstackRootMiddleware as screen }')
      .replace(RR_EXPORT, 'export const middleware = [screen];\n'));
    expect(runVerify(dir).wired).toBe(true);
    expect(build(dir)).toEqual(NOTHING);
  });

  it('React Router: the same import twice is not wired', () => {
    const dir = setUp('react-router');
    put(dir, 'app/root.tsx', read(dir, 'app/root.tsx').replace(RR_IMPORT, (line) => line + line));
    expect(runVerify(dir).wired).toBe(false);
  });

  it.each([
    ['the import', 'server.js', /app\.use\(patchstackMiddleware\);\n/],
    ['the call', 'server.js', /import \{ patchstackMiddleware \}.*\n/],
  ])('Express: %s', (_name, file, line) => {
    const dir = setUp('express');
    drop(dir, file, line);
    expect(build(dir)).toEqual({ ...NOTHING, repaired: [file] });
    expect(count(dir, file, 'import { patchstackMiddleware }')).toBe(1);
    expect(count(dir, file, 'app.use(patchstackMiddleware)')).toBe(1);
  });

  it('Express: an import a formatter split over lines is whole', () => {
    const dir = setUp('express');
    put(dir, 'server.js', read(dir, 'server.js').replace('import { patchstackMiddleware } from', 'import {\n  patchstackMiddleware,\n} from'));
    const before = tree(dir);
    expect(runVerify(dir).wired).toBe(true);
    expect(build(dir)).toEqual(NOTHING);
    runProtect(dir);
    expect(count(dir, 'server.js', 'patchstackMiddleware,')).toBe(1);
    expect(count(dir, 'server.js', 'import {')).toBe(1);
    expect(Object.keys(tree(dir))).toEqual(Object.keys(before));
  });

  const UNUSUAL: Record<string, [string, string]> = {
    'a var and a function declared again': ['cjs', 'var port = 1;\nvar port = 2;\nfunction port2() {}\nfunction port2() {}\nvar port2;\n'],
    'a parameter and globals under names the guard has elsewhere': ['cjs', 'function f(guardRequest) { return guardRequest; }\nif (typeof probeRequest !== "undefined") probeRequest();\n'],
    overloads: ['ts', 'export function f(a: string): void;\nexport function f(a: number): void;\nexport function f(a: unknown): void {}\nexport default function g(a: string): void;\nexport default function g(a: unknown): void {}\n'],
    'a type imported and a value declared': ['ts', "import { Config } from './config';\nconst Config = {};\nimport type { Other } from './config';\nconst Other = {};\n"],
    'a default export by name': ['ts', 'export { app as default };\n'],
    'merged declarations': ['ts', 'interface A {}\nconst A = {};\nexport { A };\nexport class B {}\nexport namespace B { export const x = 1; }\nexport interface B {}\nexport enum C { a }\nexport enum C { b = 1 }\nexport function d() {}\nexport namespace d { export const y = 1; }\nexport type E = 1;\nexport const E = 1;\ndeclare global { interface Window { a: 1 } }\n'],
    'a name exported twice': ['ts', 'export const x = 1;\nexport { x };\n'],
  };
  it.each(Object.entries(UNUSUAL))("Express with %s of the app's own: wired, checked and put back", (_name, [kind, own]) => {
    quiet();
    const file = `server.${kind}`;
    const start = kind === 'cjs' ? EXPRESS.replace("import express from 'express'", "const express = require('express')") : EXPRESS;
    const dir = project({ 'package.json': json({ name: 'a', dependencies: { express: '^5.0.0' } }), [file]: start + own });
    expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'express' });
    expect(build(dir)).toEqual(NOTHING);
    put(dir, file, `// Rewritten\n${start}${own}`);
    expect(build(dir)).toEqual({ ...NOTHING, repaired: [file] });
    expect(runVerify(dir).wired).toBe(true);
  });

  it.each(Object.entries(UNUSUAL).filter(([, [kind, own]]) => kind === 'ts' && !own.includes('default')))("React Router with %s of the app's own", (_name, [, own]) => {
    quiet();
    const dir = project({ ...STACKS['react-router']!.files, 'app/root.tsx': ROOT_ROUTE + own });
    expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'react-router' });
    expect(build(dir)).toEqual(NOTHING);
    put(dir, 'app/root.tsx', `// Rewritten\n${ROOT_ROUTE}${own}`);
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['app/root.tsx'] });
  });

  it('Express, our name taken: left alone, with a warning', () => {
    const dir = setUp('express');
    put(dir, 'server.js', `import { patchstackMiddleware } from './mine.js';\n${EXPRESS}`);
    const before = tree(dir);
    expect(build(dir)).toEqual({ ...NOTHING, warnings: [expect.stringContaining('not connected')] });
    expect(tree(dir)).toEqual(before);
  });

  it.each([
    ['express', 'server.js', 'src/http/server.js', "from \"../../patchstack/guard.js\""],
    ['nestjs', 'src/main.ts', 'src/http/main.ts', 'from "../patchstack/guard"'],
  ])('%s: an entry moved to another folder with its import', (stack, from, to, named) => {
    const dir = setUp(stack);
    put(dir, to, read(dir, from));
    rmSync(path.join(dir, from));
    expect(runVerify(dir).wired).toBe(false);
    expect(build(dir)).toEqual({ ...NOTHING, repaired: [to] });
    expect(read(dir, to)).toContain(named);
    expect(runVerify(dir).wired).toBe(true);
  });

  it.each([
    ['the import', (text: string) => text.replace('protectFetch(', '(')],
    ['the call', (text: string) => text.replace(/import \{ protectFetch \}.*\n/, '')],
  ])('TanStack Start: %s', (_name, change) => {
    const dir = setUp('tanstack-start');
    put(dir, 'src/server.ts', change(read(dir, 'src/server.ts')));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['src/server.ts'] });
    expect(count(dir, 'src/server.ts', 'import { protectFetch }')).toBe(1);
    expect(runVerify(dir).wired).toBe(true);
  });

  const START = "import { createStart } from '@tanstack/react-start';\nexport const startInstance = createStart(() => ({ requestMiddleware: [] }));\n";
  it.each([
    ['the block', (text: string) => text.replace('[patchstackGuard', '[')],
    ['the registration', (text: string) => text.replace(/\/\/ #region patchstack-guard[\s\S]*#endregion patchstack-guard\n/, '')],
  ])('TanStack Start request middleware: %s', (_name, change) => {
    quiet();
    const dir = project({ 'package.json': STACKS['tanstack-start']!.files['package.json']!, 'src/server.js': 'export default {};\n', 'src/start.js': START });
    expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'tanstack-start-middleware' });
    put(dir, 'src/start.js', change(read(dir, 'src/start.js')));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['src/start.js'] });
    expect(count(dir, 'src/start.js', 'const patchstackGuard =')).toBe(1);
    expect(runVerify(dir).wired).toBe(true);
  });

  it('TanStack Start: a server entry that only names the guard in a string is wired again', () => {
    const dir = setUp('tanstack-start');
    const named = "import { createServerEntry } from '@tanstack/react-start/server-entry';\nconst note = 'protectFetch(';\nexport default { note, fetch: async () => new Response(note) };\n";
    put(dir, 'src/server.ts', named);
    expect(runVerify(dir).wired).toBe(false);
    expect(build(dir).repaired.length + build(dir).warnings.length).toBeGreaterThan(0);
  });

  it('TanStack Start with Supabase: middleware that only a comment lists is registered again', () => {
    quiet();
    const dir = project({
      'package.json': STACKS['tanstack-start']!.files['package.json']!,
      'src/integrations/supabase/client.ts': 'export const supabase = 1;\n',
      'src/start.ts': 'import { createStart, createMiddleware } from "@tanstack/react-start";\nexport const startInstance = createStart(() => ({ functionMiddleware: [], requestMiddleware: [] }));\n',
    });
    expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'tanstack-supabase' });
    put(dir, 'src/start.ts', read(dir, 'src/start.ts').replace('export const startInstance', '// requestMiddleware: [patchstackGuard, ], functionMiddleware: [patchstackFunctionGuard, ]\nexport const startInstance')
      .replace(/(\n.*createStart\(.*)functionMiddleware: \[patchstackFunctionGuard, \], requestMiddleware: \[patchstackGuard, \]/, '$1functionMiddleware: [], requestMiddleware: []'));
    expect(read(dir, 'src/start.ts')).toContain('functionMiddleware: [], requestMiddleware: []');
    expect(runVerify(dir).wired).toBe(false);
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['src/start.ts'] });
    expect(runVerify(dir).wired).toBe(true);
    expect(build(dir)).toEqual(NOTHING);
  });

  it('Next.js: a generated middleware that only a comment holds is not wired', () => {
    const dir = setUp('nextjs');
    const own = read(dir, 'middleware.ts').replace(/export async function middleware[\s\S]*?\n\}\n/, (text) => `${text.replace(/^/gm, '// ')}\nexport function middleware() {}\n`);
    put(dir, 'middleware.ts', own);
    expect(runVerify(dir).checks.find((check) => check.label.includes('middleware'))?.ok).toBe(false);
  });

  it.each([
    ['the block', (text: string) => text.replace(/patchstackWorker\((\{[\s\S]*\})\)/, '$1')],
    ['the call', (text: string) => text.replace(/\/\/ #region patchstack [\s\S]*#endregion patchstack\n/, '')],
    ['an import from the old folder', (text: string) => text.replace('"../patchstack/guard"', '"../../patchstack/guard"')],
  ])('vinext: %s', (_name, change) => {
    quiet();
    const dir = project({ 'package.json': json({ name: 'a', dependencies: { vinext: '^1.0.0' } }), 'wrangler.json': json({ main: './worker/index.ts' }), 'worker/index.ts': 'export default { fetch() { return new Response("ok"); } };\n' });
    expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'vinext' });
    const wired = read(dir, 'worker/index.ts');
    put(dir, 'worker/index.ts', change(wired));
    expect(read(dir, 'worker/index.ts')).not.toBe(wired);
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['worker/index.ts'] });
    expect(read(dir, 'worker/index.ts').trim()).toBe(wired.trim());
  });

  const ROUTE_FILE = 'app/api/one/route.js';
  const NEXT_IMPORT = /\n?import \{[^}]*\} from "[^"]*patchstack\.next";\n/;
  const next16 = { 'package.json': json({ name: 'a', dependencies: { next: '^16.0.0' } }) };
  it.each([
    ['the wrapped body', (text: string) => text.replace(NEXT_IMPORT, '')],
    ['the import', (text: string) => `${NEXT_IMPORT.exec(text)![0].trim()}\n${ROUTE}`],
  ])('a Next.js route handler: %s', (_name, change) => {
    const dir = setUp('nextjs', next16);
    put(dir, ROUTE_FILE, change(read(dir, ROUTE_FILE)));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: [ROUTE_FILE] });
    expect(count(dir, ROUTE_FILE, 'import {')).toBe(1);
    expect(runVerify(dir).checks.find((check) => check.label.startsWith('App Router'))?.ok).toBe(true);
    expect(build(dir)).toEqual(NOTHING);
  });

  it('a Next.js route handler moved deeper with its import', () => {
    const dir = setUp('nextjs', next16);
    put(dir, 'app/api/v2/one/route.js', read(dir, ROUTE_FILE));
    rmSync(path.join(dir, ROUTE_FILE));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['app/api/v2/one/route.js'] });
    expect(read(dir, 'app/api/v2/one/route.js')).toContain('from "../../../../patchstack.next"');
  });

  it('a Next.js route handler that cannot be made whole is named, and one with no guard at all is not', () => {
    const dir = setUp('nextjs', next16);
    const partly = `import { getPatchstackProtection } from "../../../patchstack.next";\nexport const GET = handler(() => new Response());\n`;
    put(dir, ROUTE_FILE, partly);
    put(dir, 'app/api/two/route.js', 'export const GET = handler(() => new Response());\n');
    expect(build(dir)).toEqual({ ...NOTHING, warnings: [`only part of the guard is left in ${ROUTE_FILE}, which can fail or answer unscreened`] });
    expect(read(dir, ROUTE_FILE)).toBe(partly);
  });

  it.each([
    ['its import', (text: string) => `${NEXT_IMPORT.exec(text)![0].trim()}\nexport function proxy(request) { return undefined; }\nexport const config = { matcher: "/:path*" };\n`],
    ['the wrapped body', (text: string) => text.replace(NEXT_IMPORT, '')],
  ])('the Next.js proxy: %s', (_name, change) => {
    const dir = setUp('nextjs', next16);
    put(dir, 'proxy.ts', change(read(dir, 'proxy.ts')));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['proxy.ts'] });
    expect(runVerify(dir).wired).toBe(true);
  });

  it.each([['on record', false], ['set up before there was a record', true]])('a Next.js helper deleted in an app with pages only, %s', (_name, legacy) => {
    quiet();
    const dir = project({ ...next16, 'app/page.js': 'export default function Page() { return null; }\n' });
    expect(runProtect(dir).status).toBe('wired');
    if (legacy) put(dir, '.patchstack-rules.json', json({ rules: JSON.parse(read(dir, '.patchstack-rules.json')).rules }));
    rmSync(path.join(dir, 'patchstack.next.ts'));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['patchstack.next.ts'] });
    expect(runVerify(dir).wired).toBe(true);
  });
});

describe('a workspace root', () => {
  const FACTORY = "import express from 'express';\nconst makeServer = () => express();\nconst app = makeServer();\napp.use(express.json());\napp.listen(3000);\n";
  const root = (extra: Record<string, string>) => project({
    'package.json': json({ name: 'root', type: 'module', private: true, workspaces: ['packages/*'], scripts: { start: 'node server.js' }, dependencies: { express: '^5.0.0' } }),
    'packages/jobs/package.json': json({ name: 'jobs', type: 'module' }),
    ...extra,
  });

  it.each([['opted out', { 'packages/jobs/.patchstackrc.json': json({ repairGuard: false }) }], ['with a server', {}]])('leaves a package %s alone where its own app is no longer recognised', (_name, extra) => {
    quiet();
    const dir = root({ 'server.js': EXPRESS, 'packages/jobs/index.js': 'console.log(1);\n' });
    expect(runProtect(dir).status).toBe('wired');
    put(dir, 'packages/jobs/index.js', EXPRESS);
    for (const [file, text] of Object.entries(extra)) put(dir, file, text);
    put(dir, 'server.js', FACTORY);
    for (const legacy of [false, true]) {
      if (legacy) rmSync(path.join(dir, '.patchstack-rules.json'));
      const before = tree(dir);
      expect(build(dir)).toEqual({ ...NOTHING, warnings: [expect.stringContaining('not connected')] });
      expect(tree(dir)).toEqual(before);
      expect(runVerify(dir).wired).toBe(false);
    }
  });

  it('is not called wired for the guard of a package', () => {
    quiet();
    const dir = root({ 'server.js': EXPRESS, 'packages/jobs/package.json': json({ name: 'jobs', type: 'module', dependencies: { express: '^5.0.0' } }), 'packages/jobs/index.js': 'console.log(1);\n' });
    runProtect(dir);
    put(dir, 'packages/jobs/index.js', EXPRESS);
    expect(runProtect(path.join(dir, 'packages/jobs')).status).toBe('wired');
    expect(build(dir)).toEqual(NOTHING);
    put(dir, 'server.js', FACTORY);
    expect(runVerify(dir).wired).toBe(false);
    expect(build(dir)).toEqual({ ...NOTHING, warnings: [expect.stringContaining('not connected')] });
  });

  it.each([[false], [true]])('whose app `protect` found in a package keeps being repaired there, unless that package opted out (record gone: %s)', (legacy) => {
    quiet();
    const dir = root({ 'packages/jobs/index.js': EXPRESS });
    put(dir, 'package.json', read(dir, 'package.json').replace('"start": "node server.js"', ''));
    expect(runProtect(dir)).toMatchObject({ status: 'wired', adapter: 'express' });
    expect(readGuardRecord(dir)).toEqual({ adapter: 'express', probes: [], member: 'packages/jobs' });
    expect(runVerify(dir).wired).toBe(true);
    if (legacy) rmSync(path.join(dir, '.patchstack-rules.json'));
    put(dir, 'packages/jobs/index.js', EXPRESS_AGAIN);
    put(dir, 'packages/jobs/.patchstackrc.json', json({ repairGuard: false }));
    const before = tree(dir);
    expect(build(dir)).toEqual(NOTHING);
    const text = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([file, value]) => [file, value.split('\0')[0]]));
    expect(text(tree(dir))).toEqual(text(before));
    rmSync(path.join(dir, 'packages/jobs/.patchstackrc.json'));
    expect(build(dir)).toEqual({ ...NOTHING, repaired: ['packages/jobs/index.js'] });
    expect(runVerify(dir).wired).toBe(true);
  });
});

describe('an app with the guard 0.6.5 wrote', () => {
  // The digests of the two templates as 0.6.5 published them.
  const GENERIC = { template: 'generic-guard.ts', now: 'string>, body: body ?? null }', before: 'string>, body }', digest: '73b79ce977832e0e4b9c13ba4f202c29fa627ffe3c82636b7790fd88ea8e4b52' };
  const NUXT = { template: 'nuxt-middleware.ts', now: 'body: body ?? null }', before: 'body: body ?? undefined }', digest: 'ef7e216716852b4ec38efc3ccbf9598176335f1b0e3ec03cac11f2e83e914968' };
  const hono = {
    'package.json': json({ name: 'a', type: 'module', dependencies: { hono: '^4.0.0' } }), 'tsconfig.json': '{ "compilerOptions": { "module": "esnext", "moduleResolution": "bundler", "resolveJsonModule": true } }\n',
    'src/index.ts': "import { serve } from '@hono/node-server';\nimport { Hono } from 'hono';\nimport { protectFetch } from './patchstack/guard';\nconst app = new Hono();\nserve({ fetch: protectFetch(app.fetch) });\n",
  };
  it.each([
    ['generic, wired by hand', hono, 'src/patchstack/guard.ts', GENERIC],
    ['NestJS', STACKS.nestjs!.files, 'src/patchstack/guard.ts', GENERIC],
    ['Nuxt', STACKS.nuxt!.files, 'server/middleware/patchstack.ts', NUXT],
  ])('%s: passes the check, is left alone by install and build, and is upgraded by protect', (_name, files, guard, { template, now, before, digest }) => {
    quiet();
    const current = readFileSync(path.resolve(import.meta.dirname, '../../src/protect/templates', template), 'utf8');
    // It also passed a Koa request on as it was, and no host arguments to the screen of a Fetch request.
    const published = current.replace(now, before)
      .replace('fetchGuard()(request, ...rest)', 'fetchGuard()(request)')
      .replace('  req: { method?: string; url?: string };\n  res: object;\n', '  req: unknown;\n')
      .replace(/ {2}\/\/ The rest of the request runs as a probe request:[^\n]*\n[^\n]*ctx\.res\);\n/, '  return next();\n');
    expect(createHash('sha256').update(published).digest('hex')).toBe(digest);
    const dir = project(files);
    runProtect(dir);
    expect(read(dir, guard)).toBe(current);
    put(dir, guard, published);
    put(dir, '.patchstack-rules.json', json({ rules: JSON.parse(read(dir, '.patchstack-rules.json')).rules }));
    const asPublished = tree(dir);
    expect(runVerify(dir).wired).toBe(true);
    expect(install(dir)).toEqual(NOTHING);
    expect(build(dir)).toEqual(NOTHING);
    expect(tree(dir)).toEqual(asPublished);
    // Any other change to it is still for a person to look at.
    put(dir, guard, published.replace('protection.fetchGuard()', 'protection.other()'));
    expect(runVerify(dir).wired).toBe(false);
    put(dir, guard, published);
    runProtect(dir);
    expect(read(dir, guard)).toBe(current);
    expect(runVerify(dir).wired).toBe(true);
  });

  it.each([
    ['generic-guard.js', 'd84e33466a4ea2e2d2db6e98a2e035f445397b745a2f7dc1a92f64855f6da463'],
    ['generic-guard.cjs', 'c5fdc3e1e4626a8283251064b1d924a3af507c7dd017afeeab6f2cf176cd54a9'],
  ])('%s is verified as it is', (template, digest) => {
    const current = readFileSync(path.resolve(import.meta.dirname, '../../src/protect/templates', template), 'utf8');
    const published = current.replace('fetchGuard()(request, ...rest)', 'fetchGuard()(request)').replace(/ {2}\/\/ The rest of the request runs as a probe request:[^\n]*\n[^\n]*ctx\.res\);\n/, '  return next();\n');
    expect(createHash('sha256').update(published).digest('hex')).toBe(digest);
    const dir = project({ [template]: published });
    expect(matchesGuardTemplate(dir, template, template)).toBe(true);
    put(dir, template, published.replace('protection.fetchGuard()', 'protection.other()'));
    expect(matchesGuardTemplate(dir, template, template)).toBe(false);
  });
});

describe('trackChanges', () => {
  it('takes back every write, but not over a change made since', () => {
    const dir = project({ 'a.txt': 'a', 'b.txt': 'b' });
    const changes = trackChanges(() => {
      writeProjectFileSync(dir, 'a.txt', 'a2');
      writeProjectFileSync(dir, 'b.txt', 'b2');
      writeProjectFileSync(dir, 'new.txt', 'new');
    });
    expect(changes.files.map((file) => path.basename(file))).toEqual(['a.txt', 'b.txt', 'new.txt']);
    put(dir, 'b.txt', 'mine');
    changes.undo();
    expect([read(dir, 'a.txt'), read(dir, 'b.txt'), existsSync(path.join(dir, 'new.txt'))]).toEqual(['a', 'mine', false]);
    expect(() => trackChanges(() => {
      writeProjectFileSync(dir, 'a.txt', 'a3');
      throw new Error('stopped');
    })).toThrow('stopped');
    expect(read(dir, 'a.txt')).toBe('a');
  });
});

describe('which step checks the guard', () => {
  const at = (scripts: Record<string, string>) => project({ 'package.json': json({ name: 'a', scripts }) });
  const env = (event: string | undefined, agent = 'npm/11.0.0 node/v24.0.0') => ({ npm_lifecycle_event: event, npm_config_user_agent: agent }) as NodeJS.ProcessEnv;
  const PROBES = 'patchstack-connect probes restore --best-effort && node build.mjs && patchstack-connect probes instrument --best-effort';

  it('the scan, else the first probes step, once a script', () => {
    const dir = at({ build: PROBES });
    expect(checksGuard('probes', 'restore', env('build'), dir)).toBe(true);
    expect(checksGuard('probes', 'instrument', env('build'), dir)).toBe(false);
    expect(checksGuard('probes', 'verify', env('build'), dir)).toBe(false);

    const both = at({ prebuild: 'patchstack-connect scan', build: PROBES });
    expect(checksGuard('scan', undefined, env('prebuild'), both)).toBe(true);
    expect(checksGuard('probes', 'restore', env('build'), both)).toBe(false);
    // pnpm runs no prebuild, so there the build's own step is the first.
    expect(checksGuard('probes', 'restore', env('build', 'pnpm/10.0.0 npm/? node/v24.0.0'), both)).toBe(true);

    const onInstall = at({ postinstall: 'patchstack-connect probes instrument --best-effort' });
    expect(checksGuard('probes', 'instrument', env('postinstall'), onInstall)).toBe(true);
  });

  it('never a command run directly, nor a step after the bundler', () => {
    const dir = at({ build: PROBES });
    expect(checksGuard('scan', undefined, {}, dir)).toBe(false);
    expect(checksGuard('scan', undefined, env('npx'), dir)).toBe(false);
    expect(checksGuard('probes', 'instrument', {}, dir)).toBe(false);
    expect(checksGuard('map', undefined, env('build'), dir)).toBe(false);
    expect(checksGuard('mark-build', undefined, env('postbuild'), dir)).toBe(false);
  });
});

describe.skipIf(!existsSync(cli))('the build log', () => {
  it('names the file put back in one line, then says nothing', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    put(dir, 'server.js', EXPRESS_AGAIN);
    const run = (event?: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, npm_config_user_agent: 'npm/11.0.0' };
      delete env.npm_lifecycle_event;
      if (event !== undefined) env.npm_lifecycle_event = event;
      const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'probes', 'restore', '--best-effort'], { cwd: dir, encoding: 'utf8', env });
      return { status, lines: `${stdout}${stderr}`.split('\n').filter((line) => line.includes('protection was missing') || line.includes('not connected')) };
    };
    expect(run()).toEqual({ status: 0, lines: [] });
    expect(read(dir, 'server.js')).toBe(EXPRESS_AGAIN);
    expect(run('build')).toEqual({ status: 0, lines: [expect.stringMatching(/is now connected in server\.js\..*protect --remove` or set "repairGuard": false in \.patchstackrc\.json\./)] });
    expect(run('build')).toEqual({ status: 0, lines: [] });
  });

  it('says once that the guard is connected and that a route above it is not covered', () => {
    quiet();
    const dir = expressApp();
    runProtect(dir);
    put(dir, 'server.js', EXPRESS.replace('app.use(', "app.get('/health', (req, res) => res.send('ok'));\napp.use("));
    const run = () => {
      const { stdout, stderr } = spawnSync(process.execPath, [cli, 'probes', 'restore', '--best-effort'], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, npm_config_user_agent: 'npm/11.0.0', npm_lifecycle_event: 'build' },
      });
      return `${stdout}${stderr}`.split('\n').filter((line) => line.startsWith('patchstack: '));
    };
    expect(run()).toEqual([expect.stringMatching(/is now connected in server\.js; routes registered above the guard in server\.js are not covered\./)]);
    expect(run()).toEqual([expect.stringMatching(/^patchstack: routes registered above the guard in server\.js are not covered\./)]);
  });

  it('says that an app without a server still has our lines, and how to take them out', () => {
    quiet();
    const dir = project(STACKS['react-router']!.files);
    runProtect(dir);
    put(dir, 'react-router.config.ts', 'export default { ssr: false };\n');
    const { status, stderr } = spawnSync(process.execPath, [cli, 'probes', 'restore', '--best-effort'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, npm_config_user_agent: 'npm/11.0.0', npm_lifecycle_event: 'build' },
    });
    expect(status).toBe(0);
    expect(stderr.split('\n').filter((line) => line.includes('without a server'))).toEqual([
      "patchstack: this app now builds without a server (ssr: false (react-router.config.ts)), and Patchstack's lines in app/root.tsx can break this build. Run `npx @patchstack/connect protect --remove` to take them out.",
    ]);
  });
});
