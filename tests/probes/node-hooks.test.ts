import { describe, it, expect } from 'vitest';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { bundleForNode, repoRoot, runNode, scratchDir } from './helpers.js';
import { unavailable } from './environments.js';
import { PLAN_FOLDER } from '../../src/probes/plan-cache.js';

/** The plan files a cache directory holds, one per plan. */
function cachedPlanFiles(dir: string): string[] {
  const folder = join(dir, PLAN_FOLDER);
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true }).map(String).filter((f) => f.endsWith('.json')).map((f) => join(folder, f));
}

// The load-time hooks, run in a child process as an application would preload them.
const skip = unavailable('node-hook') !== null;

function app(dir: string): string {
  const pkg = join(dir, 'node_modules', 'esm-in-js');
  mkdirSync(pkg, { recursive: true });
  // No "type": "module": Node tells this file is a module from its syntax alone.
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'esm-in-js', version: '1.0.0', main: 'index.js' }));
  writeFileSync(join(pkg, 'index.js'), 'export function twice(x) { return Math.abs(x) * 2; }\n');
  const entry = join(dir, 'entry.cjs');
  writeFileSync(
    entry,
    [
      "const { twice } = require('esm-in-js');",
      'const reg = globalThis.__patchstack_probes;',
      'console.log(JSON.stringify({ value: twice(21), modules: reg.m.length, marker: globalThis.__marker ?? null }));',
    ].join('\n'),
  );
  return entry;
}

async function run(dir: string, entry: string): Promise<{ value: number; modules: number; marker: unknown }> {
  const preload = await bundleForNode(join(repoRoot, 'tests', 'probes', 'hook-preload.ts'), 'hook-preload');
  const out = runNode(['--import', preload, entry], { cwd: dir, env: { PS_TEST_CACHE_DIR: join(dir, '.probe-cache') } });
  return JSON.parse(out.trim().split('\n').pop()!);
}

describe.skipIf(skip)('load-time hooks', () => {
  it('instrument a .js file with module syntax that require() loads, and leave it a module', async () => {
    const { dir, remove } = scratchDir('hooks-esm-js');
    try {
      const entry = app(dir);
      expect(await run(dir, entry)).toEqual({ value: 42, modules: 1, marker: null });
    } finally {
      remove();
    }
  });

  it('give every package patch sites by default: a Node process, never a bundle', async () => {
    const { dir, remove } = scratchDir('hooks-patch-sites');
    try {
      const entry = app(dir);
      const preload = await bundleForNode(join(repoRoot, 'tests', 'probes', 'hook-preload.ts'), 'hook-preload');
      const cacheDir = join(dir, '.probe-cache');
      runNode(['--import', preload, entry], { cwd: dir, env: { PS_TEST_CACHE_DIR: cacheDir, PS_TEST_PATCH_SITES: 'default' } });
      // esm-in-js is in no default patch set: its plan has patch sites only because the hooks default to all.
      const cached = cachedPlanFiles(cacheDir).map((f) => readFileSync(f, 'utf8')).join('\n');
      expect(cached).toContain('esm-in-js');
      expect(cached).toMatch(/"patchSites":\s*true/);
      expect(cached).not.toMatch(/"patchSites":\s*false/);
    } finally {
      remove();
    }
  });

  it('instrument a worker thread the application starts, which runs the preload again', async () => {
    const { dir, remove } = scratchDir('hooks-worker');
    try {
      app(dir);
      const entry = join(dir, 'worker.cjs');
      writeFileSync(entry, [
        "const { Worker, isMainThread, parentPort } = require('node:worker_threads');",
        "if (isMainThread) new Worker(__filename).on('message', (m) => console.log(JSON.stringify(m)));",
        "else { const { twice } = require('esm-in-js'); parentPort.postMessage({ value: twice(21), modules: globalThis.__patchstack_probes?.m.length ?? 0, marker: null }); }",
      ].join('\n'));
      expect(await run(dir, entry)).toEqual({ value: 42, modules: 1, marker: null });
    } finally {
      remove();
    }
  });

  it('use a cached plan only if it fits the file, and never take code from the cache', async () => {
    const { dir, remove } = scratchDir('hooks-cache');
    try {
      const entry = app(dir);
      expect(await run(dir, entry)).toEqual({ value: 42, modules: 1, marker: null });
      const files = cachedPlanFiles(join(dir, '.probe-cache'));
      expect(files).toHaveLength(1);
      // A cache entry changed by someone else: a parameter list that is not one, and a moved probe.
      const plan = JSON.parse(readFileSync(files[0]!, 'utf8'));
      plan.sites[0].args = ['x); globalThis.__marker = 1; (x'];
      plan.ops[0][0] = 0;
      writeFileSync(files[0]!, JSON.stringify(plan));
      expect(await run(dir, entry)).toEqual({ value: 42, modules: 1, marker: null });
      // The plan was made again from the file and written back.
      const rewritten = JSON.parse(readFileSync(files[0]!, 'utf8'));
      expect(rewritten.sites[0].args).not.toEqual(plan.sites[0].args);
    } finally {
      remove();
    }
  });
});

// Before Node 24 the load-time path compiles CommonJS through Node's own loader and ES modules through an
// off-thread loader. Node 22's registerHooks would break a CommonJS module requiring an ES module.
const OLDER = ['v22.22.1', 'v22.12.0'].map((v) => join(process.env.HOME ?? '', '.nvm', 'versions', 'node', v, 'bin', 'node')).filter(existsSync);

describe.skipIf(OLDER.length === 0)('load-time probes before Node 24', () => {
  for (const node of OLDER) {
    it(`instrument CommonJS and ES modules and block on ${node.split('/').at(-3)}`, async () => {
      const { dir, remove } = scratchDir('hooks-older');
      try {
        const write = (pkg: string, files: Record<string, string>) => {
          mkdirSync(join(dir, 'node_modules', pkg), { recursive: true });
          for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'node_modules', pkg, name), text);
        };
        // An ES module app importing CommonJS that requires an ES module: what Node 22's hooks break.
        write('cjs-a', { 'package.json': JSON.stringify({ name: 'cjs-a', version: '1.0.0', main: 'index.js' }), 'index.js': "const b = require('esm-b'); exports.f = function f(x) { return b.g(x) + 1; };\n" });
        write('esm-b', { 'package.json': JSON.stringify({ name: 'esm-b', version: '1.0.0', type: 'module', main: 'index.js' }), 'index.js': 'export function g(x) { return Number(x) * 2; }\n' });
        // An ES module reached only through require(): Node hands its source to the CommonJS compiler.
        write('cjs-d', { 'package.json': JSON.stringify({ name: 'cjs-d', version: '1.0.0', main: 'index.js' }), 'index.js': "const e = require('esm-e'); exports.k = function k(x) { return e.m(x); };\n" });
        write('esm-e', { 'package.json': JSON.stringify({ name: 'esm-e', version: '1.0.0', type: 'module', main: 'index.js' }), 'index.js': 'export function m(x) { return String(x).length; }\n' });
        write('esm-c', { 'package.json': JSON.stringify({ name: 'esm-c', version: '1.0.0', type: 'module', main: 'index.js' }), 'index.js': 'export function h(x) { return String(x).trim(); }\n' });
        const runtime = join(repoRoot, 'src', 'protect', 'probes', 'runtime.js');
        const entry = join(dir, 'entry.mjs');
        writeFileSync(entry, [
          `import { activateProbeRules, configureProbes, runInProbeRequest } from ${JSON.stringify(runtime)};`,
          "import a from 'cjs-a';",
          "import { h } from 'esm-c';",
          "import d from 'cjs-d';",
          'configureProbes({ report: () => {} });',
          "const rule = (id, pkg, fn) => ({ id, probe: { package: pkg, function: fn }, check: { on: 'arg:0', type: 'maxLength', value: 3 }, action: 'block', mode: 'block' });",
          "const r = activateProbeRules([rule('a', 'cjs-a', 'exports.f'), rule('c', 'esm-c', 'h'), rule('e', 'esm-e', 'm')]);",
          "const blocked = (fn) => { try { runInProbeRequest({}, fn); return false; } catch (e) { return e.code === 'PATCHSTACK_PROBE_BLOCKED'; } };",
          "console.log(JSON.stringify({ value: a.f(2), trimmed: h(' x '), active: r.active.map((x) => x.id).sort(), a: blocked(() => a.f('long input')), c: blocked(() => h('long input')), e: blocked(() => d.k('long input')), length: d.k('ab') }));",
        ].join('\n'));
        const preload = await bundleForNode(join(repoRoot, 'tests', 'probes', 'hook-preload.ts'), 'hook-preload');
        const loader = await bundleForNode(join(repoRoot, 'src', 'probes', 'loader.ts'), 'probes-loader');
        const out = execFileSync(node, ['--import', preload, entry], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, PS_TEST_CACHE_DIR: '', PS_TEST_LOADER: pathToFileURL(loader).href, NODE_PATH: join(repoRoot, 'node_modules') },
        });
        expect(JSON.parse(out.trim().split('\n').pop()!)).toEqual({ value: 5, trimmed: 'x', active: ['a', 'c', 'e'], a: true, c: true, e: true, length: 2 });
        // The loader thread sees no exit event: it writes its plans shortly after the last new one, so a
        // server that keeps running has them cached for its next start.
        const cacheDir = join(dir, '.probe-cache');
        writeFileSync(join(dir, 'serve.mjs'), `await import(${JSON.stringify(pathToFileURL(entry).href)}); await new Promise((r) => setTimeout(r, 500));\n`);
        execFileSync(node, ['--import', preload, join(dir, 'serve.mjs')], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, PS_TEST_CACHE_DIR: cacheDir, PS_TEST_LOADER: pathToFileURL(loader).href, NODE_PATH: join(repoRoot, 'node_modules') },
        });
        expect(cachedPlanFiles(cacheDir).length).toBeGreaterThan(0);
      } finally {
        remove();
      }
    }, 60_000);
  }
});
