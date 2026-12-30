import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runProtect, runVerify } from '../../src/protect/install/index.js';
import { unwireProbes } from '../../src/protect/install/probes.js';
import { removeProtection } from '../../src/protect/install/remove.js';
import { writeBundledRules } from '../../src/bundled-rules.js';
import { applyBuildStamp, applyManifestChecksum } from '../../src/build-stamp.js';
import { wireBuildScripts, wireDevelopmentScript } from '../../src/setup.js';

// `protect --remove` takes out what `protect` put in: the tree afterwards is the tree before, byte for byte.

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const typescriptDir = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));

function project(files: Record<string, string>, { typescript = false } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-protect-remove-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  if (typescript) {
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    symlinkSync(typescriptDir, join(dir, 'node_modules', 'typescript'), 'dir');
  }
  return dir;
}

/** Every file outside node_modules, with its content: what `git status` would compare. */
function tree(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.name === 'node_modules') continue;
    if (entry.isDirectory()) Object.assign(out, tree(dir, child));
    else out[child] = readFileSync(join(dir, child), 'utf8');
  }
  return out;
}

function quiet(): void {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

function remove(dir: string) {
  unwireProbes(dir);
  return removeProtection(dir);
}

describe('protect --remove', () => {
  it('gives an Express app back as it was, the line after the guard included', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'api', dependencies: { express: '^5.0.0' }, scripts: { start: 'node server.js' } }, null, 2)}\n`,
      'server.js': [
        "const express = require('express');",
        '',
        'const app = express();',
        'app.use(express.json());',
        '',
        "app.get('/todos', (req, res) => res.json([]));",
        "app.post('/todos', (req, res) => res.status(201).json(req.body));",
        '',
        'app.listen(3000);',
        '',
      ].join('\n'),
    });
    const before = tree(dir);
    const result = runProtect(dir, { probes: true });
    expect(result.status).toBe('wired');
    expect(readFileSync(join(dir, 'server.js'), 'utf8')).toContain('#region patchstack');
    const removal = remove(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('gives a fastify-cli app (a plugin entry) back as it was', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'api', dependencies: { fastify: '^5.0.0', 'fastify-cli': '^7.0.0' }, scripts: { start: 'fastify start -l info app.js' } }, null, 2)}\n`,
      'app.js': [
        "'use strict'",
        '',
        "const path = require('node:path')",
        '',
        'module.exports = async function (fastify, opts) {',
        '  // Place here your custom code!',
        "  fastify.get('/', async () => ({ root: true }))",
        '}',
        '',
        'module.exports.options = {}',
        '',
      ].join('\n'),
    }, { typescript: true });
    const before = tree(dir);
    const result = runProtect(dir, { probes: true });
    expect(result.status).toBe('wired');
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain('  fastify.register(patchstackFastify);');
    const removal = remove(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('gives a Next.js App Router app back as it was, route handlers and the proxy it added included', () => {
    quiet();
    const route = [
      "import { NextResponse } from 'next/server';",
      "import { z } from 'zod';",
      '',
      'const Note = z.object({ title: z.string() });',
      '',
      'export async function GET() {',
      "  return NextResponse.json([{ title: 'first' }]);",
      '}',
      '',
      'export async function POST(request: Request) {',
      '  const body = await request.json();',
      '  const parsed = Note.safeParse(body);',
      '  if (!parsed.success) {',
      "    return NextResponse.json({ error: 'invalid' }, { status: 400 });",
      '  }',
      '  return NextResponse.json(parsed.data, { status: 201 });',
      '}',
      '',
    ].join('\n');
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'web', dependencies: { next: '16.0.0', react: '19.0.0', zod: '^3.0.0' }, scripts: { build: 'next build', start: 'next start' } }, null, 2)}\n`,
      'next.config.ts': 'const nextConfig = {};\n\nexport default nextConfig;\n',
      'tsconfig.json': '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n',
      'src/app/page.tsx': 'export default function Page() {\n  return <main>Notes</main>;\n}\n',
      'src/app/api/notes/route.ts': route,
    });
    const before = tree(dir);
    runProtect(dir, { probes: true });
    const wired = readFileSync(join(dir, 'src/app/api/notes/route.ts'), 'utf8');
    expect(wired).toContain('screenPatchstackResponse(');
    expect(existsSync(join(dir, 'src/proxy.ts'))).toBe(true);
    const removal = remove(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  const nextApp = (routes: Record<string, string>) => project({
    'package.json': `${JSON.stringify({ name: 'web', dependencies: { next: '16.0.0', react: '19.0.0' } }, null, 2)}\n`,
    'tsconfig.json': '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n',
    'src/app/page.tsx': 'export default function Page() {\n  return <main />;\n}\n',
    ...routes,
  }, { typescript: true });
  const handler = "import { NextResponse } from 'next/server';\n\nexport async function GET() {\n  return NextResponse.json({ ok: true });\n}\n";

  it('takes the wiring out of Next.js routes deep down, and in a folder named build', () => {
    quiet();
    const dir = nextApp({ 'src/app/(shop)/api/v1/members/[id]/route.ts': handler, 'src/app/api/build/route.ts': handler });
    const before = tree(dir);
    runProtect(dir, { probes: false });
    for (const route of ['src/app/(shop)/api/v1/members/[id]/route.ts', 'src/app/api/build/route.ts']) {
      expect(readFileSync(join(dir, route), 'utf8')).toContain('patchstack.next');
    }
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('keeps the Next.js helper while a route still imports it', () => {
    quiet();
    const dir = nextApp({ 'src/app/api/a/route.ts': handler, 'src/app/api/b/route.ts': handler });
    runProtect(dir, { probes: false });
    const route = join(dir, 'src/app/api/a/route.ts');
    // The app's own code now uses what the wiring passes the handler.
    writeFileSync(route, readFileSync(route, 'utf8').replace(/(\n\s*)(return [^\n]*NextResponse\.json\(\{ ok: true \}\))/, '$1console.log(psRequest.url);$1$2'));
    expect(readFileSync(route, 'utf8')).toContain('console.log(psRequest.url);');
    const removal = removeProtection(dir);
    const helper = ['src/patchstack.next.ts', 'patchstack.next.ts'].find((file) => existsSync(join(dir, file)));
    expect(helper).toBeDefined();
    expect(removal.manual).toEqual([
      expect.stringContaining('src/app/api/a/route.ts: take out the Patchstack wiring by hand'),
      expect.stringContaining(`${helper}: left in place while src/app/api/a/route.ts still imports it`),
    ]);
    expect(readFileSync(join(dir, 'src/app/api/b/route.ts'), 'utf8')).toBe(handler);
  });

  it('takes the guard out of middleware the app already had, its matcher and its sync handler as they were', () => {
    quiet();
    const middleware = [
      "import { NextResponse } from 'next/server';",
      '',
      'export function middleware(request: Request) {',
      "  if (new URL(request.url).pathname === '/old') return NextResponse.redirect(new URL('/new', request.url));",
      '  return NextResponse.next();',
      '}',
      '',
      "export const config = { matcher: ['/old', '/api/:path*'] };",
      '',
    ].join('\n');
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'web', dependencies: { next: '15.3.0', react: '19.0.0' } }, null, 2)}\n`,
      'middleware.ts': middleware,
      'app/page.tsx': 'export default function Page() {\n  return <main />;\n}\n',
    });
    const before = tree(dir);
    runProtect(dir, { probes: false });
    expect(readFileSync(join(dir, 'middleware.ts'), 'utf8')).toContain('#region patchstack-next-composed');
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it.each([
    ['an await of its own keeps it async', '  await Promise.resolve();', 'export async function middleware(request: Request) {'],
    ['an await in a function nested in it does not', '  const later = async () => { await Promise.resolve(); };', 'export function middleware(request: Request) {'],
  ])('restores a sync middleware handler protect made async: %s', (_name, added, signature) => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'web', dependencies: { next: '15.3.0', react: '19.0.0' } }, null, 2)}\n`,
      'middleware.ts': [
        "import { NextResponse } from 'next/server';",
        '',
        'export function middleware(request: Request) {',
        '  return NextResponse.next();',
        '}',
        '',
        "export const config = { matcher: ['/api/:path*'] };",
        '',
      ].join('\n'),
    });
    runProtect(dir, { probes: false });
    const file = join(dir, 'middleware.ts');
    const wired = readFileSync(file, 'utf8');
    expect(wired).toContain('export async function middleware(');
    // Added since, in the handler's own body.
    writeFileSync(file, wired.replace('  return forwardPatchstackScreened(await (NextResponse.next())', `${added}\n$&`));
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    const restored = readFileSync(file, 'utf8');
    expect(restored).toContain(`${signature}\n${added}\n  return NextResponse.next();`);
    expect(restored).not.toContain('patchstack');
  });

  it('gives a React Router app back as it was: the root import and the middleware flag in its config', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'app', dependencies: { 'react-router': '^7.18.0', '@react-router/node': '^7.18.0' }, devDependencies: { '@react-router/dev': '^7.18.0' } }, null, 2)}\n`,
      'react-router.config.ts': 'import type { Config } from "@react-router/dev/config";\n\nexport default {\n  ssr: true,\n} satisfies Config;\n',
      'app/root.tsx': 'import { Outlet } from "react-router";\n\nexport default function Root() {\n  return <Outlet />;\n}\n',
    }, { typescript: true });
    const before = tree(dir);
    runProtect(dir, { probes: false });
    expect(readFileSync(join(dir, 'react-router.config.ts'), 'utf8')).toContain('v8_middleware: true');
    expect(readFileSync(join(dir, 'app/root.tsx'), 'utf8')).toContain('patchstackRootMiddleware');
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('gives a TanStack Start app back as it was: the server entry protect created goes', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'app', type: 'module', dependencies: { '@tanstack/react-start': '^1.168.0' } }, null, 2)}\n`,
      'node_modules/@tanstack/react-start/package.json': JSON.stringify({ name: '@tanstack/react-start', exports: { './package.json': './package.json', './server-entry': { import: './server.js' } } }),
    }, { typescript: true });
    const before = tree(dir);
    expect(runProtect(dir, { probes: false }).status).toBe('wired');
    expect(existsSync(join(dir, 'src/server.ts'))).toBe(true);
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('unwraps a TanStack Start server entry the app had', () => {
    quiet();
    const entry = "import handler, { createServerEntry } from '@tanstack/react-start/server-entry';\nimport { withErrors } from './errors';\n\nexport default createServerEntry({ fetch: withErrors(handler.fetch.bind(handler)) });\n";
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'app', type: 'module', dependencies: { '@tanstack/react-start': '^1.168.0' } }, null, 2)}\n`,
      'node_modules/@tanstack/react-start/package.json': JSON.stringify({ name: '@tanstack/react-start', exports: { './package.json': './package.json', './server-entry': { import: './server.js' } } }),
      'src/server.ts': entry,
    }, { typescript: true });
    const before = tree(dir);
    expect(runProtect(dir, { probes: false }).status).toBe('wired');
    expect(readFileSync(join(dir, 'src/server.ts'), 'utf8')).toContain('protectFetch(withErrors(');
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  describe('vinext on a Cloudflare Worker', () => {
    const manifest = (deps: Record<string, string>) => `${JSON.stringify({ name: 'site', type: 'module', scripts: { dev: 'vinext dev', build: 'vinext build' }, dependencies: deps, devDependencies: { vinext: '1.1.0', vite: '^8.0.0', '@cloudflare/vite-plugin': '^1.0.0', wrangler: '^4.0.0' } }, null, 2)}\n`;

    it('wraps the Worker entry the config names, not as Next.js, and gives it back', () => {
      quiet();
      const worker = [
        'import handler from "vinext/server/app-router-entry";',
        '',
        'const worker = {',
        '  async fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> {',
        '    return handler.fetch(request, env, ctx);',
        '  },',
        '};',
        '',
        'export default worker;',
        '',
      ].join('\n');
      const dir = project({
        'package.json': manifest({ next: '16.2.6', react: '^19.0.0' }),
        'next.config.ts': 'export default {};\n',
        'vite.config.ts': 'import vinext from "vinext";\nimport { cloudflare } from "@cloudflare/vite-plugin";\nimport { defineConfig } from "vite";\nexport default defineConfig({ plugins: [vinext(), cloudflare({ config: { main: "./worker/index.ts" } })] });\n',
        'worker/index.ts': worker,
        'app/page.tsx': 'export default function Page() { return null; }\n',
      }, { typescript: true });
      const before = tree(dir);
      expect(runProtect(dir, { probes: false })).toMatchObject({ status: 'wired', adapter: 'vinext' });
      const wired = readFileSync(join(dir, 'worker/index.ts'), 'utf8');
      expect(wired).toContain('export default patchstackWorker(worker);');
      expect(wired).toContain('import { protectFetch } from "../patchstack/guard";');
      expect(existsSync(join(dir, 'patchstack/guard.ts'))).toBe(true);
      // Next.js builds nothing here: its config and proxy are left alone.
      expect(readFileSync(join(dir, 'next.config.ts'), 'utf8')).toBe('export default {};\n');
      expect(existsSync(join(dir, 'proxy.ts'))).toBe(false);
      expect(runVerify(dir).wired).toBe(true);
      runProtect(dir, { probes: false });
      expect(readFileSync(join(dir, 'worker/index.ts'), 'utf8')).toBe(wired);
      expect(removeProtection(dir).manual).toEqual([]);
      expect(tree(dir)).toEqual(before);
    });

    it('puts an entry in front of vinext\'s own handler, adds the build plugin to a config function, and gives both back', () => {
      quiet();
      const config = [
        "import vinext from 'vinext';",
        "import { defineConfig } from 'vite';",
        '',
        'export default defineConfig(async () => {',
        "  const { cloudflare } = await import('@cloudflare/vite-plugin');",
        '  return {',
        "    plugins: [vinext(), cloudflare({ config: { main: 'vinext/server/fetch-handler' } })],",
        '  };',
        '});',
        '',
      ].join('\n');
      const dir = project({
        'package.json': manifest({ react: '^19.0.0' }),
        'vite.config.ts': config,
        'app/page.tsx': 'export default function Page() { return null; }\n',
      }, { typescript: true });
      const before = tree(dir);
      expect(runProtect(dir, { probes: true })).toMatchObject({ status: 'wired', adapter: 'vinext' });
      const entry = readFileSync(join(dir, 'worker/index.ts'), 'utf8');
      expect(entry).toContain('import handler from "vinext/server/fetch-handler";');
      expect(entry).toContain('export * from "vinext/server/fetch-handler";');
      expect(entry).toContain('fetch: protectFetch(handler.fetch.bind(handler))');
      const wiredConfig = readFileSync(join(dir, 'vite.config.ts'), 'utf8');
      expect(wiredConfig).toContain("main: './worker/index.ts'");
      expect(wiredConfig).toContain('patchstackProbes()');
      expect(runVerify(dir).wired).toBe(true);
      expect(remove(dir).manual).toEqual([]);
      expect(tree(dir)).toEqual(before);
    });
  });

  it('wires a TanStack Start app whose Worker entry is the platform\'s through src/start.js, and gives it back', () => {
    quiet();
    const start = [
      'import { createStart } from "@tanstack/react-start";',
      'import { errorCaptureFunctionMiddleware, errorCaptureRequestMiddleware } from "@/lib/error-capture";',
      'import { appMiddleware } from "@/lib/app";',
      '',
      'export const startInstance = createStart(() => ({',
      '  requestMiddleware: [errorCaptureRequestMiddleware, appMiddleware],',
      '  functionMiddleware: [errorCaptureFunctionMiddleware],',
      '}));',
      '',
    ].join('\n');
    const server = 'import { createStartHandler, defaultStreamHandler } from "@tanstack/react-start/server";\nexport default { fetch: createStartHandler(defaultStreamHandler) };\n';
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'app', type: 'module', dependencies: { '@tanstack/react-start': '^1.168.0' }, devDependencies: { '@cloudflare/vite-plugin': '^1', wrangler: '^4' } }, null, 2)}\n`,
      'wrangler.jsonc': '{ "name": "app", "main": "src/server.js", "compatibility_flags": ["nodejs_compat"] }\n',
      'src/server.js': server,
      'src/start.js': start,
    }, { typescript: true });
    const before = tree(dir);
    expect(runProtect(dir, { probes: false })).toMatchObject({ status: 'wired', adapter: 'tanstack-start-middleware' });
    const wired = readFileSync(join(dir, 'src/start.js'), 'utf8');
    expect(wired).toContain('requestMiddleware: [errorCaptureRequestMiddleware, patchstackGuard, appMiddleware]');
    expect(wired).toContain('import { protectFetch } from "./patchstack/guard";');
    // The platform's entry is left as it is.
    expect(readFileSync(join(dir, 'src/server.js'), 'utf8')).toBe(server);
    expect(runVerify(dir).wired).toBe(true);
    // A second run changes nothing.
    runProtect(dir, { probes: false });
    expect(readFileSync(join(dir, 'src/start.js'), 'utf8')).toBe(wired);
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  describe('TanStack Start deployed as a Cloudflare Worker', () => {
    const VITE = 'import { defineConfig } from "vite";\nimport { cloudflare } from "@cloudflare/vite-plugin";\nimport { tanstackStart } from "@tanstack/react-start/plugin/vite";\nexport default defineConfig({ plugins: [cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart()] });\n';
    const WRANGLER = (main: string) => `{\n\t"name": "app",\n\t"main": "${main}",\n\t"compatibility_flags": ["nodejs_compat"]\n}\n`;
    const workerApp = (files: Record<string, string> = {}) => project({
      'package.json': `${JSON.stringify({ name: 'app', type: 'module', dependencies: { '@tanstack/react-start': '^1.168.0' } }, null, 2)}\n`,
      'node_modules/@tanstack/react-start/package.json': JSON.stringify({ name: '@tanstack/react-start', exports: { './package.json': './package.json', './server-entry': { import: './server.js' } } }),
      'vite.config.ts': VITE,
      'wrangler.jsonc': WRANGLER('@tanstack/react-start/server-entry'),
      ...files,
    }, { typescript: true });

    it('gives wrangler.jsonc back with the entry protect created', () => {
      quiet();
      const dir = workerApp();
      const before = tree(dir);
      expect(runProtect(dir, { probes: false }).status).toBe('wired');
      expect(readFileSync(join(dir, 'wrangler.jsonc'), 'utf8')).toBe(WRANGLER('./src/server.ts'));
      const removal = removeProtection(dir);
      expect(removal.manual).toEqual([]);
      expect(removal.changed).toContain('wrangler.jsonc');
      expect(tree(dir)).toEqual(before);
    });

    it('lists the `main` change where the server entry is the app\'s own', () => {
      quiet();
      const entry = "import handler, { createServerEntry } from '@tanstack/react-start/server-entry';\nimport { withErrors } from './errors';\n\nexport default createServerEntry({ fetch: withErrors(handler.fetch.bind(handler)) });\n";
      const dir = workerApp({ 'src/server.ts': entry });
      expect(runProtect(dir, { probes: false }).status).toBe('wired');
      expect(readFileSync(join(dir, 'wrangler.jsonc'), 'utf8')).toBe(WRANGLER('./src/server.ts'));
      const removal = removeProtection(dir);
      expect(readFileSync(join(dir, 'src/server.ts'), 'utf8')).toBe(entry);
      expect(readFileSync(join(dir, 'wrangler.jsonc'), 'utf8')).toBe(WRANGLER('./src/server.ts'));
      expect(removal.manual).toEqual(['wrangler.jsonc: `main` runs src/server.ts; protect set it there in place of `@tanstack/react-start/server-entry`: set it back if that was the Worker\'s entry before']);
    });
  });

  it('gives a Hono TypeScript app back as it was: tsconfig, the guard, and its compiled copy in dist', () => {
    quiet();
    const tsconfig = '{\n  "compilerOptions": {\n    "target": "ES2022",\n    "module": "NodeNext",\n    "strict": true,\n    "outDir": "dist",\n    "rootDir": "src"\n  }\n}\n';
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'links', type: 'module', dependencies: { hono: '^4.0.0', '@hono/node-server': '^1.0.0' }, devDependencies: { typescript: '^5.0.0' }, scripts: { build: 'tsc', start: 'node dist/index.js' } }, null, 2)}\n`,
      'tsconfig.json': tsconfig,
      'src/index.ts': "import { serve } from '@hono/node-server';\nimport { Hono } from 'hono';\n\nconst app = new Hono();\napp.get('/health', (c) => c.text('ok'));\n\nserve({ fetch: app.fetch, port: 3000 });\n",
      'dist/index.js': "// built\n",
    }, { typescript: true });
    const before = tree(dir);
    runProtect(dir, { probes: true });
    expect(readFileSync(join(dir, 'tsconfig.json'), 'utf8')).toContain('"resolveJsonModule": true');
    expect(existsSync(join(dir, 'src/patchstack/guard.ts'))).toBe(true);
    // What a build leaves: tsc copies the guard and its rules into dist and never deletes them.
    mkdirSync(join(dir, 'dist/patchstack'), { recursive: true });
    writeFileSync(join(dir, 'dist/patchstack/guard.js'), '// compiled guard\n');
    writeFileSync(join(dir, 'dist/patchstack/rules.json'), '{}\n');
    mkdirSync(join(dir, 'node_modules/.cache/patchstack-probes'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/.cache/patchstack-probes/turbopack-stub-1.mjs'), 'export {};\n');
    const removal = remove(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
    expect(existsSync(join(dir, 'node_modules/.cache/patchstack-probes'))).toBe(false);
  });

  it('finishes on a second run once the wiring a person added is taken out', () => {
    quiet();
    const index = "import { serve } from '@hono/node-server';\nimport { Hono } from 'hono';\n\nconst app = new Hono();\napp.get('/health', (c) => c.text('ok'));\n\nserve({ fetch: app.fetch, port: 3000 });\n";
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'links', type: 'module', dependencies: { hono: '^4.0.0', '@hono/node-server': '^1.0.0' }, scripts: { build: 'tsc' } }, null, 2)}\n`,
      'tsconfig.json': '{\n  "compilerOptions": {\n    "module": "NodeNext",\n    "strict": true\n  }\n}\n',
      'src/index.ts': index,
    }, { typescript: true });
    const before = tree(dir);
    runProtect(dir, { probes: false });
    // Wired by hand, as the plan protect printed says.
    writeFileSync(join(dir, 'src/index.ts'), `import { protectFetch } from "./patchstack/guard.js";\n${index.replace('fetch: app.fetch,', 'fetch: protectFetch(app.fetch.bind(app)),')}`);
    const first = removeProtection(dir);
    expect(first.manual).toEqual([
      expect.stringContaining('src/index.ts: still uses the guard'),
      expect.stringContaining('src/patchstack/guard.ts: left in place while src/index.ts still imports it'),
    ]);
    expect(existsSync(join(dir, 'src/patchstack/rules.json'))).toBe(true);
    // The person takes the wiring out, and runs it again.
    writeFileSync(join(dir, 'src/index.ts'), index);
    const second = removeProtection(dir);
    expect(second.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('takes out the script steps setup added, as setup wrote them', () => {
    quiet();
    const scripts = { dev: 'vite', build: 'tsc && vite build', start: 'node server.js' };
    const dir = express();
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'api', dependencies: { express: '^5.0.0' }, scripts }, null, 2)}\n`);
    const before = tree(dir);
    wireBuildScripts(dir, 'npm');
    expect(wireDevelopmentScript(dir).changed).toBe(true);
    const wired = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(Object.keys(wired).sort()).toEqual(['build', 'dependencies', 'dev', 'postbuild', 'postinstall', 'start']);
    runProtect(dir, { probes: false });
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('lists a setup script step that is not as setup wrote it', () => {
    quiet();
    const dir = express();
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'api', dependencies: { express: '^5.0.0' }, scripts: { build: 'vite build', prebuild: 'patchstack-connect scan --verbose && patchstack-connect map --upload', postbuild: 'patchstack-connect mark-build' } }, null, 2)}\n`);
    const removal = removeProtection(dir);
    const scripts = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts).toEqual({ build: 'vite build', prebuild: 'patchstack-connect scan --verbose' });
    // A line to do by hand: `protect --remove` exits 1.
    expect(removal.manual).toEqual(['package.json: the "prebuild" script still runs patchstack-connect, not as setup wrote it: take it out of "patchstack-connect scan --verbose"']);
  });

  it('leaves resolveJsonModule on once the app imports JSON of its own', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'links', type: 'module', dependencies: { hono: '^4.0.0', '@hono/node-server': '^1.0.0' } }, null, 2)}\n`,
      'tsconfig.json': '{\n  "compilerOptions": {\n    "module": "NodeNext",\n    "strict": true\n  }\n}\n',
      'src/index.ts': "import { serve } from '@hono/node-server';\nimport { Hono } from 'hono';\n\nconst app = new Hono();\napp.get('/health', (c) => c.text('ok'));\n\nserve({ fetch: app.fetch, port: 3000 });\n",
    }, { typescript: true });
    runProtect(dir, { probes: false });
    expect(readFileSync(join(dir, 'tsconfig.json'), 'utf8')).toContain('"resolveJsonModule": true');
    writeFileSync(join(dir, 'src/data.json'), '{ "a": 1 }\n');
    writeFileSync(join(dir, 'src/data.ts'), "import data from './data.json' with { type: 'json' };\nexport default data;\n");
    const removal = removeProtection(dir);
    expect(readFileSync(join(dir, 'tsconfig.json'), 'utf8')).toContain('"resolveJsonModule": true');
    expect(existsSync(join(dir, 'src/patchstack'))).toBe(false);
    // A line to do by hand: `protect --remove` exits 1.
    expect(removal.manual).toEqual([expect.stringContaining('tsconfig.json: protect turned on "resolveJsonModule", which src/data.ts now uses to import JSON')]);
  });

  it('leaves a resolveJsonModule the project set itself, and names wiring a person added', () => {
    quiet();
    const tsconfig = '{\n  "compilerOptions": {\n    "module": "NodeNext",\n    "resolveJsonModule": true\n  }\n}\n';
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'links', type: 'module', dependencies: { hono: '^4.0.0' } }, null, 2)}\n`,
      'tsconfig.json': tsconfig,
      'src/index.ts': "import { Hono } from 'hono';\n\nconst app = new Hono();\nexport default app;\n",
    }, { typescript: true });
    runProtect(dir, { probes: false });
    // Wired by hand, as the printed plan says.
    const index = readFileSync(join(dir, 'src/index.ts'), 'utf8');
    writeFileSync(join(dir, 'src/index.ts'), `import { protectFetch } from "./patchstack/guard.js";\n${index.replace('export default app;', 'export default { fetch: protectFetch(app.fetch) };')}`);
    const removal = removeProtection(dir);
    expect(readFileSync(join(dir, 'tsconfig.json'), 'utf8')).toBe(tsconfig);
    expect(removal.manual.join('\n')).toContain('src/index.ts: still uses the guard');
    expect(readFileSync(join(dir, 'src/index.ts'), 'utf8')).toContain('protectFetch');
  });

  it('keeps a guard someone edited and says so', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'api', dependencies: { express: '^5.0.0' } }, null, 2)}\n`,
      'server.js': "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n",
    });
    runProtect(dir, { probes: false });
    const guard = join(dir, 'patchstack/guard.cjs');
    writeFileSync(guard, `${readFileSync(guard, 'utf8')}\nmodule.exports.extra = () => 1;\n`);
    const removal = removeProtection(dir);
    expect(existsSync(guard)).toBe(true);
    expect(existsSync(join(dir, 'patchstack/rules.json'))).toBe(true);
    expect(removal.manual.join('\n')).toContain('patchstack/guard.cjs: edited since protect wrote it');
    expect(readFileSync(join(dir, 'server.js'), 'utf8')).not.toContain('patchstack');
  });

  it('gives back every handler of a route file, not only the first', () => {
    quiet();
    const route = [
      "import { NextResponse } from 'next/server';",
      '',
      'export async function POST(request: Request) {',
      '  const body = await request.json();',
      '  return NextResponse.json(body, { status: 201 });',
      '}',
      '',
      'export async function GET() {',
      '  return NextResponse.json([]);',
      '}',
      '',
      'export async function DELETE() {',
      '  return new Response(null, { status: 204 });',
      '}',
      '',
    ].join('\n');
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'web', dependencies: { next: '16.0.0', react: '19.0.0' }, scripts: { build: 'next build', start: 'next start' } }, null, 2)}\n`,
      'next.config.ts': 'const nextConfig = {};\n\nexport default nextConfig;\n',
      'tsconfig.json': '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n',
      'src/app/page.tsx': 'export default function Page() {\n  return <main />;\n}\n',
      'src/app/api/items/route.ts': route,
    });
    const before = tree(dir);
    runProtect(dir, { probes: true });
    const wired = readFileSync(join(dir, 'src/app/api/items/route.ts'), 'utf8');
    expect(wired.match(/screenPatchstackResponse\(/g)?.length).toBe(3);
    const removal = remove(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('leaves a rules.json protect did not write, and a patchstack folder that never held a guard', () => {
    quiet();
    const own = '{ "rules": ["the project\'s own"] }\n';
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'api', dependencies: { express: '^5.0.0' } }, null, 2)}\n`,
      'server.js': "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n",
      'config/patchstack/rules.json': own,
    });
    runProtect(dir, { probes: false });
    const rules = join(dir, 'patchstack/rules.json');
    writeFileSync(rules, own);
    const removal = removeProtection(dir);
    expect(readFileSync(join(dir, 'config/patchstack/rules.json'), 'utf8')).toBe(own);
    expect(readFileSync(rules, 'utf8')).toBe(own);
    expect(existsSync(join(dir, 'patchstack/guard.cjs'))).toBe(false);
    expect(removal.manual.join('\n')).toContain('patchstack/rules.json: edited since protect or setup wrote it');
  });

  it('keeps resolveJsonModule while an edited TypeScript guard that needs it stays', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'links', type: 'module', dependencies: { hono: '^4.0.0', '@hono/node-server': '^1.0.0' } }, null, 2)}\n`,
      'tsconfig.json': '{\n  "compilerOptions": {\n    "module": "NodeNext",\n    "strict": true\n  }\n}\n',
      'src/index.ts': "import { serve } from '@hono/node-server';\nimport { Hono } from 'hono';\n\nconst app = new Hono();\napp.get('/health', (c) => c.text('ok'));\n\nserve({ fetch: app.fetch, port: 3000 });\n",
    }, { typescript: true });
    runProtect(dir, { probes: false });
    const guard = join(dir, 'src/patchstack/guard.ts');
    writeFileSync(guard, `${readFileSync(guard, 'utf8')}\nexport const extra = 1;\n`);
    const removal = removeProtection(dir);
    expect(existsSync(guard)).toBe(true);
    expect(readFileSync(join(dir, 'tsconfig.json'), 'utf8')).toContain('"resolveJsonModule": true');
    expect(existsSync(join(dir, 'src/patchstack/protect-edits.json'))).toBe(true);
    expect(removal.manual.join('\n')).toContain('src/patchstack/guard.ts: edited since protect wrote it');
  });

  const express = (): string => project({
    'package.json': `${JSON.stringify({ name: 'api', dependencies: { express: '^5.0.0' } }, null, 2)}\n`,
    'server.js': "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n",
  });

  it('keeps a rules file edited since protect wrote it, and says so', () => {
    quiet();
    const dir = express();
    runProtect(dir, { probes: false });
    const rules = join(dir, 'patchstack/rules.json');
    const edited = JSON.parse(readFileSync(rules, 'utf8')) as { firewall: unknown[] };
    edited.firewall.push({ id: 'own-rule', title: 'The project\'s own rule' });
    writeFileSync(rules, JSON.stringify(edited, null, 2));
    const removal = removeProtection(dir);
    expect(existsSync(rules)).toBe(true);
    expect(existsSync(join(dir, 'patchstack/guard.cjs'))).toBe(false);
    // A line to do by hand: `protect --remove` exits 1.
    expect(removal.manual).toEqual([expect.stringContaining('patchstack/rules.json: edited since protect or setup wrote it')]);
  });

  it('removes a rules file as protect wrote it, with build stamps and after setup refreshed it', () => {
    quiet();
    const dir = express();
    runProtect(dir, { probes: false });
    expect(writeBundledRules(dir, { firewall: [{ id: 'site-rule', title: 'A site rule' }] }, null, Date.now())).toBe('written');
    expect(applyBuildStamp(dir, 'abc1234').kind).toBe('stamped');
    expect(applyManifestChecksum(dir, '0123456789ab').kind).toBe('stamped');
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(existsSync(join(dir, 'patchstack'))).toBe(false);
  });

  it('removes a rules file an earlier release wrote as protect ships it, which has no record', () => {
    quiet();
    const dir = express();
    const before = tree(dir);
    runProtect(dir, { probes: false });
    rmSync(join(dir, '.patchstack-rules.json'));
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('removes the rules file as releases up to 0.6.3 shipped it', () => {
    quiet();
    const dir = express();
    const before = tree(dir);
    runProtect(dir, { probes: false });
    rmSync(join(dir, '.patchstack-rules.json'));
    cpSync(join(__dirname, 'fixtures/rules-0.6.3.json'), join(dir, 'patchstack/rules.json'));
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('keeps a rules file with no record that is not as protect ships it', () => {
    quiet();
    const dir = express();
    runProtect(dir, { probes: false });
    rmSync(join(dir, '.patchstack-rules.json'));
    // As a release that kept no record left it after setup put the site's rules in.
    writeFileSync(join(dir, 'patchstack/rules.json'), JSON.stringify({ _comment: 'Starter fallback rules — used ONLY when PATCHSTACK_WAF_TOKEN is unset.', firewall: [] }));
    const removal = removeProtection(dir);
    expect(existsSync(join(dir, 'patchstack/rules.json'))).toBe(true);
    expect(removal.manual).toEqual([expect.stringContaining('patchstack/rules.json: not as protect wrote it, and there is no record')]);
  });

  it('keeps an edited Next.js rules file and removes an untouched one', () => {
    quiet();
    const files = {
      'package.json': `${JSON.stringify({ name: 'web', dependencies: { next: '15.3.0', react: '19.0.0' } }, null, 2)}\n`,
      'src/app/page.tsx': 'export default function Page() {\n  return <main />;\n}\n',
    };
    const untouched = project(files, { typescript: true });
    const before = tree(untouched);
    runProtect(untouched, { probes: false });
    expect(existsSync(join(untouched, 'src/patchstack.rules.json'))).toBe(true);
    expect(removeProtection(untouched).manual).toEqual([]);
    expect(tree(untouched)).toEqual(before);

    const edited = project(files, { typescript: true });
    runProtect(edited, { probes: false });
    const rules = join(edited, 'src/patchstack.rules.json');
    writeFileSync(rules, readFileSync(rules, 'utf8').replace('"firewall": [', '"firewall": [{ "id": "own-rule" },'));
    const removal = removeProtection(edited);
    expect(existsSync(rules)).toBe(true);
    // A line to do by hand: `protect --remove` exits 1.
    expect(removal.manual).toEqual([expect.stringContaining('src/patchstack.rules.json: edited since protect or setup wrote it')]);
  });

  it('gives a TanStack Start app with Supabase back as it was', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'app', dependencies: { '@tanstack/react-start': '^1' } }, null, 2)}\n`,
      'src/start.ts': 'import { createStart, createMiddleware } from "@tanstack/react-start";\nexport const startInstance = createStart(() => ({ functionMiddleware: [], requestMiddleware: [] }));\n',
      'src/integrations/supabase/client.ts': "function createSupabaseFetch(supabaseKey: string) { return (input: RequestInfo, init?: RequestInit) => {\nconst headers = new Headers();\nheaders.set('apikey', supabaseKey);\nreturn fetch(input, { ...init, headers });\n}; }\n",
    }, { typescript: true });
    const before = tree(dir);
    expect(runProtect(dir, { probes: false }).status).toBe('wired');
    expect(readFileSync(join(dir, 'src/start.ts'), 'utf8')).toContain('@/integrations/patchstack/guard');
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('lists a Supabase tunnel in an older layout, which it cannot take out', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'app', dependencies: { '@tanstack/react-start': '^1' } }, null, 2)}\n`,
      'src/start.ts': 'import { createStart, createMiddleware } from "@tanstack/react-start";\nexport const startInstance = createStart(() => ({ functionMiddleware: [], requestMiddleware: [] }));\n',
      'src/integrations/supabase/client.ts': "function createSupabaseFetch(supabaseKey: string) { return (input: RequestInfo, init?: RequestInit) => {\nconst headers = new Headers();\nheaders.set('apikey', supabaseKey);\nreturn fetch(input, { ...init, headers });\n}; }\n",
    }, { typescript: true });
    runProtect(dir, { probes: false });
    const client = join(dir, 'src/integrations/supabase/client.ts');
    // The tunnel as an earlier release wrote it: one line, its own comment.
    writeFileSync(client, readFileSync(client, 'utf8').replace(/\n\n {4}\/\/ PATCHSTACK:[\s\S]*?return fetch\(forwarded\);\n {4}\}\n/, "\n    if (typeof window !== 'undefined') { const f = new Request(new URL('/_patchstack/guard', window.location.origin).toString(), new Request(input, init)); f.headers.set('x-ps-target', new Request(input, init).url); return fetch(f); }"));
    expect(readFileSync(client, 'utf8')).not.toContain('PATCHSTACK:');
    const removal = removeProtection(dir);
    expect(readFileSync(client, 'utf8')).toContain('/_patchstack/guard');
    // A line to do by hand: `protect --remove` exits 1.
    expect(removal.manual).toEqual([expect.stringContaining("src/integrations/supabase/client.ts: still sends requests through the guard's `/_patchstack/guard` route")]);
  });

  it('removes a guard a comment names, and keeps only the guard a file imports', () => {
    quiet();
    const dir = express();
    runProtect(dir, { probes: false });
    mkdirSync(join(dir, 'tools/patchstack'), { recursive: true });
    writeFileSync(join(dir, 'tools/patchstack/guard.cjs'), readFileSync(join(dir, 'patchstack/guard.cjs'), 'utf8'));
    writeFileSync(join(dir, 'notes.js'), "// The guard was require('./patchstack/guard.cjs') before.\nmodule.exports = {};\n");
    writeFileSync(join(dir, 'worker.js'), "const guard = require('./tools/patchstack/guard.cjs');\nmodule.exports = guard;\n");
    const removal = removeProtection(dir);
    expect(existsSync(join(dir, 'patchstack'))).toBe(false);
    expect(existsSync(join(dir, 'tools/patchstack/guard.cjs'))).toBe(true);
    expect(removal.manual).toEqual([
      expect.stringContaining('worker.js: still uses the guard'),
      expect.stringContaining('tools/patchstack/guard.cjs: left in place while worker.js still imports it'),
    ]);
  });

  it.each([
    ['commonjs', "const express = require('express');", 'const { patchstackMiddleware } = require("./patchstack/guard.cjs");', "const {patchstackMiddleware} = require('./patchstack/guard.cjs')"],
    ['module', "import express from 'express';", 'import { patchstackMiddleware } from "./patchstack/guard.js";', "import {patchstackMiddleware} from './patchstack/guard.js'"],
  ])('takes out a guard import written without spaces inside the braces (%s)', (type, head, written, reformatted) => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'api', type, dependencies: { express: '^5.0.0' } }, null, 2)}\n`,
      'server.js': `${head}\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n`,
    });
    const before = tree(dir);
    runProtect(dir, { probes: false });
    const server = join(dir, 'server.js');
    expect(readFileSync(server, 'utf8')).toContain(written);
    writeFileSync(server, readFileSync(server, 'utf8').replace(written, reformatted));
    const removal = removeProtection(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });

  it('keeps the guard while a file still imports it, and says which', () => {
    quiet();
    const dir = express();
    runProtect(dir, { probes: false });
    writeFileSync(join(dir, 'worker.js'), "const guard = require('./patchstack/guard.cjs');\nmodule.exports = guard;\n");
    const removal = removeProtection(dir);
    expect(existsSync(join(dir, 'patchstack/guard.cjs'))).toBe(true);
    expect(existsSync(join(dir, 'patchstack/rules.json'))).toBe(true);
    expect(readFileSync(join(dir, 'server.js'), 'utf8')).not.toContain('patchstack');
    // Lines to do by hand: `protect --remove` exits 1.
    expect(removal.manual).toEqual([
      expect.stringContaining("worker.js: still uses the guard; remove these lines and the calls they import: const guard = require('./patchstack/guard.cjs');"),
      expect.stringContaining('patchstack/guard.cjs: left in place while worker.js still imports it'),
    ]);
  });

  it('keeps patchstack.rules.json while a file in another folder imports it', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'web', dependencies: { next: '16.0.0', react: '19.0.0' } }, null, 2)}\n`,
      'tsconfig.json': '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n',
      'src/app/page.tsx': 'export default function Page() {\n  return <main />;\n}\n',
    });
    runProtect(dir, { probes: false });
    expect(existsSync(join(dir, 'src/patchstack.rules.json'))).toBe(true);
    writeFileSync(join(dir, 'src/app/rules-count.ts'), 'import rules from "../patchstack.rules.json";\nexport const count = rules.firewall.length;\n');
    removeProtection(dir);
    expect(existsSync(join(dir, 'src/patchstack.rules.json'))).toBe(true);
  });

  it('gives a Dockerfile back as it was', () => {
    quiet();
    const dir = project({
      'package.json': `${JSON.stringify({ name: 'api', dependencies: { express: '^5.0.0' }, scripts: { start: 'node server.js' } }, null, 2)}\n`,
      'server.js': "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.listen(3000);\n",
      Dockerfile: 'FROM node:22 AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci\n\nFROM node:22-slim\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --omit=dev --ignore-scripts\nCOPY --from=build /app/server.js ./\nCMD ["node", "server.js"]\n',
    });
    const before = tree(dir);
    runProtect(dir, { probes: true });
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toContain('probes instrument');
    const removal = remove(dir);
    expect(removal.manual).toEqual([]);
    expect(tree(dir)).toEqual(before);
  });
});
