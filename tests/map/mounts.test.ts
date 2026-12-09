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
  return { routes: map.endpoints.map((e: any) => `${e.method ?? '*'} ${e.route}`).sort(), notes: map.coverage.notes.join(' ') };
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

  it('leaves a router it never sees mounted as written, and says so', async () => {
    const { routes: r, notes } = await routes({
      'routes.js': `const express = require('express');\nconst router = express.Router();\nrouter.get('/x', ${H});\nmodule.exports = router;`,
      'server.js': `const express = require('express');\nconst app = express();\napp.use(process.env.BASE, require('./routes'));`,
    });
    expect(r).toEqual(['GET /x']);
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
    expect(r).toEqual(['GET /x', 'GET /y', 'GET /z']);
    expect(notes).toContain('3 route(s) are registered on a router whose mount point could not be found');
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

  it('prefixes an Express sub-app, and calls a router passed into a function unknown', async () => {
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
    expect(notes).toContain('1 route(s) are registered on a router whose mount point could not be found');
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
    expect(r).toEqual(['GET /api/pub', 'GET /secret']);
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
