import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fixturesRoot, scratchDir } from './helpers.js';
import { runProtect } from '../../src/protect/install/index.js';

// A Next.js app as many hosts deploy it: wired with `protect --probes`, built with its own build script,
// and started with `next start` or the standalone `server.js`, with no NODE_OPTIONS and no preload.
// Probe rules ride in the guard's rules file, as a delivered bundle would carry them. A probe blocks with
// 403 inside Next.js itself, and in a dependency called from a server component, an App Router route,
// a Pages API route and a server action. Needs PS_TEST_NEXT_MODULES: a node_modules folder with Next.js 16,
// React, and this package installed from a pack of this tree (copied, not linked, as Next.js requires).
const modules = process.env.PS_TEST_NEXT_MODULES;
const why = !modules
  ? 'set PS_TEST_NEXT_MODULES to a node_modules folder with next 16 and this package'
  : !existsSync(join(modules, 'next')) || !existsSync(join(modules, '@patchstack', 'connect', 'dist', 'probes-next-server.js'))
    ? 'PS_TEST_NEXT_MODULES lacks next or a current @patchstack/connect'
    : null;

const rules = [
  { id: 'LIB', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' },
  {
    id: 'NEXT',
    kind: 'probe',
    // `#2`: Next.js's CommonJS output first defines an export getter of the same name.
    probe: { package: 'next', versions: '>= 13.0.0', file: 'dist/server/lib/server-ipc/utils.js', function: 'filterInternalHeaders#2' },
    check: { on: 'arg:0.x-patchstack-test', type: 'present' },
    action: 'block',
    mode: 'block',
  },
];

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

function environment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' };
  delete env.NODE_OPTIONS;
  // The test runner's own; `next` sets one.
  delete env.NODE_ENV;
  return env;
}

async function start(args: string[], cwd: string, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, args, { cwd, env: { ...environment(), PORT: String(port), HOSTNAME: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (c) => (output += c));
  child.stderr!.on('data', (c) => (output += c));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/_not-found`);
      // The guard's first rules load runs beside the first requests.
      await new Promise((r) => setTimeout(r, 1000));
      return child;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  child.kill('SIGTERM');
  throw new Error(`server did not answer: ${output.slice(-2000)}`);
}

async function checks(port: number) {
  const base = `http://127.0.0.1:${port}`;
  const status = async (path: string, init?: RequestInit) => (await fetch(`${base}${path}`, init)).status;
  expect({ page: await status('/?q=ok'), route: await status('/api/echo?q=ok'), pages: await status('/api/legacy?q=ok') }).toEqual({ page: 200, route: 200, pages: 200 });
  expect({
    page: await status('/?q=too-long'),
    route: await status('/api/echo?q=too-long'),
    pages: await status('/api/legacy?q=too-long'),
    internal: await status('/api/echo', { headers: { 'x-patchstack-test': '1' } }),
  }).toEqual({ page: 403, route: 403, pages: 403, internal: 403 });
  const html = await (await fetch(`${base}/act`)).text();
  const action = /name="(\$ACTION_ID_[0-9a-f]+)"/.exec(html)?.[1];
  expect(action).toBeTruthy();
  const post = (q: string) => {
    const form = new FormData();
    form.set(action!, '');
    form.set('q', q);
    return status('/act', { method: 'POST', body: form });
  };
  expect({ ok: await post('ok'), blocked: await post('too-long') }).toEqual({ ok: 200, blocked: 403 });
  expect(await status('/?q=ok')).toBe(200);
}

describe.skipIf(why !== null)(why ? `a Next.js app deployed without a preload (skipped: ${why})` : 'a Next.js app deployed without a preload', () => {
  const scratch = scratchDir('next-deploy');
  const app = join(scratch.dir, 'app');
  const children: ChildProcess[] = [];

  beforeAll(() => {
    cpSync(join(fixturesRoot, 'next-deploy'), app, { recursive: true, filter: (from) => !from.endsWith('README.md') });
    // A copy-on-write clone where the file system has one: Next.js refuses a linked node_modules.
    execFileSync('cp', [process.platform === 'darwin' ? '-Rc' : '-R', modules!, join(app, 'node_modules')]);
    cpSync(join(app, 'lib'), join(app, 'node_modules', 'lib'), { recursive: true });
    runProtect(app, { probes: true });
    const file = join(app, 'patchstack.rules.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), probes: rules }));
    execFileSync('npm', ['run', 'build'], { cwd: app, env: environment(), stdio: 'pipe' });
  }, 300_000);

  afterAll(() => {
    for (const child of children) if (child.pid) child.kill('SIGTERM');
    scratch.remove();
  });

  it('wires the build script, the config and instrumentation.ts', () => {
    expect(JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).scripts.build).toBe('patchstack-connect probes instrument --include "*,profile:advisories,profile:nextjs,profile:next-externals" --best-effort && next build');
    expect(readFileSync(join(app, 'instrumentation.ts'), 'utf8')).toContain('installNodeServerSeam()');
    expect(readFileSync(join(app, 'node_modules', 'next', 'dist', 'server', 'base-server.js'), 'utf8')).toContain('__patchstack_probes');
  });

  it('blocks with 403 under next start', async () => {
    const port = await freePort();
    children.push(await start([join(app, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(port), '-H', '127.0.0.1'], app, port));
    await checks(port);
  }, 120_000);

  it('blocks with 403 from the standalone server, whose traced files carry the probes', async () => {
    const standalone = join(app, '.next', 'standalone');
    expect(readFileSync(join(standalone, 'node_modules', 'next', 'dist', 'server', 'lib', 'server-ipc', 'utils.js'), 'utf8')).toContain('__patchstack_probes');
    const runtimes = join(standalone, 'node_modules', 'next', 'dist', 'compiled', 'next-server');
    expect(readdirSync(runtimes).filter((f) => f.endsWith('.prod.js')).every((f) => readFileSync(join(runtimes, f), 'utf8').includes('__patchstack_probes'))).toBe(true);
    // Browser bundles get the originals back from the config wrapper.
    const statics = join(app, '.next', 'static', 'chunks');
    expect(readdirSync(statics).filter((f) => f.endsWith('.js') && readFileSync(join(statics, f), 'utf8').includes('__patchstack_probes'))).toEqual([]);
    const port = await freePort();
    children.push(await start([join(standalone, 'server.js')], standalone, port));
    await checks(port);
  }, 120_000);

  it('blocks with 403 where a host calls the compiled entries itself, from the first request of a process', () => {
    // No HTTP server: a function of a hosting platform loads one entry and calls its handler.
    const script = `
      const { IncomingMessage, ServerResponse } = require('node:http');
      require('next/dist/server/node-environment');
      const { handler } = require('./.next/server/' + process.argv[1] + '.js');
      const call = async (q) => {
        const req = Object.assign(new IncomingMessage(null), { url: process.argv[2] + '?q=' + q, method: 'GET', headers: { host: 'app.example' } });
        req.push(null);
        const res = new ServerResponse(req);
        res.write = () => true;
        const ended = new Promise((resolve) => { const end = res.end; res.end = function (...args) { resolve(); return end.apply(this, args); }; });
        await Promise.race([ended, Promise.resolve(handler(req, res, { waitUntil() {} })).catch(() => {})]);
        return res.statusCode;
      };
      (async () => { const out = []; for (const q of ['too-long', 'ok', 'too-long']) out.push(await call(q)); console.log('STATUS ' + out); process.exit(0); })();`;
    const env = { ...environment(), NODE_ENV: 'production', VERCEL: '1' };
    const statuses = Object.fromEntries([['app/page', '/'], ['app/api/echo/route', '/api/echo'], ['pages/api/legacy', '/api/legacy']].map(([entry, path]) => {
      const output = execFileSync(process.execPath, ['-e', script, entry!, path!], { cwd: join(app, '.next', 'standalone'), env, encoding: 'utf8' });
      return [path, /STATUS (.*)/.exec(output)?.[1]];
    }));
    expect(statuses).toEqual({ '/': '403,200,403', '/api/echo': '403,200,403', '/api/legacy': '403,200,403' });
  }, 120_000);
});

describe.skipIf(why !== null)('static route handlers in a real build', () => {
  const scratch = scratchDir('next-static');
  const app = join(scratch.dir, 'app');
  afterAll(() => scratch.remove());

  it('stay static, and the build passes, once protect has run', () => {
    cpSync(join(fixturesRoot, 'next-deploy'), app, { recursive: true, filter: (from) => !from.endsWith('README.md') });
    execFileSync('cp', [process.platform === 'darwin' ? '-Rc' : '-R', modules!, join(app, 'node_modules')]);
    cpSync(join(app, 'lib'), join(app, 'node_modules', 'lib'), { recursive: true });
    const body = (async: boolean) => `export ${async ? 'async ' : ''}function GET() { return Response.json({ at: Date.now() }); }\n`;
    const routes: Record<string, string> = {
      forced: `export const dynamic = 'force-static';\n${body(true)}`,
      error: `export const dynamic = 'error';\n${body(false)}`,
      kept: `export const revalidate = 60;\n${body(false)}`,
      mixed: `export const dynamic = 'force-static';\nexport async function POST(request) { return Response.json(await request.json()); }\n`,
      live: `export async function GET(request) { return new Response(request.url); }\n`,
    };
    for (const [name, source] of Object.entries(routes)) {
      mkdirSync(join(app, 'app', name), { recursive: true });
      writeFileSync(join(app, 'app', name, 'route.js'), source);
    }
    runProtect(app, { probes: true });
    execFileSync('npm', ['run', 'build'], { cwd: app, env: environment(), stdio: 'pipe' });
    const prerendered = Object.keys(JSON.parse(readFileSync(join(app, '.next', 'prerender-manifest.json'), 'utf8')).routes);
    expect(prerendered).toEqual(expect.arrayContaining(['/forced', '/error', '/kept']));
    expect(readFileSync(join(app, 'app', 'mixed', 'route.js'), 'utf8')).toBe(routes.mixed);
    expect(readFileSync(join(app, 'app', 'live', 'route.js'), 'utf8')).toContain('psProtection');
  }, 300_000);
});
