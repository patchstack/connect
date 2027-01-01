import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import ts from 'typescript';
import { runProtect, runVerify } from '../../src/protect/install/index.js';
import { removeProtection } from '../../src/protect/install/remove.js';
import { composeNextMiddleware, composeNextRoute, nextProbesScoped, nextSourceWired, scopeNextProbes, standardNextRouting } from '../../src/protect/install/adapters/next-source.js';
import { transformProbes } from '../../src/probes/transform.js';
import { extractInputMap } from '../../src/map/extract.js';
import { createProtection } from '../../src/protect/runtime.js';
import * as nextSource from '../../src/protect/install/adapters/next-source.js';

const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ps-next-compose-'));
  dirs.push(dir);
  put(dir, 'package.json', JSON.stringify({ type: 'module', dependencies: { next: '^15.0.0' } }));
  return dir;
}
function put(dir: string, file: string, source: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), source);
}
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');
afterEach(() => {
  dirs.splice(0).forEach(dir => rmSync(dir, { force: true, recursive: true }));
  vi.restoreAllMocks();
});

async function load(source: string, stub: string) {
  const dir = fixture();
  put(dir, 'guard.mjs', stub);
  put(dir, 'subject.mjs', transformSync(source, { loader: 'ts', format: 'esm' }).code);
  return import(pathToFileURL(join(dir, 'subject.mjs')).href);
}

// The screened-marker helpers exactly as the shipped guard module defines them.
const MARKER_HELPERS = transformSync(
  readFileSync(new URL('../../src/protect/templates/next-guard.ts', import.meta.url), 'utf8')
    .match(/const SCREENED[\s\S]*?(?=\/\/ The handler's expression)/)![0].replace(/Protection \| null/g, 'any').replace(/: Protection\b/g, ': any'),
  { loader: 'ts', format: 'esm' },
).code;

const GUARD_STUB = MARKER_HELPERS + `
export async function getPatchstackProtection() {
  return {
    fetchGuard: () => async request => request.headers.has('x-test-deny') ? new Response('blocked', { status: 403 }) : null,
    probeRequest: async (request, fn) => fn(),
    screenResponse: async (response, request) => new Response((await response.text()).replace('private-value', '[redacted]'), { status: response.status, headers: { 'x-screened-route': new URL(request.url).pathname } })
  };
}
export async function screenPatchstackResponse(response, request, protection) {
  return protection ? protection.screenResponse(await response, request) : response;
}
`;


/** A route file left for manual integration: the middleware still guards every request, and the gap in
 *  route-level response filtering is reported as optional coverage rather than as an unguarded app. */
function expectRouteGap(dir: string): void {
  const report = runVerify(dir);
  expect(report.wired).toBe(true);
  expect(report.checks.find((c) => c.label.startsWith('App Router request/response wiring'))).toMatchObject({ ok: false, optional: true });
}

describe('Next middleware composition', () => {
  const source = `
export function middleware(request: Request, event: { waitUntil: (p: Promise<unknown>) => void }) {
  event.waitUntil(Promise.resolve());
  return Response.redirect(new URL('/sign-in', request.url));
}
export const config = { matcher: ['/members/:path*', '/account'] };
`;

  it('screens globally while preserving the original redirect scope and event', async () => {
    const composed = composeNextMiddleware(ts, 'middleware.ts', source, './guard.mjs')!;
    expect(composed).not.toBeNull();
    const api = await load(composed, GUARD_STUB);
    const event = { waitUntil: vi.fn() };
    expect(api.config.matcher).toBe('/:path*');
    for (const path of ['/members', '/members/profile', '/account', '/account.json', '/account/']) {
      expect((await api.middleware(new Request(`https://app.example${path}`), event)).status).toBe(302);
    }
    expect(event.waitUntil).toHaveBeenCalledTimes(5);
    for (const path of ['/api/contact', '/memberships', '/account/settings']) {
      const next = await api.middleware(new Request(`https://app.example${path}`), event);
      expect(next.headers.get('x-middleware-next')).toBe('1');
      expect(next.headers.get('x-middleware-request-x-patchstack-screened')).toBe('1');
    }
    expect(event.waitUntil).toHaveBeenCalledTimes(5);
    expect((await api.middleware(new Request('https://app.example/api/contact', { headers: { 'x-test-deny': '1' } }), event)).status).toBe(403);
    expect(event.waitUntil).toHaveBeenCalledTimes(5);
  });

  it('composes a matcher that excludes paths with one negative lookahead, as the stock Supabase middleware has', async () => {
    const stock = `
export async function proxy(request: Request) {
  return new Response('session', { headers: { 'x-session': '1' } });
}
export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
`;
    const composed = composeNextMiddleware(ts, 'proxy.ts', stock, './guard.mjs')!;
    expect(composed).not.toBeNull();
    const api = await load(composed, GUARD_STUB);
    expect(api.config.matcher).toBe('/:path*');
    for (const path of ['/', '/dashboard', '/api/notes', '/_next/data/b/page.json']) {
      expect((await api.proxy(new Request(`https://app.example${path}`))).headers.get('x-session')).toBe('1');
    }
    for (const path of ['/_next/static/chunk.js', '/_next/image', '/favicon.ico', '/logo.svg', '/img/a.webp']) {
      const next = await api.proxy(new Request(`https://app.example${path}`));
      expect(next.headers.get('x-session')).toBeNull();
      expect(next.headers.get('x-middleware-next')).toBe('1');
    }
    expect((await api.proxy(new Request('https://app.example/logo.svg', { headers: { 'x-test-deny': '1' } }))).status).toBe(403);
    const dir = fixture();
    put(dir, 'package.json', JSON.stringify({ type: 'module', dependencies: { next: '^16.0.0' } }));
    put(dir, 'proxy.ts', stock);
    runProtect(dir);
    expect(read(dir, 'proxy.ts')).toContain('matcher: "/:path*"');
    expect(runVerify(dir).wired).toBe(true);
  });

  it('passes every continuing request on marked as screened, and replaces a marker the client sent', async () => {
    const composed = composeNextMiddleware(ts, 'middleware.ts', `
export async function middleware(request: Request) {
  if (request.headers.has('x-rewrite')) return rewrite(request);
  if (request.headers.has('x-bare')) return;
  if (request.headers.has('x-own-headers')) {
    return new Response(null, { headers: { 'x-middleware-next': '1', 'x-middleware-override-headers': 'x-app,x-patchstack-screened', 'x-middleware-request-x-app': 'set-by-app', 'x-middleware-request-x-patchstack-screened': 'forged' } });
  }
}
async function rewrite(request: Request) {
  return new Response(null, { headers: { 'x-middleware-rewrite': new URL('/other', request.url).href } });
}
`, './guard.mjs')!;
    const api = await load(composed, GUARD_STUB);
    const forged = { 'x-patchstack-screened': 'forged', 'x-client': 'kept' };
    for (const extra of [{}, { 'x-bare': '1' }, { 'x-rewrite': '1' }]) {
      const next = await api.middleware(new Request('https://app.example/api', { headers: { ...forged, ...extra } }));
      const names = next.headers.get('x-middleware-override-headers').split(',');
      expect(names.filter((n: string) => n === 'x-patchstack-screened')).toHaveLength(1);
      expect(names).toContain('x-client');
      expect(next.headers.get('x-middleware-request-x-client')).toBe('kept');
      expect(next.headers.get('x-middleware-request-x-patchstack-screened')).toBe('1');
    }
    const own = await api.middleware(new Request('https://app.example/api', { headers: { ...forged, 'x-own-headers': '1' } }));
    expect(own.headers.get('x-middleware-override-headers')).toBe('x-app,x-patchstack-screened');
    expect(own.headers.get('x-middleware-request-x-app')).toBe('set-by-app');
    expect(own.headers.get('x-middleware-request-x-patchstack-screened')).toBe('1');
    expect((await api.middleware(new Request('https://app.example/api', { headers: { 'x-test-deny': '1' } }))).status).toBe(403);
  });

  it('says once when it cannot mark a continuing response, and returns it unchanged', async () => {
    const helpers = await load('export { forwardPatchstackScreened } from "./guard.mjs";', MARKER_HELPERS);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const locked = () => {
      const response = new Response(null, { headers: { 'x-middleware-next': '1' } });
      vi.spyOn(response.headers, 'set').mockImplementation(() => { throw new TypeError('immutable'); });
      return response;
    };
    const first = locked();
    expect(helpers.forwardPatchstackScreened(first, new Request('https://app.example/'), {})).toBe(first);
    helpers.forwardPatchstackScreened(locked(), new Request('https://app.example/'), {});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('could not mark a request as screened');
  });

  it('removes a client-sent marker without adding one when it could not screen', async () => {
    const composed = composeNextMiddleware(ts, 'middleware.ts', 'export function middleware(request: Request) {}', './guard.mjs')!;
    const api = await load(composed, GUARD_STUB.replace(/export async function getPatchstackProtection\(\) \{[\s\S]*?\n\}/, 'export async function getPatchstackProtection() { return null; }'));
    const next = await api.middleware(new Request('https://app.example/api', { headers: { 'x-patchstack-screened': '1' } }));
    expect(next.headers.get('x-middleware-override-headers')).toBe('');
    expect(next.headers.has('x-middleware-request-x-patchstack-screened')).toBe(false);
  });

  it('adds no unreachable return after a middleware that always answers', () => {
    const composed = composeNextMiddleware(ts, 'middleware.ts', `export function middleware(request: Request) {
  if (request.url.endsWith('/a')) { return new Response('a'); } else { throw new Error('b'); }
}`, './guard.mjs')!;
    // The guard's block, the app's own, and the one that runs the body as a probe request.
    expect(composed.match(/return /g)).toHaveLength(3);
  });

  it('keeps the earlier wiring when a customised helper lacks the marker functions', () => {
    const composed = composeNextMiddleware(ts, 'middleware.ts', source, './guard.mjs', false)!;
    expect(composed).not.toContain('forwardPatchstackScreened');
    expect(nextSourceWired(ts, 'middleware.ts', composed, './guard.mjs')).toBe(true);
    const route = composeNextRoute(ts, 'route.ts', 'export async function GET(request: Request) { return new Response("ok"); }', './guard.mjs', false)!;
    expect(route).toContain('psProtection.fetchGuard()(request)');
    expect(nextSourceWired(ts, 'route.ts', route, './guard.mjs', true)).toBe(true);
  });

  it('persists a shared helper, keeps user code, bakes only public identity, and is idempotent', () => {
    const dir = fixture();
    put(dir, 'src/middleware.ts', source);
    put(dir, '.patchstackrc.json', JSON.stringify({ siteUuid: '22222222-2222-4222-8222-222222222222' }));
    put(dir, '.patchstackrc.local.json', JSON.stringify({ apiKey: 'synthetic-private-credential' }));
    runProtect(dir);
    const modified = read(dir, 'src/middleware.ts');
    expect(modified).toContain("Response.redirect(new URL('/sign-in', request.url))");
    expect(read(dir, 'src/patchstack.next.ts')).toContain('22222222-2222-4222-8222-222222222222');
    expect(read(dir, 'src/patchstack.next.ts')).not.toContain('synthetic-private-credential');
    expect(runVerify(dir).wired).toBe(true);
    expect(runVerify(dir).checks.some(c => c.label.includes('PATCHSTACK_API_KEY') && c.unverifiable)).toBe(true);
    runProtect(dir);
    expect(read(dir, 'src/middleware.ts')).toBe(modified);
  });

  it.each([
    `export { middleware } from './auth';`,
    `export const middleware = makeMiddleware();`,
    `export function middleware(request: Request) {}\nexport const config = { matcher: [{ source: '/private', has: [{ type: 'header', key: 'x-a' }] }] };`,
    `export function middleware(request: Request) {}\nexport const config = { matcher: '/docs/:id(\\d+)' };`,
    `export function middleware(request: Request) {}\nexport const config = getConfig();`,
  ])('does not guess unsupported exports or matchers', source => {
    expect(composeNextMiddleware(ts, 'middleware.ts', source, './guard.mjs')).toBeNull();
  });

  it('does not widen middleware in a custom-routing app', () => {
    const dir = fixture();
    put(dir, 'middleware.ts', source);
    put(dir, 'next.config.mjs', `export default { basePath: '/application' };`);
    runProtect(dir);
    expect(read(dir, 'middleware.ts')).toBe(source);
    expect(runVerify(dir).wired).toBe(false);
  });

  it('wires behind a config a plugin wraps, and asks for its routing options to be checked by hand', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = fixture();
    put(dir, 'middleware.ts', source);
    put(dir, 'next.config.ts', `import { withPlugin } from 'some-next-plugin';
import path from 'path';
const nextConfig = { webpack: (config) => config, turbopack: { root: path.resolve('.') } };
export default withPlugin(nextConfig, { devBundleServerPackages: false });`);
    runProtect(dir);
    expect(read(dir, 'middleware.ts')).not.toBe(source);
    const report = runVerify(dir);
    expect(report.wired).toBe(true);
    expect(report.checks.find(c => c.label.includes('catch-all matcher'))).toMatchObject({ ok: true });
    expect(report.checks.find(c => c.label === 'Next.js config routing options read')).toMatchObject({ ok: false, optional: true });
    expect(report.checks.find(c => c.label === 'Next.js config routing options read')!.hint).toMatch(/next\.config\.ts is not a plain object.*basePath/);
  });

  it('names a routing option inside a wrapped or changed config as the reason it is not wired', () => {
    for (const config of [
      `export default withPlugin({ webpack: (c) => c, basePath: '/app' });`,
      `const config = { webpack: (c) => c }; config.i18n = { locales: ['en'], defaultLocale: 'en' }; export default config;`,
    ]) {
      const dir = fixture();
      put(dir, 'middleware.ts', source);
      put(dir, 'next.config.mjs', config);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      runProtect(dir);
      expect(read(dir, 'middleware.ts')).toBe(source);
      const report = runVerify(dir);
      expect(report.wired).toBe(false);
      expect(report.checks.find(c => c.label.includes('catch-all matcher'))!.hint).toMatch(/next\.config\.mjs sets (?:basePath|i18n), which changes the paths/);
    }
  });

  it('only widens statically understood framework configuration', () => {
    expect(standardNextRouting(ts, 'next.config.ts', `import type { NextConfig } from 'next';
const config = { reactStrictMode: true, images: { domains: ['images.example'] } } satisfies NextConfig;
export default config;`)).toBe(true);
    for (const source of [
      `export default { ...routing };`,
      `import config from './routing'; export default config;`,
      `export default withPlugin({});`,
      `const config = {}; config.basePath = '/app'; export default config;`,
      `const config = {}; const sideEffect = mutate(config); export default config;`,
      `export default { i18n: { locales: ['en'], defaultLocale: 'en' } };`,
      `import { withPatchstackProbes } from '@patchstack/connect/probes'; export default withPatchstackProbes({ basePath: '/app' });`,
      `import { withPatchstackProbes } from './probes'; export default withPatchstackProbes({});`,
      `import { withPatchstackProbes, other } from '@patchstack/connect/probes'; export default withPatchstackProbes({});`,
      `import { withPatchstackProbes } from '@patchstack/connect/probes'; export default withPatchstackProbes({}, { include: ['*'] });`,
      `export default withPatchstackProbes({});`,
    ]) expect(standardNextRouting(ts, 'next.config.ts', source)).toBe(false);
  });

  it('reads through the dormant-probe wrapper the installer adds, which keeps the routing it is given', () => {
    for (const source of [
      `import { withPatchstackProbes } from '@patchstack/connect/probes';
const config = { reactStrictMode: true };
export default withPatchstackProbes(config);`,
      `import type { NextConfig } from 'next';
import { withPatchstackProbes } from '@patchstack/connect/probes';
export default withPatchstackProbes({ images: { domains: ['images.example'] } } satisfies NextConfig);`,
    ]) expect(standardNextRouting(ts, 'next.config.ts', source)).toBe(true);
  });

  it('reads past OpenNext\'s dev hook, which leaves the config as it is', () => {
    for (const source of [
      `import type { NextConfig } from "next";
import { withPatchstackProbes } from '@patchstack/connect/probes';
const nextConfig: NextConfig = {};
export default withPatchstackProbes(nextConfig);
import('@opennextjs/cloudflare').then(m => m.initOpenNextCloudflareForDev());`,
      `import { initOpenNextCloudflareForDev } from '@opennextjs/cloudflare';
const nextConfig = { reactStrictMode: true };
export default nextConfig;
initOpenNextCloudflareForDev();`,
    ]) expect(standardNextRouting(ts, 'next.config.ts', source)).toBe(true);
    for (const source of [
      `export default { basePath: '/app' };
import('@opennextjs/cloudflare').then(m => m.initOpenNextCloudflareForDev());`,
      `export default {};
import('@opennextjs/cloudflare').then(m => m.other());`,
      `import { initOpenNextCloudflareForDev, other } from '@opennextjs/cloudflare';
export default {};
initOpenNextCloudflareForDev();`,
      `export default {};
import('./routing').then(m => m.initOpenNextCloudflareForDev());`,
    ]) expect(standardNextRouting(ts, 'next.config.ts', source)).toBe(false);
  });

  it('does not overwrite an existing helper or attach middleware to an unrelated file', () => {
    const dir = fixture();
    put(dir, 'middleware.ts', source);
    put(dir, 'patchstack.next.ts', `export const unrelated = true;`);
    runProtect(dir);
    expect(read(dir, 'middleware.ts')).toBe(source);
    expect(read(dir, 'patchstack.next.ts')).toBe('export const unrelated = true;');
    expect(runVerify(dir).wired).toBe(false);
  });

  it('handles JavaScript without adding TypeScript syntax', () => {
    const dir = fixture();
    put(dir, 'middleware.js', `export const middleware = (request) => { return Response.redirect(new URL('/login', request.url)); };`);
    runProtect(dir);
    expect(read(dir, 'middleware.js')).toContain('async (request)');
    expect(read(dir, 'patchstack.next.js')).not.toContain('type Protection');
    expect(runVerify(dir).wired).toBe(true);
  });

  it.each(['proxy.ts', 'proxy.js', 'src/proxy.ts', 'src/proxy.js'])('leaves %s and the entire app untouched', file => {
    const dir = fixture();
    const proxy = `export function proxy(request) { return Response.redirect(new URL('/login', request.url)); }`;
    put(dir, file, proxy);
    put(dir, 'app/api/contact/route.ts', `export async function POST(request: Request) { return new Response(await request.text()); }`);
    const result = runProtect(dir);
    expect(result.changed).toEqual([]);
    expect(read(dir, file)).toBe(proxy);
    expect(existsSync(join(dir, 'middleware.ts'))).toBe(false);
    expect(existsSync(join(dir, 'src/middleware.ts'))).toBe(false);
    expect(runVerify(dir).wired).toBe(false);
    expect(runVerify(dir).checks[0]?.hint).toContain(file);
  });

  it('does not accept a generated middleware when a proxy is also present', () => {
    const dir = fixture();
    runProtect(dir);
    expect(runVerify(dir).wired).toBe(true);
    const middleware = read(dir, 'middleware.ts');
    put(dir, 'proxy.ts', 'export default function proxy() {}');
    expect(runProtect(dir).changed).toEqual([]);
    expect(read(dir, 'middleware.ts')).toBe(middleware);
    expect(runVerify(dir).wired).toBe(false);
  });

  it('reports an unavailable parser without changing existing application code', () => {
    const dir = fixture();
    put(dir, 'middleware.ts', source);
    put(dir, 'app/api/contact/route.ts', `export async function POST() { return new Response('ok'); }`);
    vi.spyOn(nextSource, 'nextCompiler').mockReturnValue(null);
    runProtect(dir);
    expect(read(dir, 'middleware.ts')).toBe(source);
    expect(read(dir, 'app/api/contact/route.ts')).not.toContain('patchstack');
    expect(runVerify(dir).wired).toBe(false);
  });

  it.each([
    `export default auth((request) => new Response('ok'));`,
    `export { auth as middleware } from './auth';`,
    `export default function middleware(request: Request): Response { return new Response('ok'); }`,
    `export function middleware(request: Request) {}\nexport const config = { matcher: [{ source: '/private', missing: [{ type: 'cookie', key: 'session' }] }] };`,
    `export function middleware(request: Request) {}\nexport const config = { matcher: '/((?!api).*)/settings', runtime: 'nodejs' };`,
  ])('reports unsupported authentication and routing shapes without editing them', source => {
    const dir = fixture();
    put(dir, 'middleware.ts', source);
    runProtect(dir);
    expect(read(dir, 'middleware.ts')).toBe(source);
    const report = runVerify(dir);
    expect(report.wired).toBe(false);
    // Not advice to run protect again, which just left the file as it is.
    expect(report.checks.find((c) => c.label.includes('catch-all matcher'))?.hint).toContain('running it again changes nothing');
  });
});

describe('Next App Router composition', () => {
  const source = `
export const runtime = 'nodejs';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const body = await request.json();
  const params = await context.params;
  if (body.fail) throw new Error('application failed');
  return new Response(params.id + ':' + body.message, { status: 201 });
}
export async function GET() { return new Response('private-value'); }
`;

  it('preserves request bodies, context, status, exceptions and filters the final response', async () => {
    const composed = composeNextRoute(ts, 'route.ts', source, './guard.mjs')!;
    expect(composed).not.toBeNull();
    expect(nextSourceWired(ts, 'route.ts', composed, './guard.mjs', true)).toBe(true);
    const api = await load(composed, GUARD_STUB);
    const request = (value: unknown, headers = {}) => new Request('https://app.example/api/message', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value) });
    const context = { params: Promise.resolve({ id: 'entry' }) };
    const response = await api.POST(request({ message: 'private-value' }), context);
    expect(response.status).toBe(201);
    expect(await response.text()).toBe('entry:[redacted]');
    expect(response.headers.get('x-screened-route')).toBe('/api/message');
    await expect(api.POST(request({ fail: true }), context)).rejects.toThrow('application failed');
    expect((await api.POST(request({ fail: true }, { 'x-test-deny': '1' }), context)).status).toBe(403);
    expect(await (await api.GET(new Request('https://app.example/api/message'))).text()).toBe('[redacted]');
    // Screened by middleware: the request check is skipped, the response is still filtered.
    const marked = await api.POST(request({ message: 'private-value' }, { 'x-test-deny': '1', 'x-patchstack-screened': '1' }), context);
    expect(marked.status).toBe(201);
    expect(await marked.text()).toBe('entry:[redacted]');
  });

  it('does not swallow an application failure or repeat work when protection is unavailable', async () => {
    const composed = composeNextRoute(ts, 'route.ts', source, './guard.mjs')!;
    const api = await load(composed, GUARD_STUB.replace(/export async function getPatchstackProtection\(\) \{[\s\S]*?\n\}/, 'export async function getPatchstackProtection() { return null; }'));
    expect(await (await api.GET(new Request('https://app.example/api/message'))).text()).toBe('private-value');
    const request = new Request('https://app.example/api/message', { method: 'POST', body: '{"fail":true}' });
    await expect(api.POST(request, { params: Promise.resolve({ id: 'entry' }) })).rejects.toThrow('application failed');
  });

  it('wires routes, reports newly added and unsupported routes, and checks missing guard calls', () => {
    const dir = fixture();
    put(dir, 'src/app/api/message/route.ts', source);
    runProtect(dir);
    expect(runVerify(dir).wired).toBe(true);
    const generated = read(dir, 'src/app/api/message/route.ts');
    runProtect(dir);
    expect(read(dir, 'src/app/api/message/route.ts')).toBe(generated);
    put(dir, 'src/app/api/other/route.ts', 'export const POST = handler;');
    expectRouteGap(dir);
    runProtect(dir);
    expect(read(dir, 'src/app/api/other/route.ts')).toBe('export const POST = handler;');
    expect(nextSourceWired(ts, 'route.ts', generated.replace('if (psBlocked) return psBlocked;', ''), '../../../patchstack.next', true)).toBe(false);
    expect(nextSourceWired(ts, 'route.ts', generated.replace('screenPatchstackResponse((', 'unprotectedResponse(('), '../../../patchstack.next', true)).toBe(false);
    expect(nextSourceWired(ts, 'route.ts', generated + '\nexport const PUT = externalHandler;', '../../../patchstack.next', true)).toBe(false);
  });

  describe('handlers that are not async or have a return type', () => {
    const shapes: Record<string, string> = {
      'not async': `export function GET() { return new Response('private-value'); }\n`,
      'not async, with parameters': `export function POST(request: Request, context: { params: Promise<{ id: string }> }) { void context; if (!request.body) return Response.json({ none: 1 }); return request.text().then((t) => new Response(t)); }\n`,
      'not async arrow': `export const GET = (request: Request) => { return new Response(new URL(request.url).pathname + 'private-value'); };\n`,
      'Promise<Response>': `export async function GET(): Promise<Response> { return new Response('private-value'); }\n`,
      'Response': `export function GET(request: Request): Response { void request; return new Response('private-value'); }\n`,
      'Promise without async': `export function GET(): Promise<Response> { return Promise.resolve(new Response('private-value')); }\n`,
      'NextResponse': `import { NextResponse } from 'next/server';\nexport function GET(): NextResponse { return NextResponse.json({ v: 'private-value' }); }\n`,
      'a type only the annotation uses': `import { NextResponse, type NextRequest } from 'next/server';\ntype Body = { v: string } | { error: string };\nexport async function POST(request: NextRequest): Promise<NextResponse<Body>> {\n  if (request.nextUrl.searchParams.has('no')) return NextResponse.json({ error: 'no' }, { status: 400 });\n  return NextResponse.json({ v: 'private-value' });\n}\n`,
      'a union, over lines': `import { NextResponse } from 'next/server';\nexport const GET = async (): Promise<\n  NextResponse<{ v: string }> | Response\n> => { return new Response('private-value'); };\n`,
    };

    it.each(Object.entries(shapes))('wires and restores exactly: %s', (_name, source) => {
      const composed = composeNextRoute(ts, 'route.ts', source, './guard')!;
      expect(composed).not.toBeNull();
      expect(nextSourceWired(ts, 'route.ts', composed, './guard', true)).toBe(true);
      expect(nextProbesScoped(ts, 'route.ts', composed, true)).toBe(true);
      expect(nextSource.unwireNextSource(ts, 'route.ts', composed, true)).toBe(source);
    });

    it('compiles under strict TypeScript', () => {
      const dir = fixture();
      put(dir, 'guard.ts', `export interface Protection { probeRequest<T>(request: Request, fn: () => T): T }
export declare function getPatchstackProtection(): Promise<Protection | null>;
export declare function screenPatchstackRequest(request: Request, protection: Protection): Promise<Response | null>;
export declare function screenPatchstackResponse(response: Response | Promise<Response>, request: Request, protection: Protection | null): Promise<Response>;
`);
      // The parts of Next.js's types the handlers use.
      put(dir, 'next-server.d.ts', `declare module 'next/server' {
  export class NextRequest extends Request { readonly nextUrl: URL }
  export class NextResponse<Body = unknown> extends Response { private readonly body_: Body; readonly cookies: Map<string, string>; static json<T>(body: T, init?: ResponseInit): NextResponse<T> }
}
`);
      const files = Object.values(shapes).map((source, i) => {
        put(dir, `route${i}.ts`, composeNextRoute(ts, 'route.ts', source, './guard')!);
        return join(dir, `route${i}.ts`);
      });
      const program = ts.createProgram([...files, join(dir, 'next-server.d.ts')], {
        strict: true, noUnusedLocals: true, noUnusedParameters: true, noImplicitReturns: true, noEmit: true, types: [], skipLibCheck: true,
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
        lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
      });
      expect(ts.getPreEmitDiagnostics(program).map(d => `${d.file?.fileName.split('/').pop()}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)).toEqual([]);
    }, 30_000);

    it('screens and runs them as the async ones', async () => {
      const api = await load(composeNextRoute(ts, 'route.ts', shapes['Response']!, './guard.mjs')!, GUARD_STUB);
      expect(await (await api.GET(new Request('https://app.example/a'))).text()).toBe('[redacted]');
      expect((await api.GET(new Request('https://app.example/a', { headers: { 'x-test-deny': '1' } }))).status).toBe(403);
    });

    it.each([
      ['a type that may be something else', `type R = Response;\nexport async function GET(): Promise<R> { return new Response(); }`],
      ['a Response of its own', `import { Response } from './own';\nexport function GET(): Response { return new Response(); }`],
      ['a caller in the file', `export function GET() { return new Response(); }\nexport const status = () => GET().status;`],
      ['a type on the variable', `export const GET: (r: Request) => Response = (r) => { return new Response(r.url); };`],
    ])('leaves %s alone', (_name, source) => {
      expect(composeNextRoute(ts, 'route.ts', source, './guard')).toBeNull();
    });

    it('does not take back a return type changed since', () => {
      const composed = composeNextRoute(ts, 'route.ts', shapes['NextResponse']!, './guard')!;
      expect(composed).toContain('Promise<Response | (NextResponse)>');
      expect(nextSource.unwireNextSource(ts, 'route.ts', composed.replace('(NextResponse)>', '(NextResponse | Other)>'), true)).toBeNull();
    });
  });

  describe('handlers Next.js serves as static', () => {
    const wired = (file: string, source: string, staticByDefault = false) => composeNextRoute(ts, file, source, './guard', true, { staticByDefault });
    const GET = `export async function GET() { return Response.json({ at: 1 }); }\n`;
    const POST = `export async function POST(request: Request) { return Response.json(await request.json()); }\n`;

    it.each([
      ['declared', 'force-static', `export const dynamic = 'force-static';\n${GET}`],
      ['declared', 'force-static, whose every method gets a request without headers', `export const dynamic = 'force-static' as const;\n${GET}${POST}`],
      ['declared', 'error', `export const dynamic = "error";\nexport function GET() { return Response.json({}); }\n`],
      ['declared', 'generateStaticParams', `export function generateStaticParams() { return [{ id: 'a' }]; }\nexport async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) { return Response.json(await params); }\n`],
      ['maybe', 'a dynamic nobody can read', `export const dynamic = MODE;\n${GET}`],
      ['maybe', 'revalidate', `export const revalidate = 60;\n${GET}`],
      ['maybe', 'revalidate = false, reading the method alone', `export const revalidate = false;\nexport async function GET(request: Request) { return new Response(request.method); }\n`],
      ['maybe', 'revalidate, reading the method and the path', `export const revalidate = 60;\nexport async function GET(request: NextRequest) { return Response.json([request.method, request.nextUrl.pathname]); }\n`],
    ])('leaves them (%s): %s', (kind, _name, source) => {
      expect(wired('app/a/route.ts', source)).toBeNull();
      expect(nextSourceWired(ts, 'app/a/route.ts', source, './guard', true)).toBe(true);
      expect(nextProbesScoped(ts, 'app/a/route.ts', source, true)).toBe(true);
      expect(nextSource.nextRouteStatic(ts, 'app/a/route.ts', source, false)).toBe(kind);
    });

    it.each([
      ['force-dynamic', `export const dynamic = 'force-dynamic';\nexport const revalidate = 60;\n${GET}`],
      ['revalidate = 0', `export const revalidate = 0;\n${GET}`],
      ['a GET that reads the request', `export async function GET(request: Request) { return new Response(request.url); }\n`],
      ['revalidate on a GET that reads the request', `export const revalidate = 60;\nexport async function GET(request: Request) { return new Response(request.url); }\n`],
      ['revalidate on a GET that reads the query', `export const revalidate = 60;\nexport async function GET(request: NextRequest) { return Response.json([request.nextUrl.pathname, request.nextUrl.search]); }\n`],
      ['revalidate on a GET that hands its request on', `export const revalidate = 60;\nexport async function GET(request: Request) { return new Response(log(request)); }\n`],
      ['generateStaticParams on a GET that reads the request', `export function generateStaticParams() { return []; }\nexport async function GET(request: Request) { return new Response(request.url); }\n`],
      ['cookies', `import { cookies } from 'next/headers';\nexport async function GET() { return Response.json((await cookies()).get('u')); }\n`],
      ['revalidate beside headers', `import { headers } from "next/headers";\nexport const revalidate = 60;\nexport async function GET() { return new Response((await headers()).get('x')); }\n`],
      ['a GET beside a POST', GET + POST],
      ['revalidate on a GET beside a POST', `export const revalidate = 60;\n${GET}${POST}`],
    ])('wires what runs on every request, whatever the default: %s', (_name, source) => {
      expect(wired('app/a/route.ts', source, true)).toContain('psProtection');
    });

    it('reads the default: a GET that reads nothing of the request, outside a path with a parameter', () => {
      const unused = `export async function GET(_request: Request) { return Response.json({ at: 1 }); }\n`;
      for (const source of [GET, unused]) {
        expect(wired('app/a/route.ts', source, true)).toBeNull();
        expect(wired('app/a/route.ts', source, false)).toContain('psProtection');
        expect(wired('app/[id]/route.ts', source, true)).toContain('psProtection');
      }
    });

    const project = (files: Record<string, string>, next = '^15.0.0') => {
      const dir = fixture();
      put(dir, 'package.json', JSON.stringify({ type: 'module', dependencies: { next } }));
      for (const [file, source] of Object.entries(files)) put(dir, file, source);
      return dir;
    };
    const check = (dir: string, label: string) => runVerify(dir).checks.find((c) => c.label.startsWith(label));

    it('says which wired route loses its cache', () => {
      const said = vi.spyOn(console, 'log').mockImplementation(() => {});
      const handsOn = `export async function GET(request: Request) { return new Response(log(request)); }\n`;
      runProtect(project({ 'app/a/route.ts': `export const revalidate = 60;\n${handsOn}`, 'app/b/route.ts': handsOn }));
      const lines = said.mock.calls.flat().filter((line) => /wired app\//.test(String(line)));
      expect(lines).toEqual([expect.stringMatching(/app\/a\/route\.ts .*runs on every request/), expect.stringMatching(/app\/b\/route\.ts .*filtering\)$/)]);
    });

    /** The file as a version that wrapped every handler left it: its first statement hidden, then put back. */
    const earlier = (dir: string, file: string, source: string) => {
      const [config, ...rest] = source.split('\n');
      const text = composeNextRoute(ts, file, rest.join('\n'), '../../patchstack.next')!;
      put(dir, file, text.replace('export async function GET', `${config}\nexport async function GET`));
      return read(dir, file);
    };

    it('takes the wrapper of an earlier version off those declared static', () => {
      const source = `export const dynamic = 'error';\n${GET}`;
      const dir = project({ 'app/a/route.ts': GET, 'app/b/route.ts': GET });
      runProtect(dir);
      earlier(dir, 'app/a/route.ts', source);
      expect(check(dir, 'static route handlers')).toMatchObject({ ok: false, optional: true, hint: expect.stringContaining('app/a/route.ts') });
      runProtect(dir);
      expect(read(dir, 'app/a/route.ts')).toBe(source);
      expect(read(dir, 'app/b/route.ts')).toContain('psProtection');
      expect(check(dir, 'static route handlers')).toBeUndefined();
    });

    it('never takes it off one that may run on every request', () => {
      const helper = `import { user } from '../../lib/user';\nexport async function GET() { return Response.json(await user()); }\n`;
      const cookies = `import { cookies } from 'next/headers';\nexport async function GET() { return Response.json((await cookies()).get('u')); }\n`;
      const reads = `export const revalidate = 60;\nexport async function GET(request: Request) { return new Response(request.url); }\n`;
      const cached = `export const revalidate = 60;\n${GET}`;
      const lib = `import { cookies } from 'next/headers';\nexport const user = async () => (await cookies()).get('u');\n`;
      for (const next of ['^14.2.0', '^15.0.0', '^16.0.0']) {
        const dir = project({ 'lib/user.ts': lib, 'app/x/route.ts': POST }, next);
        runProtect(dir);
        const files = [earlier(dir, 'app/a/route.ts', helper), earlier(dir, 'app/b/route.ts', cookies), earlier(dir, 'app/c/route.ts', reads), earlier(dir, 'app/d/route.ts', cached)];
        runProtect(dir);
        expect(['a', 'b', 'c', 'd'].map((name) => read(dir, `app/${name}/route.ts`))).toEqual(files);
        expect(check(dir, 'static route handlers')).toBeUndefined();
        expect(check(dir, 'App Router')).toMatchObject({ ok: true, label: expect.stringContaining('5/5 route files') });
      }
    });

    it('goes by the installed Next.js and its config, and reports no gap', () => {
      const shapes: Array<[string, string, string]> = [['^14.2.0', 'export default {};', GET], ['^16.0.0', 'export default { cacheComponents: true };', GET]];
      for (const [next, config, left] of shapes) {
        const dir = project({ 'next.config.mjs': config, 'app/a/route.ts': left, 'app/b/route.ts': POST }, next);
        runProtect(dir);
        expect(read(dir, 'app/a/route.ts')).toBe(left);
        expect(check(dir, 'App Router')).toMatchObject({ ok: true, label: expect.stringContaining('1/1 route files, and 1 static, or that may be, left as they are') });
      }
      // A static export has no server to guard: nothing is wired, and the removal takes out what was.
      const out = project({ 'next.config.mjs': "export default { output: 'export' };", 'app/a/route.ts': GET }, '^15.0.0');
      expect(runProtect(out).status).toBe('not-applicable');
      expect(read(out, 'app/a/route.ts')).toBe(GET);
      const exported = `// A static export.\n${GET}`;
      earlier(out, 'app/a/route.ts', exported);
      expect(read(out, 'app/a/route.ts')).toContain('psProtection');
      removeProtection(out);
      expect(read(out, 'app/a/route.ts')).toBe(exported);
      const dir = project({ 'next.config.mjs': 'export default { cacheComponents: false };', 'app/a/route.ts': GET }, '^16.0.0');
      runProtect(dir);
      expect(read(dir, 'app/a/route.ts')).toContain('psProtection');
    });

    it('leaves a handler another file imports, where the wrapper would change how it is called', () => {
      const sync = `export function GET() { return Response.json({ at: 1 }); }\n`;
      const dir = project({
        'app/a/route.ts': sync, 'app/b/route.ts': sync, 'app/c/route.ts': sync, 'app/d/route.ts': POST,
        'tests/a.test.ts': `import { GET } from '../app/a/route';\nGET().status;\n`,
        'lib/b.ts': `import { GET } from "@/app/b/route.js";\nGET().status;\n`,
        'lib/d.ts': `import { POST } from '../app/d/route';\nvoid POST;\n`,
      });
      runProtect(dir);
      expect([read(dir, 'app/a/route.ts'), read(dir, 'app/b/route.ts')]).toEqual([sync, sync]);
      expect(read(dir, 'app/c/route.ts')).toContain('psProtection');
      expect(read(dir, 'app/d/route.ts')).toContain('psProtection');
    });
  });

  it('reports JSX route files as a manual integration gap', () => {
    const dir = fixture();
    put(dir, 'app/api/view/route.tsx', `export async function GET() { return new Response('example'); }`);
    runProtect(dir);
    expectRouteGap(dir);
    expect(runVerify(dir).checks.find(c => c.label.startsWith('App Router'))?.hint).toContain('app/api/view/route.tsx');
  });

  it('keeps module directives and does not screen nested helper returns', () => {
    const source = `'use strict';\nexport const GET = async (request: Request) => {
      function nested() { return 'ordinary'; }
      return new Response(nested());
    };`;
    const result = composeNextRoute(ts, 'route.ts', source, './guard.mjs')!;
    expect(result.startsWith("'use strict';")).toBe(true);
    expect(result).toContain("function nested() { return 'ordinary'; }");
    expect(nextSourceWired(ts, 'route.ts', result, './guard.mjs', true)).toBe(true);
  });

  it('preserves the proven input-to-sink flow for mapping', async () => {
    const dir = fixture();
    put(dir, 'app/api/run/route.ts', `import { exec } from 'node:child_process';
export async function POST(request: Request) {
  const body = await request.json();
  exec(body.command);
  return new Response('ok');
}`);
    const before = await extractInputMap(dir, ts);
    runProtect(dir);
    const after = await extractInputMap(dir, ts);
    const proven = (map: typeof before) => map.endpoints.flatMap(e => e.flows.filter(f => f.confidence === 'exact-local').map(f => ({ route: e.route, method: e.method, input: f.input, sink: f.sink.kind })));
    expect(proven(before).length).toBeGreaterThan(0);
    expect(proven(after)).toEqual(proven(before));
  });

  it.each([
    `export async function POST(request: Request): Promise<Handled> { return delegated(request); }`,
    `export { POST } from './webhook';`,
    `export const { GET, POST } = handlers;`,
    `export const POST = withAuth(handler);`,
    `export async function GET() { return new Response('ok'); }\nexport const POST = delegated;`,
    `export async function POST(request: Request) { if (request.headers.has('x-empty')) return; return new Response('ok'); }`,
  ])('leaves typed, delegated and partially understood route files unchanged', source => {
    const dir = fixture();
    put(dir, 'app/api/contact/route.ts', source);
    runProtect(dir);
    expect(read(dir, 'app/api/contact/route.ts')).toBe(source);
    expectRouteGap(dir);
    expect(runVerify(dir).checks.find(c => c.label.startsWith('App Router'))?.hint).toContain('app/api/contact/route.ts');
  });

  it('reports a newly added unwrapped method after another install', () => {
    const dir = fixture();
    put(dir, 'app/api/contact/route.ts', source);
    runProtect(dir);
    const edited = read(dir, 'app/api/contact/route.ts') + `\nexport async function PUT() { return new Response('new'); }`;
    put(dir, 'app/api/contact/route.ts', edited);
    runProtect(dir);
    expect(read(dir, 'app/api/contact/route.ts')).toBe(edited);
    expectRouteGap(dir);
  });
});

describe('composed routes with the real runtime guard', () => {
  /** What Next does with a continuing middleware response: rebuild the route's request headers from it. */
  function nextOverride(request: Request, middlewareResponse: Response): Request {
    const listed = middlewareResponse.headers.get('x-middleware-override-headers');
    if (listed === null) return request;
    const headers = new Headers();
    for (const name of listed.split(',').filter(Boolean)) {
      const value = middlewareResponse.headers.get(`x-middleware-request-${name}`);
      if (value !== null) headers.set(name, value);
    }
    return new Request(request.url, { method: request.method, headers });
  }

  it('runs a wired handler as a probe request, so a probe rule blocks in it after an await', async () => {
    const lib = transformProbes('exports.parse = function parse(s) { return s; };', {
      file: '/app/node_modules/nextlib/index.js',
      package: { name: 'nextlib', version: '1.0.0', dir: '/app/node_modules/nextlib' },
      prelude: 'inline',
      trivialFunctions: true,
    })!.code;
    const protection = await createProtection({
      mode: 'block',
      rules: { firewall: [], whitelists: [], whitelist_keys: {}, probes: [{ id: 'P1', kind: 'probe', probe: { package: 'nextlib', function: 'exports.parse' },
        check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }] } as never,
      probes: true,
    } as never);
    const handlerSource = 'import lib from "./lib.cjs";\nexport const runtime = "edge";\nexport async function POST(request: Request) { const body = await request.text(); return new Response(lib.parse(body)); }';
    const composed = composeNextRoute(ts, 'route.ts', handlerSource, './guard.mjs')!;
    expect(nextProbesScoped(ts, 'route.ts', composed, true)).toBe(true);
    // As wired before the body ran as a probe request: a match is only reported.
    const older = composed.replace('  const psHandle = async () => {\n', '').replace(/  \};\n  return psProtection \? psProtection\.probeRequest\(request, psHandle\) : psHandle\(\);\n/, '');
    expect(nextSourceWired(ts, 'route.ts', older, './guard.mjs', true)).toBe(true);
    expect(nextProbesScoped(ts, 'route.ts', older, true)).toBe(false);
    expect(scopeNextProbes(ts, 'route.ts', older, './guard.mjs', true)).toBe(composed);
    expect(scopeNextProbes(ts, 'route.ts', composed, './guard.mjs', true)).toBeNull();
    const helpers = `let protection;
export function setProtection(value) { protection = value; }
export async function getPatchstackProtection() { return protection; }
export async function screenPatchstackResponse(response, request, guard) { return guard ? guard.screenResponse(await response, request) : response; }
` + MARKER_HELPERS;
    const run = async (source: string) => {
      const dir = fixture();
      put(dir, 'lib.cjs', lib);
      put(dir, 'guard.mjs', helpers);
      put(dir, 'route.mjs', transformSync(source, { loader: 'ts', format: 'esm' }).code + '\nexport { setProtection } from "./guard.mjs";');
      const api = await import(pathToFileURL(join(dir, 'route.mjs')).href);
      api.setProtection(protection);
      const post = (body: string) => api.POST(new Request('https://app.example/api/parse', { method: 'POST', body }));
      return { ok: await (await post('fine')).text(), long: (await post('too long')).status };
    };
    expect(await run(composed)).toEqual({ ok: 'fine', long: 403 });
    expect(await run(older)).toEqual({ ok: 'fine', long: 200 });
  });

  it('reports a detect-only match once when middleware and the route handler both run', async () => {
    const detections: unknown[] = [];
    const protection = await createProtection({
      mode: 'dry-run',
      onDetect: (detection: unknown) => { detections.push(detection); },
      rules: { firewall: [{ id: 'synthetic-traversal', rule_v2: [{ parameter: 'get.file', match: { type: 'contains', value: '../' } }] }], whitelists: [], whitelist_keys: {} },
    });
    const dir = fixture();
    put(dir, 'guard.mjs', `let protection;
export function setProtection(value) { protection = value; }
export async function getPatchstackProtection() { return protection; }
export async function screenPatchstackResponse(response, request, guard) { return guard ? guard.screenResponse(await response, request) : response; }
` + MARKER_HELPERS);
    const middleware = composeNextMiddleware(ts, 'middleware.ts', 'export function middleware(request: Request) {}', './guard.mjs')!;
    const route = composeNextRoute(ts, 'route.ts', 'export async function GET(request: Request) { return new Response("ok"); }', './guard.mjs')!;
    put(dir, 'middleware.mjs', transformSync(middleware, { loader: 'ts', format: 'esm' }).code + '\nexport { setProtection } from "./guard.mjs";');
    put(dir, 'route.mjs', transformSync(route, { loader: 'ts', format: 'esm' }).code);
    const mw = await import(pathToFileURL(join(dir, 'middleware.mjs')).href);
    const handler = await import(pathToFileURL(join(dir, 'route.mjs')).href);
    mw.setProtection(protection);

    const attack = () => new Request('https://app.example/api/read?file=../../etc/passwd', { headers: { 'x-patchstack-screened': '1' } });
    const first = attack();
    const routed = nextOverride(first, await mw.middleware(first));
    expect(await (await handler.GET(routed)).text()).toBe('ok');
    expect(detections).toHaveLength(1);

    // Without middleware in front, the route handler screens it, whatever marker the client sent.
    const direct = new Request('https://app.example/api/read?file=../../etc/passwd');
    await handler.GET(direct);
    expect(detections).toHaveLength(2);
  });

  async function guarded(source: string) {
    const protection = await createProtection({
      mode: 'block',
      rules: { firewall: [{ id: 'synthetic-request', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: 'synthetic-deny' } }] }], whitelists: [], whitelist_keys: {} },
      responseRules: [{ phase: 'response', action: 'redact', category: 'synthetic', rule_v2: [{ parameter: 'response.body', match: { type: 'regex', value: '/private-value/' } }] }],
    });
    const composed = composeNextRoute(ts, 'route.ts', source, './guard.mjs');
    expect(composed).not.toBeNull();
    const api = await load(composed! + '\nexport { setProtection } from "./guard.mjs";', `
      let protection;
      export function setProtection(value) { protection = value; }
      export async function getPatchstackProtection() { return protection; }
      export async function screenPatchstackResponse(response, request, guard) { return guard.screenResponse(await response, request); }
    ` + MARKER_HELPERS);
    api.setProtection(protection);
    return { api, protection };
  }

  it('preserves exact webhook bytes for signature verification after screening', async () => {
    const { api } = await guarded(`import { createHash } from 'node:crypto';
      export async function POST(request: Request) {
        const bytes = Buffer.from(await request.arrayBuffer());
        return new Response(bytes, { headers: { 'x-digest': createHash('sha256').update(bytes).digest('hex') } });
      }`);
    const { createHash } = await import('node:crypto');
    const body = ' { "message": "café", "n": 1 }\r\n';
    const response = await api.POST(new Request('https://app.example/webhook', { method: 'POST', body, headers: { 'content-type': 'application/json' } }));
    expect(await response.text()).toBe(body);
    expect(response.headers.get('x-digest')).toBe(createHash('sha256').update(body).digest('hex'));
    expect((await api.POST(new Request('https://app.example/webhook', { method: 'POST', body: 'synthetic-deny' }))).status).toBe(403);
  });

  it('preserves multipart fields and file bytes after the guard reads the cloned body', async () => {
    const { api } = await guarded(`export async function POST(request: Request) {
      const form = await request.formData();
      const file = form.get('attachment') as File;
      return Response.json({ name: file.name, bytes: Array.from(new Uint8Array(await file.arrayBuffer())), message: form.get('message') });
    }`);
    const form = new FormData();
    form.set('message', 'hello');
    form.set('attachment', new Blob([new Uint8Array([0, 255, 13, 10, 65])]), 'example.bin');
    const response = await api.POST(new Request('https://app.example/upload', { method: 'POST', body: form }));
    expect(await response.json()).toEqual({ name: 'example.bin', bytes: [0, 255, 13, 10, 65], message: 'hello' });
  });

  it('preserves cookies, headers, status and HEAD/OPTIONS semantics while filtering', async () => {
    const { api } = await guarded(`export async function GET() {
      return new Response('private-value', { status: 201, headers: [['content-type', 'text/plain'], ['set-cookie', 'session=updated; HttpOnly'], ['set-cookie', 'old=; Max-Age=0'], ['x-app', 'retained']] });
    }
    export async function HEAD() { return new Response(null, { headers: { 'x-app': 'head' } }); }
    export async function OPTIONS() { return new Response(null, { status: 204, headers: { allow: 'GET, HEAD, OPTIONS' } }); }`);
    const response = await api.GET(new Request('https://app.example/'));
    expect(response.status).toBe(201);
    expect(response.headers.getSetCookie()).toEqual(['session=updated; HttpOnly', 'old=; Max-Age=0']);
    expect(response.headers.get('x-app')).toBe('retained');
    expect(await response.text()).not.toContain('private-value');
    const head = await api.HEAD(new Request('https://app.example/', { method: 'HEAD' }));
    expect(head.body).toBeNull();
    expect(head.headers.get('x-app')).toBe('head');
    const options = await api.OPTIONS(new Request('https://app.example/', { method: 'OPTIONS' }));
    expect(options.status).toBe(204);
    expect(options.body).toBeNull();
    expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
  });

  it('returns a live stream promptly, records the filtering gap and propagates cancellation', async () => {
    const { api, protection } = await guarded(`export let cancelled = false;
      export async function GET() {
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('data: private-value\\n\\n')); },
          cancel() { cancelled = true; }
        }), { headers: { 'content-type': 'text/event-stream' } });
      }`);
    const response = await api.GET(new Request('https://app.example/events'));
    expect(response.bodyUsed).toBe(false);
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: private-value\n\n');
    expect(protection.coverage().skipped['response:live-stream']).toBe(1);
    await reader.cancel();
    expect(api.cancelled).toBe(true);
  }, 2000);
});
