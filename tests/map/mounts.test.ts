import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
