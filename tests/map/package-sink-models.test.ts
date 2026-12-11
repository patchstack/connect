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

/** How each package hands back the value an `instance` model's method is called on. */
const INSTANCES: Record<string, string[]> = {
  mongoose: ["lib.model('Thing', new lib.Schema({}))"],
  vm2: ['new lib.VM({ timeout: 100 })', 'new lib.NodeVM()'],
};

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
      return (INSTANCES[m.package] ?? []).map((make) => [
        `const lib = require('${m.package}');\nconst made = ${make};`,
        `made.${m.api}(${arg})`,
      ]);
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

  it('gives every package with instance models a way to make the instance in the tests', () => {
    for (const m of RECEIVER_MODELS.filter((r) => r.receiver === 'instance')) expect(INSTANCES[m.package], m.package).toBeDefined();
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

  for (const [label, setup, call] of [
    ['a Schema', "const mongoose = require('mongoose');", 'new mongoose.Schema({}).find(req.body.v)'],
    ['a Mongoose instance', "const mongoose = require('mongoose');", 'new mongoose.Mongoose().find(req.body.v)'],
    ['a destructured Schema', "const { Schema } = require('mongoose');", 'new Schema({}).exists(req.body.v)'],
  ] as const) {
    it(`is not a model query on ${label} constructed in the call`, async () => {
      const map = await mapOf({ 'server.js': server(setup, call) }, { mongoose: '8.0.0' });

      expect(map.endpoints[0]!.sinks.filter((s) => s.kind === 'db')).toEqual([]);
    });
  }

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

describe('vm2', () => {
  const esm = (setup: string, call: string) => server(setup, call).replace("const express = require('express');", "import express from 'express';");
  const evalFlow = (map: Awaited<ReturnType<typeof mapOf>>) =>
    map.endpoints[0]!.flows!.find((f) => f.input === 'v' && f.sink.kind === 'eval' && f.sink.package === 'vm2');

  it('models the APIs that take sandboxed code, and no other', () => {
    const apis = MODELS.filter((m) => m.package === 'vm2').map((m) => `${m.receiver} ${m.api}`).sort();
    expect(apis).toEqual(['constructor VMScript', 'export NodeVM.code', 'instance run']);
    for (const m of MODELS.filter((m) => m.package === 'vm2')) {
      expect(m).toMatchObject({ sinkKind: 'eval', argumentRole: 'code', argumentIndex: 0, candidateFamily: 'code-injection' });
    }
    expect(recognizedSinkKinds('vm2')).toEqual(['eval']);
  });

  for (const [label, setup, call] of [
    ['a VM constructed in the call', "const { VM } = require('vm2');", 'new VM({ timeout: 100 }).run(req.body.v)'],
    ['a NodeVM constructed in the call', "const { NodeVM } = require('vm2');", '(new NodeVM()).run(req.body.v)'],
    ['a VMScript run on a VM', "const { VM, VMScript } = require('vm2');\nconst vm = new VM();", 'vm.run(new VMScript(req.body.v))'],
  ] as const) {
    it(`runs request data in ${label}`, async () => {
      const map = await mapOf({ 'server.js': server(setup, call) }, { vm2: '3.9.19' });

      const flow = evalFlow(map)!;
      expect(flow, 'flow').toBeDefined();
      expect(flow.argumentRole).toBe('code');
      expect(flow.candidateFamily).toBe('code-injection');
    });
  }

  for (const [label, setup, call, op] of [
    ['a named import', "import { VM } from 'vm2';\nconst vm = new VM();", 'vm.run(req.body.v)', 'run'],
    ['a namespace import', "import * as vm2 from 'vm2';", 'new vm2.NodeVM().run(req.body.v)', 'run'],
    ['a default import', "import vm2 from 'vm2';", 'vm2.NodeVM.code(req.body.v)', 'NodeVM.code'],
    ['an aliased import', "import { VMScript as Script } from 'vm2';", 'new Script(req.body.v)', 'VMScript'],
  ] as const) {
    it(`reads ${label} as vm2`, async () => {
      const map = await mapOf({ 'server.ts': esm(setup, call) }, { vm2: '3.9.19' });

      const flow = evalFlow(map)!;
      expect(flow, 'flow').toBeDefined();
      expect(flow.sink.op).toBe(op);
      expect(flow.argumentRole).toBe('code');
      expect(flow.candidateFamily).toBe('code-injection');
    });
  }

  it('gives the filename and options of a run no code role', async () => {
    const map = await mapOf({ 'server.js': server("const { NodeVM } = require('vm2');", "NodeVM.code('1', req.body.v)") }, { vm2: '3.9.19' });

    const flow = evalFlow(map)!;
    expect(flow, 'flow').toBeDefined();
    expect(flow.argumentRole).toBe('unknown');
  });

  for (const [label, setup, call] of [
    ['a run on the module object', "const vm2 = require('vm2');", 'vm2.run(req.body.v)'],
    ['a destructured run', "const { run } = require('vm2');", 'run(req.body.v)'],
    ['a static code on VM, which vm2 does not have', "const { VM } = require('vm2');", 'VM.code(req.body.v)'],
    ['a file path', "const { NodeVM } = require('vm2');\nconst vm = new NodeVM();", 'Promise.all([NodeVM.file(req.body.v), vm.runFile(req.body.v)])'],
    ['a run on another package\'s VM', "const { VM } = require('other-sandbox');", 'new VM().run(req.body.v)'],
    ['a run on a local VM', 'class VM { run(c) { return c; } }', 'new VM().run(req.body.v)'],
    // Values a VM hands back are the sandboxed code's own objects: a request value passed to their `run`
    // is an argument to that code, not code.
    ['a run on what a VM ran', "const { VM } = require('vm2');\nconst vm = new VM();\nconst plugin = vm.run('({ run: (x) => x })');", 'plugin.run(req.body.v)'],
    ['a run on a module a NodeVM required', "const { NodeVM } = require('vm2');\nconst vm = new NodeVM();\nconst m = vm.require('x');", 'm.run(req.body.v)'],
    ['a run on a module required in the call', "const { NodeVM } = require('vm2');\nconst vm = new NodeVM();", "vm.require('task').run(req.body.v)"],
    ['a run on a sandbox global', "const { VM } = require('vm2');\nconst vm = new VM();", "Promise.all([vm.getGlobal('job').run(req.body.v), vm.sandbox.job.run(req.body.v)])"],
    ['a run on what NodeVM.code returned', "const { NodeVM } = require('vm2');\nconst mod = NodeVM.code('module.exports = {}');", 'mod.run(req.body.v)'],
    ['a run on a VMScript', "const { VMScript } = require('vm2');", "new VMScript('1').run(req.body.v)"],
    ['a run on the constructed module object', "const vm2 = require('vm2');", 'new vm2().run(req.body.v)'],
  ] as const) {
    it(`does not treat ${label} as a vm2 sink`, async () => {
      const map = await mapOf({ 'server.js': server(setup, call) }, { vm2: '3.9.19', 'other-sandbox': '1.0.0' });

      // A literal `new VMScript('1')` is its own sink; what is checked is that nothing is read as `run`.
      expect(map.endpoints[0]!.sinks.filter((s) => (s.package === 'vm2' || s.kind === 'eval') && s.op !== 'VMScript')).toEqual([]);
    });
  }
});
