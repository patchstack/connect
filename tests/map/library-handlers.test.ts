import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildInputMap } from '../../src/map/index.js';
import { LIBRARY_ROUTE_TABLES } from '../../src/map/capabilities.js';
import { registrationPrefix } from '../../src/map/library-handlers.js';
import { admittedRange, ceilingAfter, inside } from '../../src/map/package-versions.js';
import { compareVersions } from '../../src/normalize.js';
import { catchAllRoute } from '../../src/map/routes.js';

// Handlers a library call builds rather than the app writing them: Next.js route files whose method exports
// are what a call returned, routers mounting such a handler, and the fixed route tables some of those
// handlers serve under their mount point.

const dirs: string[] = [];
function tree(files: Record<string, string>, dependencies: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'library-handlers-'));
  dirs.push(dir);
  // A repository root: nothing above the fixture is read as its workspace.
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { next: '^15', express: '^4', ...dependencies } }));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function mapOf(files: Record<string, string>, dependencies?: Record<string, string>) {
  const { map, error }: any = await buildInputMap(tree(files, dependencies));
  if (!map) throw new Error(error);
  return map;
}

/** A package-lock.json installing `installed` (name to version, or to several versions) and the fixture's other dependencies. */
function npmLock(dependencies: Record<string, string>, installed: Record<string, string | string[]>): string {
  const packages: Record<string, unknown> = { '': { dependencies: { next: '^15', express: '^4', ...dependencies } }, 'node_modules/next': { version: '15.0.0' }, 'node_modules/express': { version: '4.21.0' } };
  for (const [name, versions] of Object.entries(installed)) {
    const [top, ...nested] = ([] as string[]).concat(versions);
    packages[`node_modules/${name}`] = { version: top };
    nested.forEach((version, i) => { packages[`node_modules/nested-${i}/node_modules/${name}`] = { version }; });
  }
  return JSON.stringify({ lockfileVersion: 3, packages });
}

const lines = (...l: string[]) => l.join('\n');
const endpointLines = (map: any, kind?: string) => map.endpoints
  .filter((e: any) => kind === undefined || e.entryKind === kind)
  .map((e: any) => `${e.method ?? '*'} ${e.route ?? '<none>'}`)
  .sort();
const tableRoutes = (map: any) => endpointLines(map, 'library-route');
const handlerCalls = (map: any) => map.endpoints
  .filter((e: any) => e.handlerCall)
  .map((e: any) => ({ method: e.method, route: e.route, entryKind: e.entryKind, handlerCall: e.handlerCall }))
  .sort((a: any, b: any) => `${a.route} ${a.method}`.localeCompare(`${b.route} ${b.method}`));

const BETTER_AUTH = '~1.7.0';
const AUTH_LIB = (options = `{ emailAndPassword: { enabled: true } }`) => lines(
  `import { betterAuth } from 'better-auth';`,
  `export const auth = betterAuth(${options});`,
);
const NEXT_AUTH_ROUTE = lines(
  `import { auth } from '@/lib/auth';`,
  `import { toNextJsHandler } from 'better-auth/next-js';`,
  `export const { GET, POST } = toNextJsHandler(auth);`,
);
const TSCONFIG = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./*'] } } });

const table = (pkg: string) => LIBRARY_ROUTE_TABLES.find((t) => t.package === pkg)!;
/** The core routes a table lists, as `METHOD path`, for an app on `version` of the table's package, without routes an option turns on unless `withOptions`. */
const routesAt = (pkg: string, prefix: string, version: string, methods?: string[], withOptions = false) => table(pkg).routes
  .filter((r: any) => withOptions || !r.whenOption)
  .filter((r: any) => {
    const since = r.since?.[pkg];
    const until = r.until?.[pkg];
    return (!since || compareVersions(version, since) >= 0) && (!until || compareVersions(version, until) < 0);
  })
  .filter((r) => !methods || methods.includes(r.method))
  .map((r) => `${r.method} ${prefix}${r.path}`)
  .sort();
const LATEST = '1.7.0';

describe('Next.js route files whose method exports are not functions written in place', () => {
  it('emits an endpoint per destructured method export, with the file route', async () => {
    const map = await mapOf({
      'app/api/upload/route.ts': lines(
        `import { createRouteHandler } from 'uploadthing/next';`,
        `import { fileRouter } from './core';`,
        `export const { GET, POST } = createRouteHandler({ router: fileRouter });`,
      ),
      'app/api/upload/core.ts': `export const fileRouter = {};`,
    });
    expect(handlerCalls(map)).toEqual([
      { method: 'GET', route: '/api/upload', entryKind: 'route-handler', handlerCall: { package: 'uploadthing/next', api: 'createRouteHandler' } },
      { method: 'POST', route: '/api/upload', entryKind: 'route-handler', handlerCall: { package: 'uploadthing/next', api: 'createRouteHandler' } },
    ]);
    const ep = map.endpoints[0];
    expect(ep).toMatchObject({ inputs: [], sinks: [], flows: [], inputsResolved: false, file: 'app/api/upload/route.ts' });
    expect(map.coverage.notes.join(' ')).toContain('2 route(s) are served by a handler a library call built');
    expect(map.coverage.notes.join(' ')).not.toContain('declare an input validator');
  });

  it('emits an endpoint for `export const GET = factory(config)` and for a const holding a call result', async () => {
    const map = await mapOf({
      'app/api/[...slug]/route.ts': lines(
        `import config from '@payload-config';`,
        `import { REST_GET, REST_POST } from '@payloadcms/next/routes';`,
        `export const GET = REST_GET(config);`,
        `const post = REST_POST(config);`,
        `export const POST = post;`,
      ),
    });
    expect(handlerCalls(map)).toEqual([
      { method: 'GET', route: '/api/:slug', entryKind: 'route-handler', handlerCall: { package: '@payloadcms/next/routes', api: 'REST_GET' } },
      { method: 'POST', route: '/api/:slug', entryKind: 'route-handler', handlerCall: { package: '@payloadcms/next/routes', api: 'REST_POST' } },
    ]);
    expect(map.endpoints.every((e: any) => e.routeDynamic === true)).toBe(true);
  });

  it('reads `export { handler as GET }` as a function when the handler is one, here or one import away', async () => {
    const map = await mapOf({
      'app/api/local/route.ts': lines(
        `const handler = async (req: Request) => { const { searchParams } = new URL(req.url); return Response.json({ q: searchParams.get('q') }); };`,
        `export { handler as GET, handler as POST };`,
      ),
      'app/api/imported/route.ts': lines(
        `import { handler } from './impl';`,
        `export { handler as GET };`,
      ),
      'app/api/imported/impl.ts': `export async function handler(req: Request) { return new Response('ok'); }`,
    });
    const eps = map.endpoints.filter((e: any) => e.entryKind === 'route-handler')
      .map((e: any) => `${e.entryKind} ${e.method} ${e.route} ${e.file} ${e.handlerCall ? 'call' : 'fn'}`).sort();
    expect(eps).toEqual([
      'route-handler GET /api/imported app/api/imported/impl.ts fn',
      'route-handler GET /api/local app/api/local/route.ts fn',
      'route-handler POST /api/local app/api/local/route.ts fn',
    ]);
  });

  it('reads `export { handler as GET }` and `export { GET } from` as a handler a call built', async () => {
    const map = await mapOf({
      'app/api/trpc/[trpc]/route.ts': lines(
        `import { fetchRequestHandler } from '@trpc/server/adapters/fetch';`,
        `import { makeHandler } from '@/server/handler';`,
        `const handler = makeHandler(fetchRequestHandler);`,
        `export { handler as GET, handler as POST };`,
      ),
      'server/handler.ts': `export function makeHandler(x: any) { return x; }`,
      'app/api/hooks/route.ts': `export { GET, POST } from '@/server/hooks';`,
      'server/hooks.ts': lines(
        `import { serve } from 'inngest/next';`,
        `export const { GET, POST, PUT } = serve({ client: {}, functions: [] });`,
      ),
      'tsconfig.json': TSCONFIG,
    });
    expect(handlerCalls(map)).toEqual([
      { method: 'GET', route: '/api/hooks', entryKind: 'route-handler', handlerCall: { package: 'inngest/next', api: 'serve' } },
      { method: 'POST', route: '/api/hooks', entryKind: 'route-handler', handlerCall: { package: 'inngest/next', api: 'serve' } },
      { method: 'GET', route: '/api/trpc/:trpc', entryKind: 'route-handler', handlerCall: { api: 'makeHandler' } },
      { method: 'POST', route: '/api/trpc/:trpc', entryKind: 'route-handler', handlerCall: { api: 'makeHandler' } },
    ]);
  });

  it('emits a Pages Router default export built by a call, for every method', async () => {
    const map = await mapOf({
      'pages/api/graphql.ts': lines(
        `import { startServerAndCreateNextHandler } from '@as-integrations/next';`,
        `import { server } from '../../lib/server';`,
        `export default startServerAndCreateNextHandler(server);`,
      ),
      'lib/server.ts': `export const server = {};`,
    });
    expect(handlerCalls(map)).toEqual([
      { method: undefined, route: '/api/graphql', entryKind: 'route-handler', handlerCall: { package: '@as-integrations/next', api: 'startServerAndCreateNextHandler' } },
    ]);
  });

  it('maps no default export of an App Router or SvelteKit route file, which the framework does not serve', async () => {
    const map = await mapOf({
      'lib/auth.ts': AUTH_LIB(),
      'app/api/auth/[...nextauth]/route.ts': lines(`import NextAuth from 'next-auth';`, `export default NextAuth({ providers: [] });`),
      'app/api/node/[...all]/route.ts': lines(`import { toNodeHandler } from 'better-auth/node';`, `import { auth } from '@/lib/auth';`, `export default toNodeHandler(auth);`),
      'src/routes/api/[...rest]/+server.ts': lines(`import { make } from 'some-lib';`, `export default make();`),
      // An App Router route under a folder named `pages/api` is still an App Router route.
      'app/pages/api/auth/[...all]/route.ts': lines(`import { toNodeHandler } from 'better-auth/node';`, `import { auth } from '@/lib/auth';`, `export default toNodeHandler(auth);`),
      'tsconfig.json': TSCONFIG,
    }, { 'next-auth': '^4.24.0', 'better-auth': BETTER_AUTH });
    expect(map.endpoints).toEqual([]);
  });

  it('records a method export it cannot follow as an endpoint with no handler origin', async () => {
    const map = await mapOf({
      'app/api/x/route.ts': lines(
        `let impl: any;`,
        `export const GET = impl;`,
      ),
    });
    expect(handlerCalls(map)).toEqual([{ method: 'GET', route: '/api/x', entryKind: 'route-handler', handlerCall: {} }]);
  });

  it('leaves files without method exports and non-method exports alone', async () => {
    const map = await mapOf({
      'app/api/x/route.ts': lines(
        `import { make } from 'some-lib';`,
        `export const { handler, config } = make();`,
        `export const revalidate = make();`,
        `export { handler as default };`,
      ),
      'lib/util.ts': lines(
        `import { make } from 'some-lib';`,
        `export const helper = make();`,
      ),
    });
    expect(map.endpoints).toEqual([]);
  });
});

describe('library handlers mounted on a router', () => {
  it('emits a route method mount whose handler a library call built', async () => {
    const map = await mapOf({
      'server.js': lines(
        `const express = require('express');`,
        `const { createHandler } = require('graphql-http/lib/use/express');`,
        `const app = express();`,
        `app.all('/graphql', createHandler({ schema: {} }));`,
        `const hooks = require('some-webhook-lib');`,
        `app.post('/hook', hooks.handler());`,
      ),
    });
    expect(handlerCalls(map)).toEqual([
      { method: undefined, route: '/graphql', entryKind: 'route-registration', handlerCall: { package: 'graphql-http/lib/use/express', api: 'createHandler' } },
      { method: 'POST', route: '/hook', entryKind: 'route-registration', handlerCall: { package: 'some-webhook-lib', api: 'handler' } },
    ]);
    expect(map.coverage.notes.join(' ')).not.toContain('could not be traced statically');
  });

  it('emits `use` mounts of known library handlers, under the router prefix', async () => {
    const map = await mapOf({
      'server.ts': lines(
        `import express from 'express';`,
        `import * as trpcExpress from '@trpc/server/adapters/express';`,
        `import { expressMiddleware } from '@apollo/server/express4';`,
        `import { serve } from 'inngest/express';`,
        `import { api } from './api';`,
        `const app = express();`,
        `app.use('/trpc', trpcExpress.createExpressMiddleware({ router: {} as any }));`,
        `app.use('/graphql', express.json(), expressMiddleware({} as any));`,
        `app.use('/api/inngest', serve({ client: {} as any, functions: [] }));`,
        `app.use('/v1', api);`,
      ),
      'api.ts': lines(
        `import express from 'express';`,
        `import { createRouteHandler } from 'uploadthing/express';`,
        `export const api = express.Router();`,
        `api.use('/uploads', createRouteHandler({ router: {} as any }));`,
      ),
    });
    expect(endpointLines(map)).toEqual(['* /api/inngest', '* /graphql', '* /trpc', '* /v1/uploads']);
    expect(handlerCalls(map).map((h: any) => `${h.handlerCall.package} ${h.handlerCall.api}`).sort()).toEqual([
      '@apollo/server/express4 expressMiddleware',
      '@trpc/server/adapters/express createExpressMiddleware',
      'inngest/express serve',
      'uploadthing/express createRouteHandler',
    ]);
  });

  it('makes no endpoint of path-scoped middleware, a computed path or a local factory', async () => {
    const map = await mapOf({
      'server.js': lines(
        `const express = require('express');`,
        `const cors = require('cors');`,
        `const rateLimit = require('express-rate-limit');`,
        `const { createExpressMiddleware } = require('@trpc/server/adapters/express');`,
        `const app = express();`,
        `const local = () => (req, res) => res.send('x');`,
        `app.use('/api', cors());`,
        `app.use('/api', rateLimit({ max: 5 }));`,
        `app.use('/static', express.static('public'));`,
        `app.use(process.env.TRPC_PATH, createExpressMiddleware({ router: {} }));`,
        `app.use('/trpc', createExpressMiddleware);`,
        `app.get('/local', local());`,
      ),
    });
    expect(map.endpoints).toEqual([]);
  });

  it('makes no endpoint of middleware registered as the last handler of a route', async () => {
    const map = await mapOf({
      'server.js': lines(
        `const express = require('express');`,
        `const cors = require('cors');`,
        `const bodyParser = require('body-parser');`,
        `const app = express();`,
        `app.post('/y', express.json());`,
        `app.get('/z', cors());`,
        `app.put('/w', bodyParser.urlencoded({ extended: true }));`,
        `app.all('/files/*', express.static('public'));`,
      ),
    }, { cors: '^2', 'body-parser': '^1' });
    expect(map.endpoints).toEqual([]);
    expect(map.coverage.notes.join(' ')).not.toContain('could not be traced statically');
  });

  it('takes a package call passed to an HTTP client for no handler', async () => {
    const map = await mapOf({
      'src/api.ts': lines(
        `import axios from 'axios';`,
        `import qs from 'qs';`,
        `import { serialize } from 'object-to-formdata';`,
        `const api = axios.create({ baseURL: '/' });`,
        `export const login = (body) => axios.post('/api/login', qs.stringify(body));`,
        `export const upload = (body) => api.put('/api/upload', serialize(body));`,
      ),
    }, { axios: '^1', qs: '^6' });
    expect(map.endpoints).toEqual([]);
  });
});

describe('better-auth route table', () => {
  it('emits the core routes under the default base path from a Next catch-all route', async () => {
    const map = await mapOf({ 'lib/auth.ts': AUTH_LIB(), 'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE, 'tsconfig.json': TSCONFIG }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(map)).toEqual(routesAt('better-auth', '/api/auth', LATEST, ['GET', 'POST']));
    expect(handlerCalls(map)).toEqual(['GET', 'POST'].map((method) => ({
      method, route: '/api/auth/:all', entryKind: 'route-handler',
      handlerCall: { package: 'better-auth/next-js', api: 'toNextJsHandler', registrar: 'better-auth' },
    })));
    const signIn = map.endpoints.find((e: any) => e.route === '/api/auth/sign-in/email');
    expect(signIn).toMatchObject({
      entryKind: 'library-route', method: 'POST', file: 'app/api/auth/[...all]/route.ts',
      libraryRoute: { package: 'better-auth', api: 'betterAuth', operation: 'signInEmail' },
      sinks: [], flows: [],
    });
    expect(signIn.inputs.map((i: any) => [i.id, i.runtimeParameter, i.requiresCapability])).toEqual([['get:*', 'query', 'deep-key'], ['post:*', 'body', 'deep-key']]);
    expect(map.endpoints.find((e: any) => e.route === '/api/auth/callback/:id' && e.method === 'GET')).toMatchObject({ routeDynamic: true });
  });

  const NEXT_FILES = { 'lib/auth.ts': AUTH_LIB(), 'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE, 'tsconfig.json': TSCONFIG };

  it('gates routes on every version a declared range admits, and emits none with no declared version', async () => {
    const old = await mapOf(NEXT_FILES, { 'better-auth': '~1.0.0' });
    expect(tableRoutes(old)).toEqual(routesAt('better-auth', '/api/auth', '1.0.0', ['GET', 'POST']));
    expect(tableRoutes(old)).toContain('POST /api/auth/forget-password');
    expect(tableRoutes(old)).not.toContain('POST /api/auth/request-password-reset');
    expect(tableRoutes(old)).not.toContain('GET /api/auth/delete-user/callback');
    const mid = await mapOf(NEXT_FILES, { 'better-auth': '~1.3.4' });
    expect(tableRoutes(mid)).toContain('POST /api/auth/request-password-reset');
    expect(tableRoutes(mid)).toContain('POST /api/auth/forget-password');
    expect(tableRoutes(mid)).toContain('POST /api/auth/account-info');
    expect(tableRoutes(mid)).not.toContain('GET /api/auth/account-info');
    expect(tableRoutes(mid)).not.toContain('POST /api/auth/update-session');
    expect(tableRoutes(mid)).not.toContain('POST /api/auth/get-session');
    const later = await mapOf(NEXT_FILES, { 'better-auth': '>=1.4.11 <1.5.0' });
    expect(tableRoutes(later)).toContain('GET /api/auth/account-info');
    expect(tableRoutes(later)).toContain('POST /api/auth/verify-password');
    expect(tableRoutes(later)).not.toContain('POST /api/auth/account-info');
    expect(tableRoutes(later)).not.toContain('POST /api/auth/forget-password');
    // A range spanning the release that removed a route: some admitted version does not serve it.
    const spanning = await mapOf(NEXT_FILES, { 'better-auth': '>=1.3.4 <1.5.0' });
    expect(tableRoutes(spanning)).not.toContain('POST /api/auth/forget-password');
    expect(tableRoutes(spanning)).not.toContain('GET /api/auth/account-info');
    expect(tableRoutes(spanning)).toContain('POST /api/auth/sign-in/email');
    for (const declared of [undefined, 'latest', '*', '>=1.3.0']) {
      const map = await mapOf(NEXT_FILES, declared ? { 'better-auth': declared } : {});
      expect(tableRoutes(map)).toEqual([]);
      expect(handlerCalls(map)[0].handlerCall.pathDynamic).toBe(true);
    }
  });

  it('emits no routes from a range that admits a release past the minor read, unless the lockfile installs one inside it', async () => {
    // `^1.5.0` admits 1.8.0 and later, whose routes were never read.
    for (const range of ['^1.5.0', '^1.7.0', '1.x']) {
      const map = await mapOf(NEXT_FILES, { 'better-auth': range });
      expect(tableRoutes(map)).toEqual([]);
      expect(handlerCalls(map)[0].handlerCall.pathDynamic).toBe(true);
    }
    expect(tableRoutes(await mapOf(NEXT_FILES, { 'better-auth': '~1.6.2' }))).toEqual(routesAt('better-auth', '/api/auth', '1.6.2', ['GET', 'POST']));
    // The installed version decides, whatever the range.
    const locked = await mapOf({ ...NEXT_FILES, 'package-lock.json': npmLock({ 'better-auth': '^1.5.0' }, { 'better-auth': '1.7.3' }) }, { 'better-auth': '^1.5.0' });
    expect(tableRoutes(locked)).toEqual(routesAt('better-auth', '/api/auth', '1.7.3', ['GET', 'POST']));
    const lockedOld = await mapOf({ ...NEXT_FILES, 'package-lock.json': npmLock({ 'better-auth': '^1.2.0' }, { 'better-auth': '1.2.4' }) }, { 'better-auth': '^1.2.0' });
    expect(tableRoutes(lockedOld)).toEqual(routesAt('better-auth', '/api/auth', '1.2.4', ['GET', 'POST']));
    expect(tableRoutes(lockedOld)).not.toContain('POST /api/auth/refresh-token');
    const lockedNew = await mapOf({ ...NEXT_FILES, 'package-lock.json': npmLock({ 'better-auth': '^1.7.0' }, { 'better-auth': '1.8.1' }) }, { 'better-auth': '^1.7.0' });
    expect(tableRoutes(lockedNew)).toEqual([]);
    // A stale lockfile, or one written for another app, installs a version the declared range does not admit: the range decides.
    const stale = await mapOf({ ...NEXT_FILES, 'package-lock.json': npmLock({ 'better-auth': '~1.5.0' }, { 'better-auth': '1.3.34' }) }, { 'better-auth': '~1.5.0' });
    expect(tableRoutes(stale)).toEqual(routesAt('better-auth', '/api/auth', '1.5.0', ['GET', 'POST']));
    expect(tableRoutes(stale)).not.toContain('POST /api/auth/forget-password');
    const staleWide = await mapOf({ ...NEXT_FILES, 'package-lock.json': npmLock({ 'better-auth': '^1.5.0' }, { 'better-auth': '1.3.34' }) }, { 'better-auth': '^1.5.0' });
    expect(tableRoutes(staleWide)).toEqual([]);
    // Two installed copies: a route holds only if both serve it.
    const twoCopies = await mapOf({ ...NEXT_FILES, 'package-lock.json': npmLock({ 'better-auth': '^1.2.0' }, { 'better-auth': ['1.7.3', '1.2.4'] }) }, { 'better-auth': '^1.2.0' });
    const newer = routesAt('better-auth', '/api/auth', '1.7.3', ['GET', 'POST']);
    expect(tableRoutes(twoCopies)).toEqual(routesAt('better-auth', '/api/auth', '1.2.4', ['GET', 'POST']).filter((r) => newer.includes(r)));
    expect(tableRoutes(twoCopies)).not.toContain('POST /api/auth/forget-password');
  });

  it('takes no installed version from a lockfile above an app that declares a range it does not admit', async () => {
    const map = await mapOf({
      'package-lock.json': npmLock({ 'better-auth': '~1.3.0' }, { 'better-auth': '1.3.34' }),
      'apps/a/package.json': JSON.stringify({ dependencies: { 'better-auth': '~1.6.0' } }),
      'apps/a/lib/auth.ts': AUTH_LIB(),
      'apps/a/app/api/auth/[...all]/route.ts': lines(`import { auth } from '../../../../lib/auth';`, `import { toNextJsHandler } from 'better-auth/next-js';`, `export const { GET, POST } = toNextJsHandler(auth);`),
    }, { 'better-auth': '~1.3.0' });
    expect(tableRoutes(map)).toEqual(routesAt('better-auth', '/api/auth', '1.6.0', ['GET', 'POST']));
    expect(tableRoutes(map)).not.toContain('POST /api/auth/forget-password');
  });

  it('reads the installed version from a pnpm, yarn or bun lockfile', async () => {
    const pnpm = lines(
      `lockfileVersion: '9.0'`,
      ``,
      `importers:`,
      `  .:`,
      `    dependencies:`,
      `      better-auth:`,
      `        specifier: ^1.5.0`,
      `        version: 1.7.3`,
      `      express:`,
      `        specifier: ^4`,
      `        version: 4.21.0`,
      `      next:`,
      `        specifier: ^15`,
      `        version: 15.0.0`,
      ``,
      `packages:`,
      `  better-auth@1.7.3:`,
      `    resolution: {integrity: sha512-x}`,
      `  express@4.21.0:`,
      `    resolution: {integrity: sha512-x}`,
      `  next@15.0.0:`,
      `    resolution: {integrity: sha512-x}`,
      ``,
    );
    const yarn = lines(
      `# yarn lockfile v1`,
      ``,
      `better-auth@^1.5.0:`,
      `  version "1.7.3"`,
      ``,
      `express@^4:`,
      `  version "4.21.0"`,
      ``,
      `next@^15:`,
      `  version "15.0.0"`,
      ``,
    );
    const bun = JSON.stringify({
      lockfileVersion: 1,
      workspaces: { '': { dependencies: { 'better-auth': '^1.5.0', express: '^4', next: '^15' } } },
      packages: { 'better-auth': ['better-auth@1.7.3', '', {}, 'sha512-x'], express: ['express@4.21.0', '', {}, 'sha512-x'], next: ['next@15.0.0', '', {}, 'sha512-x'] },
    });
    for (const [name, text] of [['pnpm-lock.yaml', pnpm], ['yarn.lock', yarn], ['bun.lock', bun]]) {
      const map = await mapOf({ ...NEXT_FILES, [name!]: text! }, { 'better-auth': '^1.5.0' });
      expect(tableRoutes(map), name).toEqual(routesAt('better-auth', '/api/auth', '1.7.3', ['GET', 'POST']));
    }
  });

  it('emits no routes for a declared version outside the range read', async () => {
    for (const range of ['^0.8.0', '^2.0.0']) {
      const map = await mapOf({ 'lib/auth.ts': AUTH_LIB(), 'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE, 'tsconfig.json': TSCONFIG }, { 'better-auth': range });
      expect(tableRoutes(map)).toEqual([]);
      expect(handlerCalls(map)[0].handlerCall).toEqual({ package: 'better-auth/next-js', api: 'toNextJsHandler', registrar: 'better-auth', pathDynamic: true });
    }
  });

  it('filters the table to the methods the route file exports', async () => {
    const map = await mapOf({
      'lib/auth.ts': AUTH_LIB(),
      'app/api/auth/[...all]/route.ts': lines(
        `import { auth } from '@/lib/auth';`,
        `import { toNextJsHandler } from 'better-auth/next-js';`,
        `export const { GET } = toNextJsHandler(auth);`,
      ),
      'tsconfig.json': TSCONFIG,
    }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(map)).toEqual(routesAt('better-auth', '/api/auth', LATEST, ['GET']));
  });

  it('uses a literal basePath, and needs the route file to sit at it', async () => {
    const route = (dir: string) => ({ [`app${dir}/[...all]/route.ts`]: NEXT_AUTH_ROUTE });
    const custom = await mapOf({ 'lib/auth.ts': AUTH_LIB(`{ basePath: '/auth' }`), ...route('/auth'), 'tsconfig.json': TSCONFIG }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(custom)).toEqual(routesAt('better-auth', '/auth', LATEST, ['GET', 'POST']));
    const viaConst = await mapOf({ 'lib/auth.ts': lines(`const BASE = '/auth';`, AUTH_LIB(`{ basePath: BASE }`)), ...route('/auth'), 'tsconfig.json': TSCONFIG }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(viaConst)).toEqual(routesAt('better-auth', '/auth', LATEST, ['GET', 'POST']));
    // The library answers 404 outside its base path: a mismatch serves none of these routes.
    const mismatch = await mapOf({ 'lib/auth.ts': AUTH_LIB(`{ basePath: '/auth' }`), ...route('/api/auth'), 'tsconfig.json': TSCONFIG }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(mismatch)).toEqual([]);
    expect(handlerCalls(mismatch)[0].handlerCall.pathDynamic).toBe(true);
    const withPath = await mapOf({ 'lib/auth.ts': AUTH_LIB(`{ baseURL: 'https://example.com/custom' }`), ...route('/custom'), 'tsconfig.json': TSCONFIG }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(withPath)).toEqual(routesAt('better-auth', '/custom', LATEST, ['GET', 'POST']));
    // A base URL from the environment is taken to be an origin while the route file sits at the base path.
    const origin = await mapOf({ 'lib/auth.ts': AUTH_LIB(`{ baseURL: process.env.BETTER_AUTH_URL }`), ...route('/api/auth'), 'tsconfig.json': TSCONFIG }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(origin)).toEqual(routesAt('better-auth', '/api/auth', LATEST, ['GET', 'POST']));
  });

  it('emits the routes at the base path when the catch-all sits above it, unless the base URL comes from the environment', async () => {
    const above = (options: string, dir: string) => mapOf({ 'lib/auth.ts': AUTH_LIB(options), [`app${dir}/[...all]/route.ts`]: NEXT_AUTH_ROUTE, 'tsconfig.json': TSCONFIG }, { 'better-auth': BETTER_AUTH });
    for (const dir of ['', '/api']) {
      const literal = await above(`{ baseURL: 'https://example.com' }`, dir);
      expect(tableRoutes(literal)).toEqual(routesAt('better-auth', '/api/auth', LATEST, ['GET', 'POST']));
      // A path in BETTER_AUTH_URL would replace the base path, and this mount would serve the routes there.
      for (const options of [`{ emailAndPassword: { enabled: true } }`, `{ baseURL: process.env.BETTER_AUTH_URL }`, `{ basePath: '/api/auth' }`]) {
        const map = await above(options, dir);
        expect(tableRoutes(map)).toEqual([]);
        expect(handlerCalls(map).every((h: any) => h.handlerCall.pathDynamic)).toBe(true);
      }
    }
  });

  it('emits no routes for a computed base path, options it cannot read, or a route that is not a catch-all', async () => {
    const cases: Record<string, string>[] = [
      { 'lib/auth.ts': AUTH_LIB(`{ basePath: process.env.AUTH_BASE }`), 'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE },
      { 'lib/auth.ts': lines(`import { opts } from 'shared-config';`, AUTH_LIB(`{ ...opts }`)), 'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE },
      { 'lib/auth.ts': AUTH_LIB(`makeOptions()`), 'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE },
      { 'lib/auth.ts': AUTH_LIB(), 'app/api/auth/route.ts': NEXT_AUTH_ROUTE },
      { 'lib/auth.ts': AUTH_LIB(), 'app/api/[tenant]/auth/[...all]/route.ts': NEXT_AUTH_ROUTE },
      { 'lib/auth.ts': AUTH_LIB(`{ disabledPaths: DISABLED }`), 'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE },
    ];
    for (const files of cases) {
      const map = await mapOf({ ...files, 'tsconfig.json': TSCONFIG }, { 'better-auth': BETTER_AUTH });
      expect(tableRoutes(map)).toEqual([]);
      expect(handlerCalls(map).every((h: any) => h.handlerCall.registrar === 'better-auth' && h.handlerCall.pathDynamic)).toBe(true);
    }
  });

  it('reads options spread from a const it can follow, and drops literal disabledPaths', async () => {
    const map = await mapOf({
      'lib/shared.ts': `export const shared = { basePath: '/auth' } as const;`,
      'lib/auth.ts': lines(
        `import { betterAuth } from 'better-auth';`,
        `import { shared } from './shared';`,
        `const DISABLED = ['/sign-up/email'];`,
        `export const auth = betterAuth({ ...shared, disabledPaths: DISABLED });`,
      ),
      'app/auth/[...all]/route.ts': NEXT_AUTH_ROUTE,
      'tsconfig.json': TSCONFIG,
    }, { 'better-auth': BETTER_AUTH });
    const routes = tableRoutes(map);
    expect(routes).toContain('POST /auth/sign-in/email');
    expect(routes).not.toContain('POST /auth/sign-up/email');
  });

  it('adds the routes of plugins listed literally, and none for an unknown plugin', async () => {
    const map = await mapOf({
      'lib/auth.ts': lines(
        `import { betterAuth } from 'better-auth';`,
        `import { twoFactor, admin } from 'better-auth/plugins';`,
        `import { organization } from 'better-auth/plugins/organization';`,
        `import { apiKey } from '@better-auth/api-key';`,
        `import { passkey } from '@better-auth/passkey';`,
        `import { nextCookies } from 'better-auth/next-js';`,
        `export const auth = betterAuth({ plugins: [twoFactor(), admin({ defaultRole: 'user' }), organization(), apiKey(), passkey(), nextCookies()] });`,
      ),
      'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE,
      'tsconfig.json': TSCONFIG,
    }, { 'better-auth': BETTER_AUTH, '@better-auth/api-key': BETTER_AUTH });
    const byPlugin = new Map<string, number>();
    for (const e of map.endpoints.filter((x: any) => x.libraryRoute?.plugin)) byPlugin.set(e.libraryRoute.plugin, (byPlugin.get(e.libraryRoute.plugin) ?? 0) + 1);
    const count = (api: string, pkg: string) => table('better-auth').plugins!.find((p) => p.api === api && p.packages.includes(pkg as never))!.routes.length;
    expect(Object.fromEntries(byPlugin)).toEqual({
      twoFactor: count('twoFactor', 'better-auth/plugins'),
      admin: count('admin', 'better-auth/plugins'),
      organization: count('organization', 'better-auth/plugins'),
      apiKey: count('apiKey', '@better-auth/api-key'),
    });
    expect(tableRoutes(map)).toContain('POST /api/auth/two-factor/verify-totp');
    expect(tableRoutes(map)).toContain('POST /api/auth/api-key/create');
    // Organization routes registered only behind an option are left out.
    expect(tableRoutes(map)).not.toContain('POST /api/auth/organization/create-team');
  });

  it('reads a plugin list held by a const, and emits no routes for a spread or a computed list', async () => {
    const withPlugins = (plugins: string, pre = '') => ({
      'lib/auth.ts': lines(
        `import { betterAuth } from 'better-auth';`,
        `import { twoFactor } from 'better-auth/plugins';`,
        pre,
        `export const auth = betterAuth({ plugins: ${plugins} });`,
      ),
      'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE,
      'tsconfig.json': TSCONFIG,
    });
    const held = await mapOf(withPlugins('plugins', `const plugins = [twoFactor()];`), { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(held)).toContain('POST /api/auth/two-factor/enable');
    for (const [plugins, pre] of [
      ['[...extra, twoFactor()]', `const extra: any[] = [];`],
      ['plugins', `let plugins = [twoFactor()];`],
      ['plugins', `const plugins = [twoFactor()]; plugins.push(twoFactor());`],
      ['getPlugins()', ''],
    ]) {
      const map = await mapOf(withPlugins(plugins!, pre), { 'better-auth': BETTER_AUTH });
      expect(tableRoutes(map)).toEqual([]);
      expect(handlerCalls(map)[0].handlerCall.pathDynamic).toBe(true);
    }
  });

  it('recognizes auth.handler exported directly and passed to toNextJsHandler or a Pages Router toNodeHandler', async () => {
    const direct = await mapOf({
      'lib/auth.ts': AUTH_LIB(),
      'app/api/auth/[...all]/route.ts': lines(`import { auth } from '@/lib/auth';`, `export const GET = auth.handler;`, `export const POST = auth.handler;`),
      'tsconfig.json': TSCONFIG,
    }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(direct)).toEqual(routesAt('better-auth', '/api/auth', LATEST, ['GET', 'POST']));
    expect(handlerCalls(direct)[0].handlerCall).toEqual({ package: 'better-auth', api: 'betterAuth', registrar: 'better-auth' });
    const pages = await mapOf({
      'lib/auth.ts': AUTH_LIB(),
      'pages/api/auth/[...all].ts': lines(
        `import { toNodeHandler } from 'better-auth/node';`,
        `import { auth } from '../../../lib/auth';`,
        `export const config = { api: { bodyParser: false } };`,
        `export default toNodeHandler(auth.handler);`,
      ),
    }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(pages)).toEqual(routesAt('better-auth', '/api/auth', LATEST));
  });

  it('emits no routes for a handler handed the other kind of request object', async () => {
    const pages = await mapOf({
      'lib/auth.ts': AUTH_LIB(),
      'pages/api/auth/[...all].ts': lines(`import { auth } from '../../../lib/auth';`, `export default auth.handler;`),
    }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(pages)).toEqual([]);
    const appNode = await mapOf({
      'lib/auth.ts': AUTH_LIB(),
      'app/api/auth/[...all]/route.ts': lines(`import { auth } from '@/lib/auth';`, `import { toNodeHandler } from 'better-auth/node';`, `export const POST = toNodeHandler(auth);`),
      'tsconfig.json': TSCONFIG,
    }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(appNode)).toEqual([]);
  });

  it('emits no routes past the minor release the table was read from', async () => {
    for (const range of ['~1.8.0', '1.8.0']) {
      const map = await mapOf({ 'lib/auth.ts': AUTH_LIB(), 'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE, 'tsconfig.json': TSCONFIG }, { 'better-auth': range });
      expect(tableRoutes(map)).toEqual([]);
    }
  });

  it('gates plugin routes on the declared version', async () => {
    const files = {
      'lib/auth.ts': lines(`import { betterAuth } from 'better-auth';`, `import { organization } from 'better-auth/plugins';`, `export const auth = betterAuth({ plugins: [organization()] });`),
      'app/api/auth/[...all]/route.ts': NEXT_AUTH_ROUTE,
      'tsconfig.json': TSCONFIG,
    };
    expect(tableRoutes(await mapOf(files, { 'better-auth': '~1.6.0' }))).not.toContain('GET /api/auth/organization/get-organization');
    expect(tableRoutes(await mapOf(files, { 'better-auth': '~1.7.0' }))).toContain('GET /api/auth/organization/get-organization');
    expect(tableRoutes(await mapOf(files, { 'better-auth': '~1.3.3' }))).not.toContain('GET /api/auth/organization/list-members');
    expect(tableRoutes(await mapOf(files, { 'better-auth': '~1.3.4' }))).toContain('GET /api/auth/organization/list-members');
  });

  it('serves the API key delete route on DELETE before 1.2.5 and on POST from it', async () => {
    const files = {
      'lib/auth.ts': lines(`import { betterAuth } from 'better-auth';`, `import { apiKey } from 'better-auth/plugins';`, `export const auth = betterAuth({ plugins: [apiKey()] });`),
      'app/api/auth/[...all]/route.ts': lines(`import { auth } from '@/lib/auth';`, `import { toNextJsHandler } from 'better-auth/next-js';`, `export const { GET, POST, DELETE } = toNextJsHandler(auth);`),
      'tsconfig.json': TSCONFIG,
    };
    const early = tableRoutes(await mapOf(files, { 'better-auth': '>=1.2.0 <1.2.5' }));
    expect(early).toContain('DELETE /api/auth/api-key/delete');
    expect(early).not.toContain('POST /api/auth/api-key/delete');
    const later = tableRoutes(await mapOf(files, { 'better-auth': '~1.2.5' }));
    expect(later).toContain('POST /api/auth/api-key/delete');
    expect(later).not.toContain('DELETE /api/auth/api-key/delete');
    // A range across 1.2.5 serves the route on one method or the other: neither is emitted.
    const across = tableRoutes(await mapOf(files, { 'better-auth': '~1.2.0' }));
    expect(across.filter((r: string) => r.endsWith('/api-key/delete'))).toEqual([]);
    expect(across).toContain('POST /api/auth/api-key/create');
  });

  it('emits the table under an Express mount when the mount path is the base path', async () => {
    const server = (registration: string) => ({
      'lib/auth.ts': AUTH_LIB(),
      'server.ts': lines(
        `import express from 'express';`,
        `import { toNodeHandler } from 'better-auth/node';`,
        `import { auth } from './lib/auth';`,
        `const app = express();`,
        registration,
      ),
    });
    for (const registration of [
      `app.all('/api/auth/*', toNodeHandler(auth));`,
      `app.all('/api/auth/*splat', toNodeHandler(auth));`,
      `app.all('/api/auth/{*any}', toNodeHandler(auth));`,
      `app.use('/api/auth', toNodeHandler(auth));`,
    ]) {
      const map = await mapOf(server(registration), { 'better-auth': BETTER_AUTH });
      expect(tableRoutes(map)).toEqual(routesAt('better-auth', '/api/auth', LATEST));
      expect(map.coverage.notes.join(' ')).not.toContain('could not be traced statically');
    }
    // Before 1.3.8 the handler does not restore the path a `use` mount strips, so it serves nothing there.
    const oldUse = await mapOf(server(`app.use('/api/auth', toNodeHandler(auth));`), { 'better-auth': '~1.3.0' });
    expect(tableRoutes(oldUse)).toEqual([]);
    expect(handlerCalls(oldUse)[0].handlerCall.pathDynamic).toBe(true);
    // A prerelease of 1.3.8 sorts below it.
    const lockfile = (version: string) => ({ ...server(`app.use('/api/auth', toNodeHandler(auth));`), 'package-lock.json': npmLock({ 'better-auth': '^1.3.0' }, { 'better-auth': version }) });
    expect(tableRoutes(await mapOf(lockfile('1.3.8-beta.1'), { 'better-auth': '^1.3.0' }))).toEqual([]);
    expect(tableRoutes(await mapOf(lockfile('1.3.8'), { 'better-auth': '^1.3.0' }))).toContain('POST /api/auth/sign-in/email');
    const oldAll = await mapOf(server(`app.all('/api/auth/*', toNodeHandler(auth));`), { 'better-auth': '~1.3.0' });
    expect(tableRoutes(oldAll)).toContain('POST /api/auth/sign-in/email');
    // `use` at the root sits above the base path: only a literal origin keeps the routes there.
    const atRoot = await mapOf(server(`app.use('/', toNodeHandler(auth));`), { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(atRoot)).toEqual([]);
    expect(handlerCalls(atRoot)[0].handlerCall.pathDynamic).toBe(true);
    const atRootLiteral = await mapOf({ ...server(`app.use('/', toNodeHandler(auth));`), 'lib/auth.ts': AUTH_LIB(`{ baseURL: 'http://localhost:3000' }`) }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(atRootLiteral)).toEqual(routesAt('better-auth', '/api/auth', LATEST));
    const getOnly = await mapOf(server(`app.get('/api/auth/*', toNodeHandler(auth));`), { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(getOnly)).toEqual(routesAt('better-auth', '/api/auth', LATEST, ['GET']));
    for (const registration of [`app.all('/api/auth', toNodeHandler(auth));`, `app.all('/auth/*', toNodeHandler(auth));`, `app.all('/api/:v/auth/*', toNodeHandler(auth));`]) {
      const map = await mapOf(server(registration), { 'better-auth': BETTER_AUTH });
      expect(tableRoutes(map)).toEqual([]);
      expect(handlerCalls(map)).toHaveLength(1);
    }
  });

  it('gives a table registered on a router served under a prefix no route', async () => {
    const map = await mapOf({
      'lib/auth.ts': AUTH_LIB(),
      'server.ts': lines(
        `import express from 'express';`,
        `import { toNodeHandler } from 'better-auth/node';`,
        `import { auth } from './lib/auth';`,
        `const app = express();`,
        `const v1 = express.Router();`,
        `v1.all('/api/auth/*', toNodeHandler(auth));`,
        `app.use('/v1', v1);`,
      ),
    }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(map).every((r: string) => r.endsWith('<none>'))).toBe(true);
    expect(handlerCalls(map)).toEqual([expect.objectContaining({ route: '/v1/api/auth/*' })]);
  });

  it('emits no routes for a Node handler on a Fastify, Koa or Hono route, or on a router made elsewhere', async () => {
    const cases: Record<string, string>[] = [
      { 'server.ts': lines(`import Fastify from 'fastify';`, `import { toNodeHandler } from 'better-auth/node';`, `import { auth } from './lib/auth';`, `const app = Fastify();`, `app.all('/api/auth/*', toNodeHandler(auth));`) },
      { 'server.ts': lines(`import Router from '@koa/router';`, `import { toNodeHandler } from 'better-auth/node';`, `import { auth } from './lib/auth';`, `const router = new Router();`, `router.all('/api/auth/(.*)', toNodeHandler(auth));`) },
      { 'server.ts': lines(`import { Hono } from 'hono';`, `import { toNodeHandler } from 'better-auth/node';`, `import { auth } from './lib/auth';`, `const app = new Hono();`, `app.all('/api/auth/*', toNodeHandler(auth));`) },
      {
        'server.ts': lines(`import { toNodeHandler } from 'better-auth/node';`, `import { auth } from './lib/auth';`, `import { app } from './app';`, `app.all('/api/auth/*', toNodeHandler(auth));`),
        'app.ts': lines(`import Fastify from 'fastify';`, `export const app = Fastify();`),
      },
      { 'server.ts': lines(`import { feathers } from '@feathersjs/feathers';`, `import { koa } from '@feathersjs/koa';`, `import { toNodeHandler } from 'better-auth/node';`, `import { auth } from './lib/auth';`, `const app = koa(feathers());`, `app.use('/api/auth', toNodeHandler(auth));`) },
    ];
    for (const files of cases) {
      const map = await mapOf({ 'lib/auth.ts': AUTH_LIB(), ...files }, { 'better-auth': BETTER_AUTH, fastify: '^5', '@koa/router': '^13', hono: '^4' });
      expect(tableRoutes(map)).toEqual([]);
      expect(handlerCalls(map).map((h: any) => h.handlerCall)).toEqual([{ package: 'better-auth/node', api: 'toNodeHandler', registrar: 'better-auth', pathDynamic: true }]);
    }
  });

  it('does not take a look-alike for better-auth', async () => {
    const map = await mapOf({
      'lib/auth.ts': lines(`import { betterAuth } from './my-auth';`, `export const auth = betterAuth({});`),
      'lib/my-auth.ts': `export const betterAuth = (o: any) => ({ handler: (r: Request) => new Response('x') });`,
      'app/api/auth/[...all]/route.ts': lines(
        `import { auth } from '@/lib/auth';`,
        `import { toNextJsHandler } from 'not-better-auth/next-js';`,
        `export const { GET, POST } = toNextJsHandler(auth);`,
      ),
      'app/api/other/[...all]/route.ts': lines(
        `import { auth } from '@/lib/auth';`,
        `import { toNextJsHandler } from 'better-auth/next-js';`,
        `export const { GET, POST } = toNextJsHandler(auth);`,
      ),
      'tsconfig.json': TSCONFIG,
    }, { 'better-auth': BETTER_AUTH });
    expect(tableRoutes(map)).toEqual([]);
    const byRoute = Object.fromEntries(handlerCalls(map).map((h: any) => [`${h.method} ${h.route}`, h.handlerCall]));
    expect(byRoute['GET /api/auth/:all']).toEqual({ package: 'not-better-auth/next-js', api: 'toNextJsHandler' });
    // The library's own handler around an instance it did not make: its routes cannot be established.
    expect(byRoute['GET /api/other/:all']).toEqual({ package: 'better-auth/next-js', api: 'toNextJsHandler', registrar: 'better-auth', pathDynamic: true });
  });
});

describe('Auth.js route table', () => {
  const v4Options = `export const authOptions = { providers: [] };`;
  it('emits the actions under a version 4 Pages Router [...nextauth] route', async () => {
    const map = await mapOf({
      'lib/options.ts': v4Options,
      'pages/api/auth/[...nextauth].ts': lines(`import NextAuth from 'next-auth';`, `import { authOptions } from '../../../lib/options';`, `export default NextAuth(authOptions);`),
    }, { 'next-auth': '^4.24.0' });
    expect(tableRoutes(map)).toEqual(routesAt('next-auth', '/api/auth', '4.24.0'));
    expect(tableRoutes(map)).not.toContain('GET /api/auth/webauthn-options/:provider');
    expect(handlerCalls(map)).toEqual([{ method: undefined, route: '/api/auth/:nextauth', entryKind: 'route-handler', handlerCall: { package: 'next-auth', api: 'default', registrar: 'next-auth' } }]);
  });

  it('emits the actions under a version 4 App Router route exporting the handler as GET and POST', async () => {
    const map = await mapOf({
      'app/api/auth/[...nextauth]/route.ts': lines(
        `import NextAuth from 'next-auth';`,
        `const handler = NextAuth({ providers: [] });`,
        `export { handler as GET, handler as POST };`,
      ),
    }, { 'next-auth': '^4.22.0' });
    expect(tableRoutes(map)).toEqual(routesAt('next-auth', '/api/auth', '4.22.0'));
  });

  it('emits version 4 App Router routes only from 4.22.0, and POST /session only from 4.21.0', async () => {
    const appRouter = (version?: string) => mapOf({
      'app/api/auth/[...nextauth]/route.ts': lines(`import NextAuth from 'next-auth';`, `const handler = NextAuth({ providers: [] });`, `export { handler as GET, handler as POST };`),
    }, version ? { 'next-auth': version } : {});
    // Before 4.22.0 the handler reads `req.query`, which a web Request does not have.
    for (const version of ['^4.21.0', undefined]) {
      const map = await appRouter(version);
      expect(tableRoutes(map)).toEqual([]);
      expect(handlerCalls(map)[0].handlerCall.pathDynamic).toBe(true);
    }
    const pages = await mapOf({
      'pages/api/auth/[...nextauth].ts': lines(`import NextAuth from 'next-auth';`, `export default NextAuth({ providers: [] });`),
    }, { 'next-auth': '4.20.0' });
    expect(tableRoutes(pages)).toEqual(routesAt('next-auth', '/api/auth', '4.20.0'));
    expect(tableRoutes(pages)).not.toContain('POST /api/auth/session');
  });

  it('emits no routes when the declared major does not match the shape the handler is used in', async () => {
    const v4Shape = await mapOf({
      'app/api/auth/[...nextauth]/route.ts': lines(`import NextAuth from 'next-auth';`, `const handler = NextAuth({ providers: [] });`, `export { handler as GET, handler as POST };`),
    }, { 'next-auth': '5.0.0-beta.25' });
    expect(tableRoutes(v4Shape)).toEqual([]);
    const v5Shape = await mapOf({
      'app/api/auth/[...nextauth]/route.ts': lines(`import NextAuth from 'next-auth';`, `export const { handlers: { GET, POST } } = NextAuth({ providers: [] });`),
    }, { 'next-auth': '^4.24.0' });
    expect(tableRoutes(v5Shape)).toEqual([]);
    expect(handlerCalls(v5Shape)[0].handlerCall).toEqual({ package: 'next-auth', api: 'default', registrar: 'next-auth', pathDynamic: true });
  });

  it('needs the version 4 catch-all parameter to be named nextauth', async () => {
    const map = await mapOf({
      'app/api/auth/[...all]/route.ts': lines(`import NextAuth from 'next-auth';`, `const handler = NextAuth({ providers: [] });`, `export { handler as GET, handler as POST };`),
    }, { 'next-auth': '^4.24.0' });
    expect(tableRoutes(map)).toEqual([]);
    expect(handlerCalls(map)[0].handlerCall.pathDynamic).toBe(true);
  });

  it('emits the actions for version 5 handlers, destructured here or re-exported', async () => {
    const authFile = (options: string) => lines(
      `import NextAuth from 'next-auth';`,
      `export const { handlers, auth, signIn, signOut } = NextAuth(${options});`,
    );
    const viaHandlers = await mapOf({
      'auth.ts': authFile(`{ providers: [] }`),
      'app/api/auth/[...nextauth]/route.ts': lines(`import { handlers } from '@/auth';`, `export const { GET, POST } = handlers;`),
      'tsconfig.json': TSCONFIG,
    }, { 'next-auth': '5.0.0-beta.25' });
    expect(tableRoutes(viaHandlers)).toEqual(routesAt('next-auth', '/api/auth', '5.0.0-beta.25'));
    // The WebAuthn action serves only a WebAuthn provider, which needs the experimental flag.
    expect(tableRoutes(viaHandlers)).not.toContain('GET /api/auth/webauthn-options/:provider');
    const webauthn = await mapOf({
      'auth.ts': authFile(`{ providers: [], experimental: { enableWebAuthn: true } }`),
      'app/api/auth/[...nextauth]/route.ts': lines(`import { handlers } from '@/auth';`, `export const { GET, POST } = handlers;`),
      'tsconfig.json': TSCONFIG,
    }, { 'next-auth': '5.0.0-beta.25' });
    expect(tableRoutes(webauthn)).toEqual(routesAt('next-auth', '/api/auth', '5.0.0-beta.25', undefined, true));
    expect(tableRoutes(webauthn)).toContain('GET /api/auth/webauthn-options/:provider');
    for (const flag of ['false', 'process.env.WEBAUTHN === "1"']) {
      const off = await mapOf({
        'auth.ts': authFile(`{ providers: [], experimental: { enableWebAuthn: ${flag} } }`),
        'app/api/auth/[...nextauth]/route.ts': lines(`import { handlers } from '@/auth';`, `export const { GET, POST } = handlers;`),
        'tsconfig.json': TSCONFIG,
      }, { 'next-auth': '5.0.0-beta.25' });
      expect(tableRoutes(off)).not.toContain('GET /api/auth/webauthn-options/:provider');
    }
    const reexported = await mapOf({
      'auth.ts': lines(`import NextAuth from 'next-auth';`, `import authConfig from './auth.config';`, `export const { handlers: { GET, POST }, auth } = NextAuth({ ...authConfig, basePath: '/auth' });`),
      'auth.config.ts': `export default { providers: [] };`,
      'app/auth/[...nextauth]/route.ts': `export { GET, POST } from '@/auth';`,
      'tsconfig.json': TSCONFIG,
    }, { 'next-auth': '5.0.0-beta.25' });
    expect(tableRoutes(reexported)).toEqual(routesAt('next-auth', '/auth', '5.0.0-beta.25'));
    const lazy = await mapOf({
      'auth.ts': authFile(`(req) => ({ providers: [] })`),
      'app/api/auth/[...nextauth]/route.ts': lines(`import { handlers } from '@/auth';`, `export const { GET, POST } = handlers;`),
      'tsconfig.json': TSCONFIG,
    }, { 'next-auth': '5.0.0-beta.25' });
    expect(tableRoutes(lazy)).toEqual([]);
    const dynamicBase = await mapOf({
      'auth.ts': authFile(`{ providers: [], basePath: process.env.AUTH_BASE }`),
      'app/api/auth/[...nextauth]/route.ts': lines(`import { handlers } from '@/auth';`, `export const { GET, POST } = handlers;`),
      'tsconfig.json': TSCONFIG,
    }, { 'next-auth': '5.0.0-beta.25' });
    expect(tableRoutes(dynamicBase)).toEqual([]);
    // Before @auth/core 0.26.0 (next-auth 5.0.0-beta.6) there is no WebAuthn action.
    const early = await mapOf({
      'auth.ts': authFile(`{ providers: [], experimental: { enableWebAuthn: true } }`),
      'app/api/auth/[...nextauth]/route.ts': lines(`import { handlers } from '@/auth';`, `export const { GET, POST } = handlers;`),
      'tsconfig.json': TSCONFIG,
    }, { 'next-auth': '5.0.0-beta.5' });
    expect(tableRoutes(early)).toContain('GET /api/auth/session');
    expect(tableRoutes(early)).not.toContain('GET /api/auth/webauthn-options/:provider');
  });

  it('emits version 5 routes above the base path only for a literal basePath', async () => {
    const files = (options: string) => ({
      'auth.ts': lines(`import NextAuth from 'next-auth';`, `export const { handlers, auth } = NextAuth(${options});`),
      'app/api/[...nextauth]/route.ts': lines(`import { handlers } from '@/auth';`, `export const { GET, POST } = handlers;`),
      'tsconfig.json': TSCONFIG,
    });
    // With no basePath, the path of an AUTH_URL becomes it, and this catch-all would serve the actions there.
    const env = await mapOf(files(`{ providers: [] }`), { 'next-auth': '5.0.0-beta.25' });
    expect(tableRoutes(env)).toEqual([]);
    expect(handlerCalls(env).every((h: any) => h.handlerCall.pathDynamic)).toBe(true);
    const literal = await mapOf(files(`{ providers: [], basePath: '/api/auth' }`), { 'next-auth': '5.0.0-beta.25' });
    expect(tableRoutes(literal)).toEqual(routesAt('next-auth', '/api/auth', '5.0.0-beta.25'));
  });

  it('emits no version 5 routes for a range that admits a stable or later release, which was not read', async () => {
    const files = {
      'auth.ts': lines(`import NextAuth from 'next-auth';`, `export const { handlers, auth } = NextAuth({ providers: [] });`),
      'app/api/auth/[...nextauth]/route.ts': lines(`import { handlers } from '@/auth';`, `export const { GET, POST } = handlers;`),
      'tsconfig.json': TSCONFIG,
    };
    for (const range of ['^5.0.0-beta.25', '5.0.0', '^5.0.0']) {
      expect(tableRoutes(await mapOf(files, { 'next-auth': range })), range).toEqual([]);
    }
  });

  it('emits the actions under the path ExpressAuth is mounted at with use', async () => {
    const server = (registration: string) => ({
      'server.ts': lines(`import express from 'express';`, `import { ExpressAuth } from '@auth/express';`, `const app = express();`, registration),
    });
    for (const [registration, prefix] of [[`app.use('/auth/*', ExpressAuth({ providers: [] }));`, '/auth'], [`app.use('/api/auth', ExpressAuth({ providers: [] }));`, '/api/auth']]) {
      const map = await mapOf(server(registration!), { '@auth/express': '^0.12.0' });
      expect(tableRoutes(map)).toEqual(routesAt('@auth/express', prefix!, '0.12.0'));
    }
    const webauthn = await mapOf(server(`app.use('/auth', ExpressAuth({ providers: [], experimental: { enableWebAuthn: true } }));`), { '@auth/express': '^0.12.0' });
    expect(tableRoutes(webauthn)).toContain('GET /auth/webauthn-options/:provider');
    // A route method leaves `req.baseUrl` empty, so the library cannot find its actions.
    const all = await mapOf(server(`app.all('/auth/*', ExpressAuth({ providers: [] }));`), { '@auth/express': '^0.12.0' });
    expect(tableRoutes(all)).toEqual([]);
    expect(handlerCalls(all)[0].handlerCall).toEqual({ package: '@auth/express', api: 'ExpressAuth', registrar: '@auth/express', pathDynamic: true });
    const early = await mapOf(server(`app.use('/auth', ExpressAuth({ providers: [], experimental: { enableWebAuthn: true } }));`), { '@auth/express': '0.5.0' });
    expect(tableRoutes(early)).toContain('GET /auth/session');
    expect(tableRoutes(early)).not.toContain('GET /auth/webauthn-options/:provider');
  });
});

describe('helpers', () => {
  it('reads the versions a range admits, from the lowest to the highest', () => {
    expect(admittedRange('^1.3.4')).toEqual({ low: '1.3.4', high: '2.0.0-0' });
    expect(admittedRange('^0.12.3')).toEqual({ low: '0.12.3', high: '0.13.0-0' });
    expect(admittedRange('^0.0.3')).toEqual({ low: '0.0.3', high: '0.0.4-0' });
    expect(admittedRange('~1.3')).toEqual({ low: '1.3.0', high: '1.4.0-0' });
    expect(admittedRange('~1.6.2')).toEqual({ low: '1.6.2', high: '1.7.0-0' });
    expect(admittedRange('>=1.2.0 <2')).toEqual({ low: '1.2.0', high: '2.0.0-0' });
    expect(admittedRange('>= 1.2.0 <= 1.4')).toEqual({ low: '1.2.0', high: '1.5.0-0' });
    expect(admittedRange('>=1.2.0')).toEqual({ low: '1.2.0' });
    expect(admittedRange('1.x')).toEqual({ low: '1.0.0', high: '2.0.0-0' });
    expect(admittedRange('1.6')).toEqual({ low: '1.6.0', high: '1.7.0-0' });
    expect(admittedRange('1.6.2')).toEqual({ low: '1.6.2', high: '1.6.2', highInclusive: true });
    expect(admittedRange('=1.6.2')).toEqual({ low: '1.6.2', high: '1.6.2', highInclusive: true });
    expect(admittedRange('1.2.0 - 1.4.1')).toEqual({ low: '1.2.0', high: '1.4.1', highInclusive: true });
    expect(admittedRange('5.0.0-beta.25')).toEqual({ low: '5.0.0-beta.25', high: '5.0.0-beta.25', highInclusive: true });
    expect(admittedRange('^5.0.0-beta.25')).toEqual({ low: '5.0.0-beta.25', high: '6.0.0-0' });
    expect(admittedRange('^1.4.0 || ~1.2.0')).toEqual({ low: '1.2.0', high: '2.0.0-0' });
    for (const unknown of ['latest', '*', '', 'workspace:*', '<2', 'github:x/y', 'npm:better-auth@1', '^1.6.0 <1.3.0', '>1.2.0 <1.2.0']) expect(admittedRange(unknown)).toBeUndefined();
  });

  it('keeps a whole range inside the versions a table was read from, prerelease tags included', () => {
    const ceiling = ceilingAfter('1.7.30', 'minor');
    expect(ceiling).toBe('1.8.0-0');
    expect(inside(admittedRange('~1.6.2')!, '1.0.0', ceiling)).toBe(true);
    expect(inside(admittedRange('^1.5.0')!, '1.0.0', ceiling)).toBe(false);
    expect(inside(admittedRange('1.8.0-beta.1')!, '1.0.0', ceiling)).toBe(false);
    expect(inside(admittedRange('>=1.0.0 <1.8.0')!, '1.0.0', ceiling)).toBe(true);
    expect(inside(admittedRange('^0.9.0 || ~1.2')!, '1.0.0', ceiling)).toBe(false);
    expect(ceilingAfter('5.0.0-beta.32')).toBe('5.0.0');
    expect(ceilingAfter('0.12.3')).toBe('0.13.0-0');
    expect(inside(admittedRange('5.0.0-beta.25')!, '4.0.0', '5.0.0')).toBe(true);
    expect(inside(admittedRange('^5.0.0-beta.25')!, '4.0.0', '5.0.0')).toBe(false);
    expect(inside(admittedRange('^4.24.0')!, '4.0.0', '5.0.0')).toBe(true);
  });

  it('reads the static prefix of a registration path', () => {
    expect(registrationPrefix('/api/auth/*', false)).toBe('/api/auth');
    expect(registrationPrefix('/api/auth/*splat', false)).toBe('/api/auth');
    expect(registrationPrefix('/api/auth/{*any}', false)).toBe('/api/auth');
    expect(registrationPrefix('/api/auth/(.*)', false)).toBe('/api/auth');
    expect(registrationPrefix('/api/auth', true)).toBe('/api/auth');
    expect(registrationPrefix('/api/auth', false)).toBeUndefined();
    expect(registrationPrefix('/api/:v/auth/*', false)).toBeUndefined();
  });

  it('reads the static prefix above a catch-all route file', () => {
    expect(catchAllRoute('app/api/auth/[...all]/route.ts')).toEqual({ prefix: '/api/auth', param: 'all' });
    expect(catchAllRoute('src/app/(auth)/api/auth/[[...nextauth]]/route.js')).toEqual({ prefix: '/api/auth', param: 'nextauth' });
    expect(catchAllRoute('pages/api/auth/[...nextauth].ts')).toEqual({ prefix: '/api/auth', param: 'nextauth' });
    expect(catchAllRoute('app/api/auth/route.ts')).toBeUndefined();
    expect(catchAllRoute('app/api/[tenant]/[...all]/route.ts')).toBeUndefined();
  });
});
