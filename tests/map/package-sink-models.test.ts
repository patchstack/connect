import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildInputMap } from '../../src/map/index.js';
import { PACKAGE_SINK_MODELS, type PackageSinkModel } from '../../src/map/capabilities.js';
import { argumentRoleOf, CANDIDATE_FAMILIES, recognizedSinkKinds } from '../../src/map/sinks.js';

/**
 * Every package model with a `receiver` is recognized in each form that receiver names, and a request
 * value in its modeled argument produces a proven flow carrying the model's role and family.
 */

const MODELS: readonly PackageSinkModel[] = PACKAGE_SINK_MODELS;
const RECEIVER_MODELS = MODELS.filter((m) => m.receiver !== undefined);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function mapOf(files: Record<string, string>, deps: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-models-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { express: '4.18.2', ...deps } }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  }
  const { map } = await buildInputMap(dir, {});
  return map!;
}

const server = (setup: string, call: string) => [
  "const express = require('express');",
  setup,
  'const app = express();',
  `app.post('/v', async (req, res) => { await ${call}; res.end(); });`,
  'module.exports = app;',
].join('\n');

/** The ways a model's receiver can be written, as [setup, call] pairs with `req.body.v` in its argument. */
function forms(m: PackageSinkModel): Array<[string, string]> {
  const arg = m.argumentRole === 'options' ? '{ file: req.body.v }' : 'req.body.v';
  const [head, ...rest] = m.api.split('.');
  const member = rest.length > 0 ? `.${rest.join('.')}` : '';
  switch (m.receiver) {
    case 'module':
      return [[`const run = require('${m.package}');`, `run(${arg})`]];
    case 'export':
      return [
        [`const lib = require('${m.package}');`, `lib.${m.api}(${arg})`],
        [`const { ${head} } = require('${m.package}');`, `${head}${member}(${arg})`],
        [`const { ${head}: renamed } = require('${m.package}');`, `renamed${member}(${arg})`],
      ];
    case 'constructor':
      return [
        [`const lib = require('${m.package}');`, `new lib.${m.api}(${arg})`],
        [`const { ${m.api} } = require('${m.package}');`, `new ${m.api}(${arg})`],
      ];
    case 'instance':
      return [[
        `const lib = require('${m.package}');\nconst Model = lib.model('Thing', new lib.Schema({}));`,
        `Model.${m.api}(${arg})`,
      ]];
    default:
      return [];
  }
}

describe('each modeled package API', () => {
  for (const m of RECEIVER_MODELS) {
    for (const [setup, call] of forms(m)) {
      it(`${m.package} ${m.receiver} ${m.api}: ${call}`, async () => {
        const map = await mapOf({ 'server.js': server(setup, call) }, { [m.package]: '1.0.0' });

        const endpoint = map.endpoints.find((e) => e.route === '/v')!;
        const sink = endpoint.sinks.find((s) => s.package === m.package && s.kind === m.sinkKind);
        // A bare `fetch` imported from undici is the HTTP recognizer's, which names every such call `request`.
        const op = m.package === 'undici' && m.api === 'fetch' && call.startsWith('fetch(') ? 'request' : m.api;
        expect(sink, 'sink').toMatchObject({ kind: m.sinkKind, package: m.package, op, attribution: 'import' });
        const flow = endpoint.flows!.find((f) => f.input === 'v' && f.sink.kind === m.sinkKind && f.sink.package === m.package);
        expect(flow, 'flow').toBeDefined();
        expect(['exact-local', 'transformed-local']).toContain(flow!.confidence);
        expect(flow!.argumentRole).toBe(m.argumentRole);
        expect(flow!.candidateFamily).toBe(m.candidateFamily);
        expect(map.imports!.find((i) => i.package === m.package)!.recognizedSinkKinds).toContain(m.sinkKind);
      });
    }
  }
});

describe('the table', () => {
  it('claims a family only where the generic role table grants one', () => {
    for (const m of MODELS) {
      expect(m.candidateFamily, `${m.package} ${m.api}`).toBe(CANDIDATE_FAMILIES[m.sinkKind]?.[m.argumentRole]);
    }
  });

  it('names a modeled argument for every record, and the role sits at that index', () => {
    for (const m of MODELS) {
      const index = m.argumentIndex ?? 0;
      expect(argumentRoleOf(m.sinkKind, m.api, index, index + 1, m.package)).toBe(m.argumentRole);
    }
  });

  it('models nothing twice', () => {
    const keys = MODELS.map((m) => `${m.package}|${m.receiver ?? ''}|${m.api}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('leaves packages whose flaws sit in their own protocol parsing unmodeled', () => {
    for (const pkg of ['node-forge', 'fast-jwt', 'nodemailer']) expect(recognizedSinkKinds(pkg)).toEqual([]);
  });
});

describe('a model is one package\'s API', () => {
  it('does not lend its role to a same-named method of another package', () => {
    // undici's `request(url)` and an unrelated `request` method with no generic role entry.
    expect(argumentRoleOf('db', 'find', 0, 1, 'mongoose')).toBe('values');
    expect(argumentRoleOf('db', 'find', 0, 1, 'pg')).toBe('unknown');
    expect(argumentRoleOf('db', 'find', 0, 1)).toBe('unknown');
  });

  it('keeps the generic role of the arguments it does not model', async () => {
    const map = await mapOf({ 'server.js': server("const spawn = require('cross-spawn');", "spawn('ls', [req.body.v])") }, { 'cross-spawn': '7.0.6' });

    const flow = map.endpoints[0]!.flows!.find((f) => f.input === 'v' && f.sink.kind === 'exec')!;
    expect(flow.argumentRole).toBe('args');
  });

  it('reads a module called under any local name as the API it is', async () => {
    const map = await mapOf({ 'server.js': server("const crossSpawn = require('cross-spawn');", 'crossSpawn(req.body.v)') }, { 'cross-spawn': '7.0.6' });

    const flow = map.endpoints[0]!.flows!.find((f) => f.input === 'v' && f.sink.kind === 'exec')!;
    expect(flow.sink.op).toBe('spawn');
    expect(flow.argumentRole).toBe('command');
    expect(flow.candidateFamily).toBe('command-injection');
  });

  it('follows a model defined in another module of the app', async () => {
    const map = await mapOf({
      'models/user.ts': "import mongoose from 'mongoose';\nexport const User = mongoose.model('User', new mongoose.Schema({}));\n",
      'server.ts': server("import { User } from './models/user';", 'User.findOne(req.body.v)').replace("const express = require('express');", "import express from 'express';"),
    }, { mongoose: '8.0.0' });

    const flow = map.endpoints[0]!.flows!.find((f) => f.input === 'v' && f.sink.kind === 'db')!;
    expect(flow.sink).toMatchObject({ package: 'mongoose', op: 'findOne' });
    expect(flow.argumentRole).toBe('values');
    expect(flow.candidateFamily).toBeUndefined();
  });
});

describe('a name that only matches', () => {
  it('is app code when the receiver is local', async () => {
    const map = await mapOf({
      'server.js': server("const tar = { x: (o) => o };\nconst Model = { find: (f) => f };", 'Promise.all([tar.x({ file: req.body.v }), Model.find(req.body.v)])'),
    }, { tar: '7.0.0', mongoose: '8.0.0' });

    expect(map.endpoints[0]!.sinks.filter((s) => s.package === 'tar' || s.package === 'mongoose')).toEqual([]);
  });

  it('is not undici when the constructor comes from another package', async () => {
    const map = await mapOf({ 'server.js': server("const { Client } = require('pg');", 'new Client(req.body.v)') }, { pg: '8.0.0' });

    expect(map.endpoints[0]!.sinks.filter((s) => s.kind === 'http')).toEqual([]);
  });

  it('is not a model query when called on the module object rather than on a model', async () => {
    const map = await mapOf({ 'server.js': server("const mongoose = require('mongoose');", 'mongoose.find(req.body.v)') }, { mongoose: '8.0.0' });

    expect(map.endpoints[0]!.sinks.filter((s) => s.kind === 'db')).toEqual([]);
  });

  it('is not a mongoose query on a value another package returned', async () => {
    const map = await mapOf({ 'server.js': server("const _ = require('lodash');\nconst rows = _.chain([]);", 'rows.find(req.body.v)') }, { lodash: '4.17.21' });

    expect(map.endpoints[0]!.sinks.filter((s) => s.kind === 'db')).toEqual([]);
  });

  it('is not the package\'s API when a parameter shadows the import', async () => {
    const map = await mapOf({
      'server.js': server("const tar = require('tar');\nconst run = (tar, o) => tar.x(o);", 'run({ x: (o) => o }, { file: req.body.v })'),
    }, { tar: '7.0.0' });

    expect(map.endpoints[0]!.sinks.filter((s) => s.package === 'tar')).toEqual([]);
  });

  it('is not an export call when the receiver is a value the package returned', async () => {
    // `connect` is modeled on the module; a model has no such method, and its value is not the module.
    const map = await mapOf({
      'server.js': server("const mongoose = require('mongoose');\nconst Model = mongoose.model('T', new mongoose.Schema({}));", 'Model.connect(req.body.v)'),
    }, { mongoose: '8.0.0' });

    expect(map.endpoints[0]!.sinks.filter((s) => s.package === 'mongoose')).toEqual([]);
  });

  it('is not a module call on a named export the model does not list', async () => {
    const map = await mapOf({ 'server.js': server("const { Agent } = require('undici');", 'new Agent(req.body.v)') }, { undici: '6.0.0' });

    expect(map.endpoints[0]!.sinks.filter((s) => s.package === 'undici')).toEqual([]);
  });
});
