import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildInputMap } from '../../src/map/index.js';
import { LIBRARY_ROUTE_REGISTRARS } from '../../src/map/capabilities.js';

// Routes registered by a library call rather than a handler in app source: express-restify-mongoose's
// `serve(router, Model, options)` and a Feathers service mounted with `app.use(path, service)`.

const dirs: string[] = [];
function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'library-routes-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    dependencies: {
      express: '^4', mongoose: '^8', 'express-restify-mongoose': '^9',
      '@feathersjs/feathers': '^5', '@feathersjs/express': '^5', '@feathersjs/koa': '^5', '@feathersjs/memory': '^5',
    },
  }));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function mapOf(files: Record<string, string>) {
  const { map }: any = await buildInputMap(tree(files));
  return map;
}

async function libraryRoutes(files: Record<string, string>) {
  const map = await mapOf(files);
  return map.endpoints
    .filter((e: any) => e.entryKind === 'library-route')
    .map((e: any) => `${e.libraryRoute.operation} ${e.method} ${e.route ?? '<dynamic>'}`)
    .sort();
}

const lines = (...l: string[]) => l.join('\n');

const WIDGET_MODEL = lines(
  `const mongoose = require('mongoose');`,
  `const schema = new mongoose.Schema({ label: String });`,
  `module.exports = mongoose.model('Widget', schema);`,
);

const ALL_MODEL_ROUTES = (base: string) => [
  `count GET ${base}/count`,
  `create POST ${base}`,
  `deleteById DELETE ${base}/:id`,
  `deleteMany DELETE ${base}`,
  `find GET ${base}`,
  `findById GET ${base}/:id`,
  `findByIdShallow GET ${base}/:id/shallow`,
  `update PATCH ${base}/:id`,
  `update POST ${base}/:id`,
  `update PUT ${base}/:id`,
].sort();

describe('model resources registered with serve(router, Model, options)', () => {
  it('emits every route the registrar serves, at the default prefix and version', async () => {
    const routes = await libraryRoutes({
      'models/widget.js': WIDGET_MODEL,
      'server.js': lines(
        `const express = require('express');`,
        `const restify = require('express-restify-mongoose');`,
        `const Widget = require('./models/widget');`,
        `const app = express();`,
        `restify.serve(app, Widget);`,
      ),
    });
    expect(routes).toEqual(ALL_MODEL_ROUTES('/api/v1/Widget'));
  });

  it('describes each endpoint with its library call and the query and body keys the library reads', async () => {
    const map = await mapOf({
      'server.ts': lines(
        `import express from 'express';`,
        `import mongoose from 'mongoose';`,
        `import { serve } from 'express-restify-mongoose';`,
        `const Gadget = mongoose.model('Gadget', new mongoose.Schema({}));`,
        `const app = express();`,
        `serve(app, Gadget, { prefix: '/rest', version: '/v2' });`,
      ),
    });
    const find = map.endpoints.find((e: any) => e.libraryRoute?.operation === 'find');
    expect(find).toMatchObject({
      name: '/rest/v2/Gadget',
      entryKind: 'library-route',
      method: 'GET',
      route: '/rest/v2/Gadget',
      libraryRoute: { package: 'express-restify-mongoose', api: 'serve', operation: 'find' },
      file: 'server.ts',
      line: 6,
      sinks: [],
      flows: [],
    });
    expect(find).not.toHaveProperty('routeDynamic');
    expect(find.inputs.map((i: any) => i.runtimeParameter)).toEqual(['get.query', 'get.populate', 'get.select', 'get.sort', 'get.limit', 'get.skip', 'get.distinct']);
    expect(find.inputs[0]).toEqual({ name: 'query', source: 'query', id: 'get:query', runtimeParameter: 'get.query' });

    const update = map.endpoints.find((e: any) => e.libraryRoute?.operation === 'update' && e.method === 'PATCH');
    expect(update).toMatchObject({ route: '/rest/v2/Gadget/:id', routeDynamic: true });
    // The library parses the query string on every route, and hands the whole body to the update.
    expect(update.inputs.map((i: any) => i.id)).toEqual(['get:query', 'get:populate', 'get:select', 'get:sort', 'get:limit', 'get:skip', 'get:distinct', 'post:*']);
    expect(update.inputs.at(-1)).toEqual({ id: 'post:*', name: '*', source: 'body', runtimeParameter: 'body', requiresCapability: 'deep-key' });
  });

  it('reads the name option, constants in the file, constants a module exports, and a version holding /:id', async () => {
    const routes = await libraryRoutes({
      'config.js': `exports.API_PREFIX = '/svc';`,
      'models/widget.js': WIDGET_MODEL,
      'server.js': lines(
        `const express = require('express');`,
        `const { serve } = require('express-restify-mongoose');`,
        `const { API_PREFIX } = require('./config');`,
        `const Widget = require('./models/widget');`,
        `const VERSION = '/v' + 3;`,
        `const app = express();`,
        `serve(app, Widget, { prefix: API_PREFIX, version: VERSION, name: 'things' });`,
        `serve(app, Widget, { prefix: '', version: \`/v1/tenant/:id\` });`,
      ),
    });
    expect(routes).toEqual(expect.arrayContaining([
      'find GET /svc/v3/things',
      'findById GET /svc/v3/things/:id',
      // The member path is the version's own `/:id`; the collection path drops it.
      'find GET /v1/tenant/Widget',
      'findById GET /v1/tenant/:id/Widget',
    ]));
  });

  it('follows a named model export and the registered-model fallback idiom', async () => {
    const routes = await libraryRoutes({
      'models/index.ts': lines(
        `import mongoose from 'mongoose';`,
        `const schema = new mongoose.Schema({});`,
        `export const Part = mongoose.models.Part || mongoose.model('Part', schema);`,
      ),
      'server.ts': lines(
        `import express from 'express';`,
        `import { serve } from 'express-restify-mongoose';`,
        `import { Part } from './models';`,
        `const router = express.Router();`,
        `serve(router, Part);`,
        `const app = express();`,
        `app.use(router);`,
      ),
    });
    expect(routes).toContain('find GET /api/v1/Part');
  });

  it('composes with the mount prefix of the router it registers on', async () => {
    const routes = await libraryRoutes({
      'models/widget.js': WIDGET_MODEL,
      'routes/api.js': lines(
        `const express = require('express');`,
        `const { serve } = require('express-restify-mongoose');`,
        `const Widget = require('../models/widget');`,
        `const router = express.Router();`,
        `serve(router, Widget, { prefix: '', version: '' });`,
        `module.exports = router;`,
      ),
      'server.js': lines(
        `const express = require('express');`,
        `const app = express();`,
        `app.use('/inventory', require('./routes/api'));`,
      ),
    });
    expect(routes).toEqual(ALL_MODEL_ROUTES('/inventory/Widget'));
  });

  it('emits no route when a piece of the path is computed, and marks the endpoints pathDynamic', async () => {
    const map = await mapOf({
      'models/widget.js': WIDGET_MODEL,
      'server.js': lines(
        `const express = require('express');`,
        `const { serve } = require('express-restify-mongoose');`,
        `const Widget = require('./models/widget');`,
        `const app = express();`,
        `const shared = { version: '/v1' };`,
        `serve(app, Widget, { prefix: process.env.API_PREFIX });`,
        `serve(app, Widget, { ...shared });`,
        `serve(app, Widget, { lowercase: true });`,
        `function register(model) { serve(app, model); }`,
        `register(Widget);`,
      ),
    });
    const library = map.endpoints.filter((e: any) => e.entryKind === 'library-route');
    expect(library).toHaveLength(4 * LIBRARY_ROUTE_REGISTRARS[0].operations.length);
    for (const e of library) {
      expect(e).not.toHaveProperty('route');
      expect(e).not.toHaveProperty('routeDynamic');
      expect(e.libraryRoute.pathDynamic).toBe(true);
      // The inputs the library reads are still known: only the path is not.
      expect(e.inputs.length + Number(e.libraryRoute.operation === 'deleteById')).toBeGreaterThan(0);
    }
    expect(map.coverage.notes.join(' ')).toContain('have a route that could not be established statically');
  });

  it('marks the routes pathDynamic when the router cannot be traced, since it may be mounted anywhere', async () => {
    const map = await mapOf({
      'models/widget.js': WIDGET_MODEL,
      'routes.js': lines(
        `const { serve } = require('express-restify-mongoose');`,
        `const Widget = require('./models/widget');`,
        `module.exports = function attach(router) { serve(router, Widget); };`,
      ),
    });
    const library = map.endpoints.filter((e: any) => e.entryKind === 'library-route');
    expect(library.length).toBeGreaterThan(0);
    for (const e of library) {
      expect(e.route).toBeUndefined();
      expect(e.libraryRoute.pathDynamic).toBe(true);
    }
  });

  it('marks the routes pathDynamic when the router is mounted at a path the map cannot read', async () => {
    const map = await mapOf({
      'models/widget.js': WIDGET_MODEL,
      'server.js': lines(
        `const express = require('express');`,
        `const { serve } = require('express-restify-mongoose');`,
        `const Widget = require('./models/widget');`,
        `const app = express();`,
        `const router = express.Router();`,
        `serve(router, Widget);`,
        `app.use(process.env.BASE, router);`,
      ),
    });
    const library = map.endpoints.filter((e: any) => e.entryKind === 'library-route');
    expect(library.length).toBeGreaterThan(0);
    for (const e of library) {
      expect(e.route).toBeUndefined();
      expect(e.libraryRoute.pathDynamic).toBe(true);
    }
  });

  it('gives no route for options written through after declaration, or an export assigned twice', async () => {
    const map = await mapOf({
      'config.js': lines(`exports.PREFIX = '/a';`, `exports.PREFIX = '/b';`),
      'models/widget.js': WIDGET_MODEL,
      'server.js': lines(
        `const express = require('express');`,
        `const { serve } = require('express-restify-mongoose');`,
        `const { PREFIX } = require('./config');`,
        `const Widget = require('./models/widget');`,
        `const app = express();`,
        `const opts = { prefix: '/api' };`,
        `opts.prefix = '/internal';`,
        `serve(app, Widget, opts);`,
        `serve(app, Widget, { prefix: PREFIX });`,
      ),
    });
    const library = map.endpoints.filter((e: any) => e.entryKind === 'library-route');
    expect(library.length).toBe(2 * LIBRARY_ROUTE_REGISTRARS[0].operations.length);
    for (const e of library) expect(e.route).toBeUndefined();
  });

  it('gives no route when the name option is not a non-empty string, since releases disagree on its meaning', async () => {
    for (const name of ['5', 'null', 'false', `''`, 'undefined']) {
      const routes = await libraryRoutes({
        'models/widget.js': WIDGET_MODEL,
        'server.js': lines(
          `const express = require('express');`,
          `const { serve } = require('express-restify-mongoose');`,
          `const Widget = require('./models/widget');`,
          `const app = express();`,
          `serve(app, Widget, { name: ${name} });`,
        ),
      });
      expect(routes).toContain('find GET <dynamic>');
      expect(routes.some((r: string) => r.includes('/api/v1/'))).toBe(false);
    }
  });

  it('emits the routes once per prefix when the router is mounted at several', async () => {
    const routes = await libraryRoutes({
      'models/widget.js': WIDGET_MODEL,
      'server.js': lines(
        `const express = require('express');`,
        `const { serve } = require('express-restify-mongoose');`,
        `const Widget = require('./models/widget');`,
        `const app = express();`,
        `const router = express.Router();`,
        `serve(router, Widget, { prefix: '', version: '' });`,
        `app.use('/a', router);`,
        `app.use('/b', router);`,
      ),
    });
    expect(routes.filter((r: string) => r.startsWith('find '))).toEqual(['find GET /a/Widget', 'find GET /b/Widget']);
  });

  it('ignores a serve that is not the registrar', async () => {
    const routes = await libraryRoutes({
      'server.js': lines(
        `const express = require('express');`,
        `const { serve } = require('express-restify-mongoose');`,
        `const mongoose = require('mongoose');`,
        `const Widget = mongoose.model('Widget', new mongoose.Schema({}));`,
        `const app = express();`,
        `function setup(serve) { serve(app, Widget); }`,
        `const files = { serve() {} };`,
        `files.serve(app, Widget);`,
      ),
      'other.js': lines(
        `const { serve } = require('static-files');`,
        `const mongoose = require('mongoose');`,
        `serve(require('express')(), mongoose.model('Widget', new mongoose.Schema({})));`,
      ),
    });
    expect(routes).toEqual([]);
  });
});

const FEATHERS_APP = (body: string[]) => lines(
  `import { feathers } from '@feathersjs/feathers';`,
  `import express, { rest } from '@feathersjs/express';`,
  `import { MemoryService } from '@feathersjs/memory';`,
  `const app = express(feathers());`,
  `app.configure(rest());`,
  ...body,
  `export default app;`,
);

describe('Feathers services mounted with app.use(path, service)', () => {
  it('emits each REST route of the service, trimming the path as Feathers does', async () => {
    const map = await mapOf({
      'app.ts': FEATHERS_APP([`app.use('notes/', new MemoryService());`]),
    });
    const library = map.endpoints.filter((e: any) => e.entryKind === 'library-route');
    expect(library.map((e: any) => `${e.libraryRoute.operation} ${e.method} ${e.route}`).sort()).toEqual([
      'create POST /notes',
      'find GET /notes',
      'get GET /notes/:id',
      'patch PATCH /notes',
      'patch PATCH /notes/:id',
      'remove DELETE /notes',
      'remove DELETE /notes/:id',
      'update PUT /notes',
      'update PUT /notes/:id',
    ]);
    const create = library.find((e: any) => e.libraryRoute.operation === 'create');
    expect(create).toMatchObject({ libraryRoute: { package: '@feathersjs/express', api: 'use', operation: 'create' }, sinks: [], flows: [] });
    // Feathers hands the service the whole query string and the whole body.
    expect(create.inputs).toEqual([
      { id: 'get:*', name: '*', source: 'query', runtimeParameter: 'query', requiresCapability: 'deep-key' },
      { id: 'post:*', name: '*', source: 'body', runtimeParameter: 'body', requiresCapability: 'deep-key' },
    ]);
  });

  it('recognizes services by shape, honours a literal methods option, and serves a custom method by POST', async () => {
    const routes = await libraryRoutes({
      'paths.ts': `export const REPORTS = '/reports';`,
      'services/reports.ts': lines(
        `export class ReportService {`,
        `  async find() { return []; }`,
        `  async rebuild(data: unknown) { return data; }`,
        `}`,
      ),
      'app.ts': FEATHERS_APP([
        `import { ReportService } from './services/reports';`,
        `import { REPORTS } from './paths';`,
        `const tags = { async get(id: string) { return { id }; } };`,
        `const audit = (req: any, res: any, next: any) => next();`,
        `app.use(REPORTS, audit, new ReportService(), { methods: ['find', 'rebuild'] });`,
        `app.use('/tags', tags);`,
      ]),
    });
    // The object only has `get`, and Feathers serves only the methods a service has.
    expect(routes).toEqual(['find GET /reports', 'get GET /tags/:id', 'rebuild POST /reports']);
  });

  it('emits the methods a service visibly has when no methods option is given', async () => {
    const routes = await libraryRoutes({
      'app.ts': FEATHERS_APP([
        `class Feed { async find() { return []; } async create(data: unknown) { return data; } static get() {} }`,
        `class Store extends MemoryService { async archive() {} }`,
        `app.use('/feed', new Feed());`,
        `app.use('/store', new Store());`,
      ]),
    });
    expect(routes.filter((r: string) => r.includes('/feed'))).toEqual(['create POST /feed', 'find GET /feed']);
    // A class extending a database adapter has every standard method.
    expect(routes.filter((r: string) => r.includes('/store'))).toHaveLength(LIBRARY_ROUTE_REGISTRARS[1].operations.length);
  });

  it('reads a methods list exported by another module, as generated apps declare it', async () => {
    const routes = await libraryRoutes({
      'users.shared.ts': lines(`export const userPath = 'users';`, `export const userMethods = ['find', 'get'] as const;`),
      'app.ts': FEATHERS_APP([
        `import { userPath, userMethods } from './users.shared';`,
        `app.use(userPath, new MemoryService(), { methods: userMethods });`,
      ]),
    });
    expect(routes).toEqual(['find GET /users', 'get GET /users/:id']);
  });

  it('gives the routes no path when the methods served cannot be read', async () => {
    const map = await mapOf({
      'app.ts': FEATHERS_APP([
        `import { BlobService } from 'feathers-blob';`,
        `const base = { events: [] };`,
        `const methods = ['find'];`,
        `methods.push('remove');`,
        `app.use('/spread', new MemoryService(), { ...base });`,
        `app.use('/mutated', new MemoryService(), { methods });`,
        `app.use('/computed', new MemoryService(), { methods: process.env.METHODS as any });`,
        `app.use('/blobs', new BlobService({}));`,
      ]),
    });
    const library = map.endpoints.filter((e: any) => e.entryKind === 'library-route');
    expect(library.length).toBe(4 * LIBRARY_ROUTE_REGISTRARS[1].operations.length);
    for (const e of library) {
      expect(e.route).toBeUndefined();
      expect(e.libraryRoute.pathDynamic).toBe(true);
    }
  });

  it('uses the fixed methods of a known service from another Feathers package', async () => {
    const routes = await libraryRoutes({
      'app.ts': FEATHERS_APP([
        `import { AuthenticationService } from '@feathersjs/authentication';`,
        `app.use('/authentication', new AuthenticationService(app));`,
      ]),
    });
    expect(routes).toEqual(['create POST /authentication', 'remove DELETE /authentication', 'remove DELETE /authentication/:id']);
  });

  it('reads an app built with require', async () => {
    const routes = await libraryRoutes({
      'app.js': lines(
        `const feathers = require('@feathersjs/feathers');`,
        `const express = require('@feathersjs/express');`,
        `const memory = require('feathers-memory');`,
        `const app = express(feathers());`,
        `app.configure(express.rest());`,
        `const notes = memory();`,
        `app.use('/notes', notes);`,
      ),
    });
    expect(routes).toContain('find GET /notes');
    expect(routes).toContain('remove DELETE /notes/:id');
  });

  it('composes with the mount prefix of the Express app it is served under', async () => {
    const routes = await libraryRoutes({
      'api.ts': FEATHERS_APP([`app.use('/notes', new MemoryService());`]),
      'server.ts': lines(
        `import express from 'express';`,
        `import api from './api';`,
        `const server = express();`,
        `server.use('/v1', api);`,
      ),
    });
    expect(routes).toContain('find GET /v1/notes');
    expect(routes).toContain('get GET /v1/notes/:id');
  });

  it('reads the Koa transport the same way', async () => {
    const routes = await libraryRoutes({
      'app.ts': lines(
        `import { feathers } from '@feathersjs/feathers';`,
        `import { koa, rest } from '@feathersjs/koa';`,
        `import { MemoryService } from '@feathersjs/memory';`,
        `const app = koa(feathers());`,
        `app.configure(rest());`,
        `app.use('items', new MemoryService());`,
      ),
    });
    expect(routes).toContain('find GET /items');
    // The Koa transport is 5.x only, which also serves POST on the member path; the 4.x Express one does not.
    expect(routes).toContain('create POST /items/:id');
  });

  it('emits no route for a service registered before the REST transport is configured', async () => {
    const routes = await libraryRoutes({
      'app.js': lines(
        `const feathers = require('@feathersjs/feathers');`,
        `const express = require('@feathersjs/express');`,
        `const app = express(feathers());`,
        `app.use('/early', { async find() { return []; } });`,
        `app.configure(express.rest());`,
        `app.use('/late', { async find() { return []; } });`,
      ),
    });
    expect(routes).toEqual(['find GET /late']);
  });

  it('emits no route for a computed service path', async () => {
    const map = await mapOf({
      'app.ts': FEATHERS_APP([`app.use(process.env.SERVICE_PATH as string, new MemoryService());`]),
    });
    const library = map.endpoints.filter((e: any) => e.entryKind === 'library-route');
    expect(library.length).toBe(LIBRARY_ROUTE_REGISTRARS[1].operations.length);
    for (const e of library) {
      expect(e.route).toBeUndefined();
      expect(e.libraryRoute).toMatchObject({ package: '@feathersjs/express', pathDynamic: true });
    }
  });

  it('does not take an object Express would treat as middleware, or a Koa app it could not start', async () => {
    const routes = await libraryRoutes({
      'app.ts': FEATHERS_APP([
        `app.use('/settings', { async get() { return {}; }, set() {} });`,
        `class Handler { find() { return []; } handle() {} }`,
        `app.use('/handled', new Handler());`,
      ]),
      'koa-default.ts': lines(
        `import { feathers } from '@feathersjs/feathers';`,
        `import koa, { rest } from '@feathersjs/koa';`,
        `import { MemoryService } from '@feathersjs/memory';`,
        `const app = koa(feathers());`,
        `app.configure(rest());`,
        `app.use('one', new MemoryService());`,
      ),
      'koa-middleware.ts': lines(
        `import { feathers } from '@feathersjs/feathers';`,
        `import { koa, rest } from '@feathersjs/koa';`,
        `import { MemoryService } from '@feathersjs/memory';`,
        `const app = koa(feathers());`,
        `app.configure(rest());`,
        `app.use('two', async (ctx: any, next: any) => next(), new MemoryService());`,
      ),
    });
    expect(routes).toEqual([]);
  });

  it('keeps routes registered directly on a Feathers app under the mount prefix of its parent', async () => {
    const map = await mapOf({
      'api.ts': FEATHERS_APP([`app.get('/health', (req: any, res: any) => res.send(req.query.q));`]),
      'server.ts': lines(`import express from 'express';`, `import api from './api';`, `const server = express();`, `server.use('/v1', api);`),
    });
    expect(map.endpoints.map((e: any) => `${e.method} ${e.route}`)).toEqual(['GET /v1/health']);
  });

  it('does not take middleware, routers, or an app without the REST transport for a service', async () => {
    const routes = await libraryRoutes({
      'app.ts': FEATHERS_APP([
        `function limiter(req: any, res: any, next: any) { next(); }`,
        `app.use('/static', express.static('public'));`,
        `app.use('/limited', limiter);`,
        `app.use('/router', express.Router());`,
        `app.use('/plain', { label: 'not a service' });`,
      ]),
      'socket-only.ts': lines(
        `import { feathers } from '@feathersjs/feathers';`,
        `import express from '@feathersjs/express';`,
        `import { MemoryService } from '@feathersjs/memory';`,
        `const app = express(feathers());`,
        `app.use('/hidden', new MemoryService());`,
      ),
      'plain-express.ts': lines(
        `import express from 'express';`,
        `const app = express();`,
        `app.use('/svc', { find() { return []; } });`,
      ),
    });
    expect(routes).toEqual([]);
  });
});

describe('maps without registrar calls', () => {
  it('emits no library routes and no library note', async () => {
    const map = await mapOf({
      'server.js': lines(
        `const express = require('express');`,
        `const app = express();`,
        `app.get('/health', (req, res) => res.send(req.query.q));`,
      ),
    });
    expect(map.endpoints.map((e: any) => e.entryKind)).toEqual(['route-registration']);
    expect(map.coverage.notes.join(' ')).not.toContain('library');
  });
});
