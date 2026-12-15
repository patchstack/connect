import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildInputMap } from '../../src/map/index.js';

const dirs: string[] = [];
function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'handler-refs-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { express: '^4', axios: '^1', lodash: '^4' } }));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function endpoints(files: Record<string, string>) {
  const { map }: any = await buildInputMap(tree(files));
  return (map?.endpoints ?? []).map((e: any) => ({
    route: e.route,
    method: e.method,
    file: e.file,
    proven: e.flows.some((f: any) => f.confidence === 'exact-local' && f.ruleGeneratable === true),
    sinks: e.sinks.map((s: any) => s.package).sort(),
  }));
}

const PROXY = `async (req, res) => { const r = await axios.get(req.query.url); res.send(r.data); }`;

describe('route handlers passed by reference', () => {
  it('follows a CommonJS controller module read off the module object', async () => {
    const eps = await endpoints({
      'server.js': `const express = require('express');\nconst ctrl = require('./controllers/pages');\nconst app = express();\napp.get('/proxy', ctrl.proxy);`,
      'controllers/pages.js': `const axios = require('axios');\nexports.proxy = ${PROXY};`,
    });
    expect(eps).toEqual([{ route: '/proxy', method: 'GET', file: 'controllers/pages.js', proven: true, sinks: ['axios'] }]);
  });

  it('follows a named ESM import, a default-exported object and a class static method', async () => {
    const eps = await endpoints({
      'app.ts': `import express from 'express'; import router from './routes'; const app = express(); app.use(router);`,
      'routes.ts': [
        `import express from 'express';`,
        `import { proxy } from './named';`,
        `import users from './users';`,
        `import { OrdersController } from './orders';`,
        `const router = express.Router();`,
        `router.get('/a', proxy);`,
        `router.post('/b', users.fetch);`,
        `router.put('/c', OrdersController.sync);`,
        `export default router;`,
      ].join('\n'),
      'named.ts': `import axios from 'axios';\nexport const proxy = ${PROXY};`,
      'users.ts': `import axios from 'axios';\nconst fetch = ${PROXY};\nexport default { fetch };`,
      'orders.ts': `import axios from 'axios';\nexport class OrdersController {\n  static async sync(req, res) { const r = await axios.get(req.body.url); res.send(r.data); }\n}`,
    });
    expect(eps.map((e: any) => [e.route, e.method, e.file, e.proven])).toEqual([
      ['/a', 'GET', 'named.ts', true],
      ['/b', 'POST', 'users.ts', true],
      ['/c', 'PUT', 'orders.ts', true],
    ]);
  });

  it('follows module.exports objects and a same-file function, through wrappers and bind', async () => {
    const eps = await endpoints({
      'app.js': [
        `const express = require('express');`,
        `const axios = require('axios');`,
        `const asyncHandler = (fn) => (req, res, next) => fn(req, res).catch(next);`,
        `const { proxy } = require('./c');`,
        `const app = express();`,
        `async function local(req, res) { const r = await axios.get(req.query.u); res.send(r.data); }`,
        `app.get('/x', asyncHandler(proxy));`,
        `app.get('/y/:u', local.bind(null));`,
      ].join('\n'),
      'c.js': `const axios = require('axios');\nconst proxy = ${PROXY};\nmodule.exports = { proxy };`,
    });
    expect(eps.map((e: any) => [e.route, e.file, e.proven])).toEqual([
      ['/y/:u', 'app.js', true],
      ['/x', 'c.js', true],
    ]);
  });

  it('only follows wrappers that forward the original request', async () => {
    const root = tree({
      'app.js': [
        `const express = require('express');`,
        `const lodash = require('lodash');`,
        `const app = express();`,
        `const display = (req, res) => res.send(lodash.upperCase(req.query.label));`,
        `const ignore = (_handler) => (_req, res) => res.send('hello');`,
        `const replace = (handler) => (_req, res) => handler({query: {label: 'hello'}}, res);`,
        `const forward = (handler) => (...args) => handler(...args);`,
        `app.get('/ignored', ignore(display));`,
        `app.get('/fixed', replace(display));`,
        `app.get('/label', forward(display));`,
      ].join('\n'),
    });
    const { map }: any = await buildInputMap(root);
    expect(map.endpoints.map((e: any) => [e.route, e.inputs.map((i: any) => i.name)])).toEqual([
      ['/label', ['label']],
    ]);
    expect(map.coverage.notes.join(' ')).toContain('2 route(s) have a handler that could not be traced');
  });

  it('follows canonical async wrappers and verified local imported wrappers', async () => {
    const factory = `(fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)`;
    const eps = await endpoints({
      'app.ts': [
        `import express from 'express';`,
        `import { proxy } from './ctrl';`,
        `import { wrap } from './async';`,
        `import wrapPackage from 'express-async-handler';`,
        `const wrapCommonJs = require('express-async-handler');`,
        `const local = ${factory};`,
        `const app = express();`,
        `app.get('/local', local(proxy));`,
        `app.get('/imported', wrap(proxy));`,
        `app.get('/package-esm', wrapPackage(proxy));`,
        `app.get('/package-cjs', wrapCommonJs(proxy));`,
      ].join('\n'),
      'async.ts': `export const wrap = ${factory};`,
      'ctrl.ts': `import axios from 'axios'; export const proxy = ${PROXY};`,
    });
    expect(eps.map((e) => [e.route, e.file, e.proven])).toEqual([
      ['/local', 'ctrl.ts', true], ['/imported', 'ctrl.ts', true], ['/package-esm', 'ctrl.ts', true], ['/package-cjs', 'ctrl.ts', true],
    ]);
  });

  it('resolves a controller alias, and accounts for aliases with no proven target', async () => {
    const { map, error } = await buildInputMap(tree({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'src', paths: { '@/*': ['*'], '@missing': ['missing'] } } }),
      'app.ts': [
        `import express from 'express';`,
        `import { proxy } from '@/ctrl';`,
        `import missing from '@missing';`,
        `const app = express();`,
        `app.get('/proxy', proxy);`,
        `app.get('/missing', missing);`,
      ].join('\n'),
      'src/ctrl.ts': `import axios from 'axios'; export const proxy = ${PROXY};`,
    }));
    if (!map) throw new Error(error);
    expect(map.endpoints).toEqual([expect.objectContaining({
      route: '/proxy', file: 'src/ctrl.ts', flows: expect.arrayContaining([expect.objectContaining({ ruleGeneratable: true })]),
    })]);
    expect(map.coverage.notes.join(' ')).toContain('1 route(s) have a handler that could not be traced');
  });

  it('withholds handler aliases that resolve outside the project', async () => {
    const outside = tree({ 'ctrl.ts': `import axios from 'axios'; export const proxy = ${PROXY};` });
    const root = tree({
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@ctrl': [join(outside, 'ctrl.ts')] } } }),
      'app.ts': `import express from 'express'; import { proxy } from '@ctrl'; const app = express(); app.get('/proxy', proxy);`,
    });
    const { map, error } = await buildInputMap(root);
    if (!map) throw new Error(error);
    expect(map.endpoints).toEqual([]);
    expect(map.coverage.notes.join(' ')).toContain('1 route(s) have a handler that could not be traced');
  });

  it('does not treat a bound positional argument as a live request', async () => {
    const root = tree({
      'app.js': [
        `const express = require('express');`,
        `const lodash = require('lodash');`,
        `const app = express();`,
        `function display(settings, req, res) { res.send(lodash.upperCase(settings.query.heading)); }`,
        `app.get('/fixed', display.bind(null, {query: {heading: 'hello'}}));`,
      ].join('\n'),
    });
    const { map }: any = await buildInputMap(root);
    expect(map.endpoints).toEqual([]);
  });

  it('makes no endpoint of a mounted router, a static handler or a package middleware', async () => {
    const eps = await endpoints({
      'server.js': [
        `const express = require('express');`,
        `const api = require('./api');`,
        `const app = express();`,
        `app.use('/api', api);`,
        `app.use('/static', express.static('public'));`,
        `app.use('/limited', require('express-rate-limit')({ max: 5 }));`,
      ].join('\n'),
      'api.js': `const express = require('express');\nconst router = express.Router();\nmodule.exports = router;`,
    });
    expect(eps).toEqual([]);
  });

  it('leaves a handler it cannot find out, and says so', async () => {
    const root = tree({
      'server.js': `const express = require('express');\nconst c = require('./c');\nconst app = express();\napp.get('/z', c.make());\napp.get('/w', c.missing);`,
      'c.js': `exports.make = () => (req, res) => res.send('ok');`,
    });
    const { map }: any = await buildInputMap(root);
    expect(map.endpoints).toEqual([]);
    expect(map.coverage.notes.join(' ')).toContain('2 route(s) have a handler that could not be traced');
  });

  it('reads the handler module.exports holds, not one set on the object it replaced', async () => {
    const eps = await endpoints({
      'server.js': `const express = require('express');\nconst a = require('./a');\nconst b = require('./b');\nconst app = express();\napp.get('/a', a.proxy);\napp.get('/b', b.proxy);`,
      // `exports` still names the replaced object, before and after the reassignment.
      'a.js': `const axios = require('axios');\nexports.proxy = ${PROXY};\nmodule.exports = { proxy: (req, res) => res.send('static') };\nexports.proxy = ${PROXY};`,
      // `module.exports.x` after the reassignment is on the exported object.
      'b.js': `const axios = require('axios');\nmodule.exports = { proxy: (req, res) => res.send('static') };\nmodule.exports.proxy = ${PROXY};`,
    });
    expect(eps).toEqual([
      { route: '/a', method: 'GET', file: 'a.js', proven: false, sinks: [] },
      { route: '/b', method: 'GET', file: 'b.js', proven: true, sinks: ['axios'] },
    ]);
  });
});

describe('a request namespace passed whole to a dependency', () => {
  it('links it as an input named * addressed by the keyless body parameter', async () => {
    const root = tree({
      'app.js': [
        `const express = require('express');`,
        `const _ = require('lodash');`,
        `const app = express();`,
        `app.post('/s', (req, res) => res.json(_.merge({}, { theme: 'light' }, req.body)));`,
        `app.post('/u', (req, res) => res.json(_.merge({}, req.body.prefs)));`,
      ].join('\n'),
    });
    const { map }: any = await buildInputMap(root);
    const [whole, field] = map.endpoints;
    expect(whole.inputs).toEqual([{ id: 'post:*', name: '*', source: 'body', runtimeParameter: 'body', requiresCapability: 'deep-key' }]);
    expect(whole.dependencyInputFlows).toEqual([expect.objectContaining({ api: 'merge', input: '*', inputId: 'post:*', argumentIndex: 2, argumentUse: 'direct' })]);
    expect(whole.flows).toEqual([]);
    // A field read is linked as before, adds no whole-namespace input, and needs no capability.
    expect(field.inputs.map((i: any) => i.id)).toEqual(['post:prefs']);
    expect(field.inputs[0]).not.toHaveProperty('requiresCapability');
    expect(field.dependencyInputFlows[0]).toMatchObject({ input: 'prefs', inputId: 'post:prefs' });
  });

  it('addresses a whole query string by the keyless query parameter, and leaves a whole cookie jar unaddressed', async () => {
    const root = tree({
      'app.js': [
        `const express = require('express');`,
        `const _ = require('lodash');`,
        `const app = express();`,
        `app.get('/q', (req, res) => res.json(_.defaultsDeep({}, req.query)));`,
        `app.get('/c', (req, res) => res.json(_.defaultsDeep({}, req.cookies)));`,
      ].join('\n'),
    });
    const { map }: any = await buildInputMap(root);
    const [query, cookies] = map.endpoints;
    expect(query.inputs).toEqual([{ id: 'get:*', name: '*', source: 'query', runtimeParameter: 'query', requiresCapability: 'deep-key' }]);
    expect(query.dependencyInputFlows).toEqual([expect.objectContaining({ api: 'defaultsDeep', inputId: 'get:*', argumentIndex: 1 })]);
    expect(cookies.inputs).toEqual([expect.objectContaining({ id: 'cookie:*', name: '*', source: 'cookie', runtimeParameter: null })]);
    expect(cookies.inputs[0]).not.toHaveProperty('requiresCapability');
  });
});

describe('handler references and shadowing', () => {
  it('reads a local handler that shadows an import of the same name', async () => {
    const eps = await endpoints({
      'a.js': `const _ = require('lodash');\nexports.handler = (req, res) => res.json(_.merge({}, req.body));`,
      'server.js': [
        `const express = require('express');`,
        `const { exec } = require('child_process');`,
        `const { handler } = require('./a');`,
        `const app = express();`,
        `function mount(app) {`,
        `  const handler = (req, res) => exec(req.query.cmd);`,
        `  app.get('/inner', handler);`,
        `}`,
        `mount(app);`,
      ].join('\n'),
    });
    expect(eps).toEqual([expect.objectContaining({ route: '/inner', file: 'server.js', proven: true })]);
  });
});
