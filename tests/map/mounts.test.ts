import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildInputMap } from '../../src/map/index.js';

const dirs: string[] = [];
function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'mounts-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { express: '^4', koa: '^2', '@koa/router': '^12', hono: '^4' } }));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function routes(files: Record<string, string>) {
  const { map }: any = await buildInputMap(tree(files));
  return {
    routes: map.endpoints.map((e: any) => `${e.method ?? '*'} ${e.route ?? '<unresolved>'}`).sort(),
    names: map.endpoints.map((e: any) => e.name),
    notes: map.coverage.notes.join(' '),
  };
}

const H = `(req, res) => res.send(req.query.q)`;

describe('router mount prefixes', () => {
  it('applies Express mounts across files, nested, through middleware and inline require', async () => {
    const { routes: r, notes } = await routes({
      'server.js': [
        `const express = require('express');`,
        `const auth = require('./auth');`,
        `const app = express();`,
        `app.get('/health', ${H});`,
        `app.use('/api', auth, require('./routes'));`,
      ].join('\n'),
      'auth.js': `module.exports = (req, res, next) => next();`,
      'routes/index.js': [
        `const express = require('express');`,
        `const users = require('./users');`,
        `const router = express.Router();`,
        `router.get('/', ${H});`,
        `router.use('/users', users);`,
        `module.exports = router;`,
      ].join('\n'),
      'routes/users.js': `const { Router } = require('express');\nconst r = Router();\nr.get('/:id', ${H});\nr.route('/search').post(${H});\nmodule.exports = r;`,
    });
    expect(r).toEqual(['GET /api', 'GET /api/users/:id', 'GET /health', 'POST /api/users/search']);
    expect(notes).not.toContain('mount point could not be found');
  });

  it('follows an ESM named export and mounts at more than one prefix', async () => {
    const { routes: r } = await routes({
      'app.ts': `import express from 'express';\nimport { router as v1 } from './v1';\nconst app = express();\napp.use('/v1', v1);\napp.use('/latest', v1);`,
      'v1.ts': `import express from 'express';\nexport const router = express.Router();\nrouter.post('/items', ${H});`,
    });
    expect(r).toEqual(['POST /latest/items', 'POST /v1/items']);
  });

  it('keeps a registration name when it cannot resolve the mounted path', async () => {
    const { routes: r, names, notes } = await routes({
      'routes.js': `const express = require('express');\nconst router = express.Router();\nrouter.get('/x', ${H});\nmodule.exports = router;`,
      'server.js': `const express = require('express');\nconst app = express();\napp.use(process.env.BASE, require('./routes'));`,
    });
    expect(r).toEqual(['GET <unresolved>']);
    expect(names).toEqual(['/x']);
    expect(notes).toContain('1 route(s) are registered on a router whose mount point could not be found');
  });

  it('reads a Koa router prefix and a Hono sub-app and basePath', async () => {
    const koa = await routes({
      'server.js': `const Koa = require('koa');\nconst Router = require('@koa/router');\nconst app = new Koa();\nconst router = new Router({ prefix: '/api' });\nrouter.get('/things', ${H});\napp.use(router.routes());`,
    });
    expect(koa.routes).toEqual(['GET /api/things']);

    const hono = await routes({
      'index.ts': `import { Hono } from 'hono';\nimport { books } from './books';\nconst app = new Hono().basePath('/v2');\napp.route('/books', books);\napp.get('/', ${H});`,
      'books.ts': `import { Hono } from 'hono';\nexport const books = new Hono();\nbooks.post('/:id', ${H});`,
    });
    expect(hono.routes).toEqual(['GET /v2', 'POST /v2/books/:id']);
  });
});

describe('router mount prefixes it must not guess', () => {
  it('serves a router mounted at a list of paths under each', async () => {
    const { routes: r } = await routes({
      'server.js': `const express = require('express');\nconst app = express();\nconst r = express.Router();\nr.get('/m', ${H});\napp.use(['/api', '/v2'], r);`,
    });
    expect(r).toEqual(['GET /api/m', 'GET /v2/m']);
  });

  it('calls a computed, RegExp or unreadable mount path unknown, never the root', async () => {
    const { routes: r, notes } = await routes({
      'server.js': [
        `const express = require('express');`,
        `const app = express();`,
        `const BASE = process.env.BASE || '/base';`,
        `const a = express.Router(); a.get('/x', ${H}); app.use(BASE, a);`,
        `const b = express.Router(); b.get('/y', ${H}); app.use(/\\/re/, b);`,
        `const c = express.Router(); c.get('/z', ${H}); app.use(\`/\${BASE}\`, c);`,
      ].join('\n'),
    });
    expect(r).toEqual(Array(3).fill('GET <unresolved>'));
    expect(notes).toContain('3 route(s) are registered on a router whose mount point could not be found');
  });

  it('withholds paths returned by local calls and by unproven imported values', async () => {
    const { routes: r, names, notes } = await routes({
      'config.js': `exports.PREFIX = process.env.APP_PREFIX;`,
      'server.js': [
        `const express = require('express');`,
        `const { PREFIX } = require('./config');`,
        `const app = express();`,
        `const a = express.Router(); a.get('/from-call', ${H});`,
        `const b = express.Router(); b.get('/from-import', ${H});`,
        `function getPrefix() { return '/app'; }`,
        `app.use(getPrefix(), a);`,
        `app.use(PREFIX, b);`,
      ].join('\n'),
    });
    expect(r).toEqual(Array(2).fill('GET <unresolved>'));
    expect(names.sort()).toEqual(['/from-call', '/from-import']);
    expect(notes).toContain('2 route(s) are registered on a router whose mount point could not be found');
  });

  it('does not assume a root path for dynamic Koa and Hono prefixes', async () => {
    const { routes: r, notes } = await routes({
      'server.js': [
        `const Koa = require('koa');`,
        `const Router = require('@koa/router');`,
        `const app = new Koa();`,
        `const router = new Router({ prefix: process.env.BASE });`,
        `app.use(router.routes()); router.get('/from-koa', ${H});`,
      ].join('\n'),
      'index.ts': `import { Hono } from 'hono'; const app = new Hono().basePath(process.env.BASE); app.get('/from-hono', ${H});`,
    });
    expect(r).toEqual(Array(2).fill('GET <unresolved>'));
    expect(notes).toContain('2 route(s) are registered on a router whose mount point could not be found');
  });

  it('reports truncated mount paths and still withholds a route with a later unknown mount', async () => {
    const prefix = `const express = require('express'); const app = express(); const router = express.Router();`;
    const mounted = `router.get('/items', ${H}); app.use(['/a', '/b', '/c'], router); app.use(['/d', '/e', '/f'], router);`;
    const known = await routes({ 'server.js': [prefix, mounted].join('\n') });
    expect(known.routes).toEqual(['GET /a/items', 'GET /b/items', 'GET /c/items', 'GET /d/items', 'GET /e/items']);
    expect(known.notes).toContain('1 route(s) have more than 5 mount paths');
    const uncertain = await routes({
      'server.js': [prefix, mounted, `app.use(process.env.BASE, router);`].join('\n'),
    });
    expect(uncertain.routes).toEqual(['GET <unresolved>']);
    expect(uncertain.notes).toContain('1 route(s) are registered on a router whose mount point could not be found');
  });

  it('reads a path constant imported from another module, and a middleware as no path', async () => {
    const { routes: r, notes } = await routes({
      'config.js': `module.exports.API = '/api';`,
      'auth.js': `module.exports = (req, res, next) => next();`,
      'server.js': [
        `const express = require('express');`,
        `const { API } = require('./config');`,
        `const auth = require('./auth');`,
        `const app = express();`,
        `const r = express.Router(); r.get('/a', ${H});`,
        `const s = express.Router(); s.get('/b', ${H});`,
        `app.use(API, r);`,
        `app.use(auth, s);`,
      ].join('\n'),
    });
    expect(r).toEqual(['GET /api/a', 'GET /b']);
    expect(notes).not.toContain('mount point could not be found');
  });

  it('prefixes an Express sub-app and reports the registration path for an untraced parameter', async () => {
    const { routes: r, notes } = await routes({
      'server.js': [
        `const express = require('express');`,
        `const fill = require('./fill');`,
        `const app = express();`,
        `const admin = express(); admin.post('/cfg', ${H}); app.use('/admin', admin);`,
        `const shared = express.Router(); fill(shared); app.use('/shared', shared);`,
      ].join('\n'),
      'fill.js': `module.exports = (router) => { router.post('/filled', ${H}); };`,
    });
    expect(r).toEqual(['POST /admin/cfg', 'POST /filled']);
    expect(notes).toContain('1 route(s) retain their registration path');
  });

  it.each([
    `export function registerRoutes(app) { app.get('/run', HANDLER); }`,
    `const express = require('express'); function createApp() { const app = express(); app.get('/run', HANDLER); return app; }`,
    `const app = require('fastify')({ logger: true }); app.get('/run', HANDLER);`,
    `export default async function plugin(fastify) { fastify.get('/run', HANDLER); }`,
    `import { fastify as createApp } from 'fastify'; const app = createApp(); app.get('/run', HANDLER);`,
  ])('retains ordinary route coordinates and rule eligibility for %s', async (registration) => {
    const { map, error } = await buildInputMap(tree({
      'server.js': `const axios = require('axios');\n${registration.replace('HANDLER', '(req, res) => res.send(axios.get(req.query.url))')}`,
    }));
    if (!map) throw new Error(error);
    expect(map.endpoints).toEqual([expect.objectContaining({
      route: '/run', method: 'GET',
      flows: expect.arrayContaining([expect.objectContaining({ confidence: 'exact-local', ruleGeneratable: true })]),
    })]);
  });

  it('resolves local Fastify plugin prefixes and withholds computed ones', async () => {
    const { map, error } = await buildInputMap(tree({
      'server.js': [
        `const app = require('fastify')();`,
        `const axios = require('axios');`,
        `app.register(async (instance) => { instance.get('/plugin', ${H}); }, { prefix: '/api' });`,
        `async function register(instance) { instance.route({ method: 'POST', url: '/dynamic', handler: (req, res) => res.send(axios.get(req.query.url)) }); }`,
        `app.register(register, { prefix: process.env.BASE });`,
      ].join('\n'),
    }));
    if (!map) throw new Error(error);
    const [known, unknown] = map.endpoints;
    expect(known?.route).toBe('/api/plugin');
    expect(unknown?.name).toBe('/dynamic');
    expect(unknown?.route).toBeUndefined();
    expect(unknown?.flows).toEqual(expect.arrayContaining([expect.objectContaining({ ruleGeneratable: false })]));
  });

  it('follows an app imported from another module', async () => {
    const { routes: r, notes } = await routes({
      'app.js': `const express = require('express');\nconst app = express();\nconst api = express.Router();\napp.use('/api', api);\nmodule.exports = { app, api };`,
      'routes.js': `const { api } = require('./app');\napi.get('/items', ${H});`,
    });
    expect(r).toEqual(['GET /api/items']);
    expect(notes).not.toContain('mount point could not be found');
  });

  it('does not lend a top-level router\'s prefix to a same-named router inside a function', async () => {
    const { routes: r, notes } = await routes({
      'server.js': [
        `const express = require('express');`,
        `const app = express();`,
        `const router = express.Router(); router.get('/pub', ${H}); app.use('/api', router);`,
        `function makeAdmin() { const router = express.Router(); router.get('/secret', ${H}); return router; }`,
      ].join('\n'),
    });
    expect(r).toEqual(['GET /api/pub', 'GET <unresolved>']);
    expect(notes).toContain('1 route(s) are registered on a router whose mount point could not be found');
  });

  it('maps cross-file mounts when the directory is given as a relative path', async () => {
    const dir = tree({
      'server.js': `const express = require('express');\nconst app = express();\napp.use('/api', require('./r'));`,
      'r.js': `const express = require('express');\nconst r = express.Router();\nr.get('/rel', ${H});\nmodule.exports = r;`,
    });
    const { map }: any = await buildInputMap(relative(process.cwd(), dir));
    expect(map.endpoints.map((e: any) => e.route)).toEqual(['/api/rel']);
  });

  it('maps a chained route whose handler is a reference', async () => {
    const { routes: r } = await routes({
      'server.js': `const express = require('express');\nconst ctrl = require('./ctrl');\nconst app = express();\napp.route('/x').get(ctrl.x);`,
      'ctrl.js': `exports.x = ${H};`,
    });
    expect(r).toEqual(['GET /x']);
  });
});
