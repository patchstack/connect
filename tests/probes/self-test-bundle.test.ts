import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { instrumentOnDisk, restoreOnDisk } from '../../src/probes/disk.js';
import { uninstrumentedEntryBundle } from '../../src/protect/probes/self-test.js';
import { REGISTRY_VERSION } from '../../src/protect/probes/stub.js';
import { repoRoot, scratchDir } from './helpers.js';

// The self-test where the server runs from a bundle of its dependencies. The canary loads from
// node_modules, where `probes instrument` gave it a probe, so on its own it says `working` whatever the
// bundle carries: a bundle with no probe in it must make that `partial`, minified or not, with the guard
// inside the bundle or outside it; a bundle the build plugin instrumented stays `working`.
//
// Needs `npm run build` first (the package's `dist`).
const built = existsSync(join(repoRoot, 'dist', 'protect.js')) && existsSync(join(repoRoot, 'dist', 'probe-canary.cjs'));

const GUARD = [
  "import { createProtection } from '@patchstack/connect/protect';",
  "import rules from './rules.json' with { type: 'json' };",
  "export const protection = await createProtection({ rules, mode: 'block' });",
].join('\n');

const SERVER = [
  "import { protection } from './patchstack/guard.mjs';",
  "import { run } from 'big-dep';",
  'console.log(run(3));',
  'await protection.stop();',
].join('\n');

/** A dependency large enough that a bundle of it is one by size alone: many small functions, as a framework is. */
function bigDep(): string {
  const lines = ["'use strict';"];
  for (let i = 0; i < 2500; i++) lines.push(`function step${i}(value) { if (typeof value !== 'number') throw new TypeError('step${i}: ' + typeof value); return value + ${i % 7}; }`);
  lines.push(`exports.run = function run(value) { let out = value; ${Array.from({ length: 2500 }, (_, i) => `out = step${i}(out);`).join(' ')} return out; };`);
  return lines.join('\n');
}

describe.skipIf(!built)('the probe self-test where the server runs from a bundle', () => {
  const scratch = scratchDir('self-test-bundle');
  const dir = scratch.dir;

  beforeAll(() => {
    const connect = join(dir, 'node_modules', '@patchstack', 'connect');
    mkdirSync(connect, { recursive: true });
    cpSync(join(repoRoot, 'package.json'), join(connect, 'package.json'));
    cpSync(join(repoRoot, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
    symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(dir, 'node_modules', 'typescript'));
    const dep = join(dir, 'node_modules', 'big-dep');
    mkdirSync(dep, { recursive: true });
    writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'big-dep', version: '1.0.0', main: 'index.js' }));
    writeFileSync(join(dep, 'index.js'), bigDep());
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, type: 'module', dependencies: { '@patchstack/connect': '*', 'big-dep': '1.0.0' } }));
    mkdirSync(join(dir, 'patchstack'), { recursive: true });
    writeFileSync(join(dir, 'patchstack', 'guard.mjs'), GUARD);
    cpSync(join(repoRoot, 'src', 'protect', 'templates', 'rules.json'), join(dir, 'patchstack', 'rules.json'));
    writeFileSync(join(dir, 'server.mjs'), SERVER);
  });
  afterAll(() => scratch.remove());

  /** Bundle the server from the original files (with the plugin or without it), then instrument node_modules, as `protect` wires the step after a bundler. */
  async function bundle(name: string, options: { minify?: boolean; plugin?: boolean; guardExternal?: boolean }): Promise<string> {
    const esbuild = await import('esbuild');
    const outfile = join(dir, `${name}.mjs`);
    // `probes restore` before the bundler, as the build script runs it.
    restoreOnDisk(dir);
    await esbuild.build({
      entryPoints: [join(dir, 'server.mjs')], bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile,
      absWorkingDir: dir, logLevel: 'silent', minify: options.minify === true,
      external: ['typescript', '@patchstack/connect', ...(options.guardExternal ? ['./patchstack/*'] : [])],
      plugins: options.plugin ? [patchstackProbesEsbuild({ include: ['*'] }) as never] : [],
    });
    instrumentOnDisk(dir);
    return outfile;
  }

  /** The self-test line the started bundle logs. */
  function selfTest(file: string): string {
    const run = spawnSync(process.execPath, [file], {
      cwd: dir, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PATCHSTACK_TELEMETRY: 'off', PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', NODE_OPTIONS: '' },
    });
    const out = `${run.stdout}${run.stderr}`;
    return /\[patchstack\] probe self-test: [^\n]*/.exec(out)?.[0] ?? out;
  }

  it('is partial for a minified bundle with no probes, the guard inside it', async () => {
    const line = selfTest(await bundle('plain-min', { minify: true }));
    expect(line).toMatch(/^\[patchstack\] probe self-test: partial \(the start entry .*plain-min\.mjs bundles dependency code with no probes/);
  }, 120_000);

  it('is partial for a bundle with no probes, the guard outside it, minified or not', async () => {
    expect(selfTest(await bundle('external-min', { minify: true, guardExternal: true }))).toMatch(/probe self-test: partial \(the start entry/);
    expect(selfTest(await bundle('external', { guardExternal: true }))).toMatch(/probe self-test: partial \(the start entry/);
  }, 120_000);

  it('is working for the same bundle the build plugin instrumented, minified included', async () => {
    expect(selfTest(await bundle('plugin-min', { minify: true, plugin: true }))).toMatch(/probe self-test: working/);
    expect(selfTest(await bundle('plugin', { plugin: true }))).toMatch(/probe self-test: working/);
  }, 120_000);

  it('is working for the server run unbundled from node_modules', () => {
    instrumentOnDisk(dir);
    expect(selfTest(join(dir, 'server.mjs'))).toMatch(/probe self-test: working/);
  }, 120_000);
});

describe('a start entry that loads its bundle from a chunk beside it', () => {
  const FLAG = 'if(typeof $psaaaaaaaaaa0=="function")$psaaaaaaaaaa0(void 0);';
  const start = (files: Record<string, string>, entry = 'server.js'): string | null => {
    const { dir, remove } = scratchDir('self-test-chunks');
    try {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(dir, name, '..'), { recursive: true });
        writeFileSync(join(dir, name), text);
      }
      vi.spyOn(process, 'argv', 'get').mockReturnValue([process.execPath, join(dir, entry)]);
      return uninstrumentedEntryBundle()?.file.replace(/\\/g, '/').split('/').pop() ?? null;
    } finally {
      vi.restoreAllMocks();
      remove();
    }
  };
  const big = `export const table = [\n${'  "a line of ordinary code",\n'.repeat(6000)}];\n`;

  it('is found through import, import() and require, and through another chunk', () => {
    const chunk = '// node_modules/qs/lib/parse.js\nexport const x = 1;\n';
    expect(start({ 'server.js': "const { app } = await import('./app-1.js');\n", 'app-1.js': chunk })).toBe('app-1.js');
    expect(start({ 'server.js': 'import{a as b}from"./c/one.js";\n', 'c/one.js': 'import "./two.js";\n', 'c/two.js': chunk })).toBe('two.js');
    expect(start({ 'server.js': "require('./app');\n", 'app.js': chunk })).toBe('app.js');
    expect(start({ 'server.js': "import './app.js';\n", 'app.js': big })).toBe('app.js');
  });

  it('is found in a small build whose files neither carry probes nor import a dependency', () => {
    const manifest = JSON.stringify({ dependencies: { hono: '5', '@patchstack/connect': '1' }, devDependencies: { rollup: '4' } });
    const dist = (app: string, pkg = manifest) => start({
      'package.json': pkg,
      'dist/server.js': "import{protectFetch}from'./patchstack/guard.js';const{start}=await import('./app-1.js');start(protectFetch);\n",
      'dist/patchstack/guard.js': "import { createProtection } from '@patchstack/connect/protect';\n",
      'dist/app-1.js': app,
    }, 'dist/server.js');
    expect(dist("import{createServer}from'node:http';export const start=()=>{};\n")).toBe('server.js');
    // An example in a comment the bundler kept is no import.
    expect(dist("/**\n * import { Hono } from 'hono'\n */\nexport const start = () => {};\n")).toBe('server.js');
    expect(dist(`/*! licence */import{Hono}from"hono";export const start=()=>{};\n`)).toBeNull();
    expect(dist("import { app } from '#app';\nexport const start = () => {};\n")).toBeNull();
    expect(dist(FLAG)).toBeNull();
    // Without a bundler that builds servers the files are the app's own: its dependencies are the browser's,
    // or load by a computed name, or in a worker.
    const own = (fields: object) => JSON.stringify({ dependencies: { hono: '5' }, ...fields });
    for (const app of ["import{createServer}from'node:http';export const start=()=>{};\n", 'export const start = (name) => import(`./${name}.js`);\n', "import { Worker } from 'node:worker_threads';\nexport const start = () => new Worker(new URL('./app.js', import.meta.url));\n"]) {
      expect(dist(app, own({ scripts: { build: 'tsc' }, devDependencies: { typescript: '5' } }))).toBeNull();
      expect(dist(app, own({ scripts: { build: 'vite build && tsc -p server' }, devDependencies: { vite: '7' } }))).toBeNull();
      expect(dist(app, own({ scripts: { build: 'vite build && vite build --outDir dist --ssr src/server.ts' } }))).toBe('server.js');
      expect(dist(app, own({ scripts: { build: 'node build.mjs' }, devDependencies: { tsup: '8' } }))).toBe('server.js');
    }
    // Nor is a server that imports nothing, where it is plainly the app's own source.
    expect(start({ 'package.json': manifest, 'server.js': "require('node:http').createServer().listen(0);\n" })).toBeNull();
    expect(start({ 'package.json': '{"dependencies":{"@patchstack/connect":"1"}}', 'dist/server.js': "import 'node:http';\n" }, 'dist/server.js')).toBeNull();
  });

  it('is a chunk whose notes place dependency code in it, whatever another carries', () => {
    const query = '// node_modules/qs/lib/parse.js\nvar require_parse = __commonJS({\n  "node_modules/qs/lib/parse.js"(exports2, module2) {\n    module2.exports = function(str) {\n      return decode(str);\n    };\n  }\n});\n';
    const two = (text: string, manifest = '{"dependencies":{"qs":"6"}}') => start({ 'package.json': manifest, 'server.js': "require('./app.js');\n", 'app.js': `// node_modules/hono/dist/hono.js\n${FLAG}\nrequire('./query.js');\n`, 'query.js': text });
    expect(two(query)).toBe('query.js');
    expect(two(query.replaceAll('node_modules/qs', '../../node_modules/.pnpm/qs@6.14.0/node_modules/qs'))).toBe('query.js');
    expect(two('// node_modules/kit/index.js\nvar Box = class {\n  open(text) {\n    return decode(text);\n  }\n};\n')).toBe('query.js');
    expect(two(query.replace('module2.exports =', `${FLAG} module2.exports =`))).toBeNull();
    // Code no probe goes in: data, small getters, a framework's internals, the app's own after it, Connect.
    expect(two("// node_modules/codes/index.js\nvar codes = { ok: 200 };\nvar id = (x) => x.id;\nfunction same(x) {\n  return x;\n}\n\n// src/own.js\nfunction own(x) {\n  return codes[lookup(x)];\n}\n")).toBeNull();
    for (const name of ['react', '@patchstack/connect']) expect(two(query.replaceAll('node_modules/qs', `node_modules/${name}`))).toBeNull();
    // Nuxt's own code, which a build with Nuxt's cache in place notes: not a dependency beside it, nor the
    // packages Nuxt builds in where Nuxt is not.
    const nuxt = query.replaceAll('node_modules/qs/lib/parse.js', 'node_modules/nuxt/dist/app/components/nuxt-link.js');
    const head = query.replaceAll('node_modules/qs/lib/parse.js', 'node_modules/@unhead/vue/dist/shared/vue.mjs');
    expect(two(nuxt)).toBeNull();
    expect(two(head + nuxt)).toBeNull();
    for (const text of [head, nuxt + query, query + nuxt]) expect(two(text)).toBe('query.js');
    // webpack names modules another chunk holds where it loads them.
    const webpack = (body: string) => `/***/ "./node_modules/qs/lib/parse.js":\n/*!***!*\\\n  !*** ./node_modules/qs/lib/parse.js ***!\n  \\***/\n/***/ ((module, __unused_webpack_exports, __webpack_require__) => {\n\n${body}\n\n/***/ })\n`;
    expect(two('/***/ "./own.js":\n/***/ ((module, exports, __webpack_require__) => {\nconst qs = __webpack_require__(/*! qs */ "./node_modules/qs/lib/index.js"); exports.f = function (s) { return qs.parse(s); };\n/***/ })\n')).toBeNull();
    expect(two(webpack('module.exports = { a: 1 };'))).toBeNull();
    expect(two(webpack('module.exports = function (str) { return decode(str); };'))).toBe('query.js');
    // Newer webpack writes a method, with no colon after the module's id.
    const method = (body: string) => webpack(body).replace('parse.js":', 'parse.js"').replace('/***/ ((module, __unused_webpack_exports, __webpack_require__) => {', '(module, __unused_webpack_exports, __webpack_require__) {');
    expect(two(method('module.exports = { a: 1 };'))).toBeNull();
    expect(two(method('module.exports = function (str) { return decode(str); };'))).toBe('query.js');
    // The build plugin's options may leave packages without probes on purpose: the probe map beside
    // the build, or above its chunks, says so.
    for (const [text, expected] of [['{"version":2,"narrowed":true,"modules":{}}', null], ['{"version":2,"modules":{}}', 'query.js'], ['{', 'query.js']] as const) {
      expect(start({
        'package.json': '{"dependencies":{"qs":"6"}}', 'dist/server.js': `${FLAG}\nrequire('./chunks/query.js');\n`, 'dist/chunks/query.js': query, 'dist/patchstack-probes.json': text,
      }, 'dist/server.js')).toBe(expected);
    }
    // So may a step that names some packages.
    expect(two(query, '{"dependencies":{},"scripts":{"build":"patchstack-connect probes instrument --include \\"hono\\""}}')).toBeNull();
    expect(two(query, '{"dependencies":{},"scripts":{"build":"patchstack-connect probes instrument --include \\"*,profile:hono\\" --best-effort"}}')).toBe('query.js');
  });

  it('is not a large entry of the app\'s own that imports dependencies whose probes are live', () => {
    const live = (text: string, name = 'server.js') => {
      const registry = { v: REGISTRY_VERSION, m: [['k', 1, 'qs@6.14.0:lib/parse.js:']] };
      vi.stubGlobal('__patchstack_probes', registry);
      try {
        return start({ 'package.json': '{"dependencies":{"qs":"6"}}', [name]: text }, name);
      } finally {
        vi.unstubAllGlobals();
      }
    };
    const own = `import qs from 'qs';\n${big}`;
    expect(live(own)).toBeNull();
    // Without live probes, a dependency it imports, or a source file's shape, size still tells.
    expect(start({ 'package.json': '{"dependencies":{"qs":"6"}}', 'server.js': own })).toBe('server.js');
    expect(live(big)).toBe('server.js');
    expect(live(own, 'dist/server.js')).toBe('server.js');
    expect(live(`${own}function getDefaultExportFromCjs(x) { return x; }\n`)).toBe('server.js');
    expect(live(`${own}${'var a=1;'.repeat(400)}\n`)).toBe('server.js');
    expect(live(`${own}// node_modules/qs/lib/parse.js\n`)).toBe('server.js');
  });

  it('is none in a file only another NODE_ENV loads, and still one behind any other condition', () => {
    const preview = '// node_modules/qs/lib/parse.js\nmodule.exports = function (s) { return decode(s); };\n';
    const server = (line: string, env?: string) => {
      vi.stubEnv('NODE_ENV', env);
      try {
        return start({ 'server.js': `require('express');\n${line}\n`, 'preview.cjs': preview });
      } finally {
        vi.unstubAllEnvs();
      }
    };
    const dev = "if (process.env.NODE_ENV === 'development')";
    for (const line of [`${dev} require('./preview.cjs')`, `${dev}\n  require('./preview.cjs');`, `${dev} {\n  const p = require('./preview.cjs');\n  p('x');\n}`]) {
      expect(server(line, 'production')).toBeNull();
      expect(server(line)).toBeNull();
      expect(server(line, 'development')).toBe('preview.cjs');
    }
    expect(server('if (process.env.NODE_ENV !== "production") await import("./preview.cjs");', 'production')).toBeNull();
    expect(server('if (process.env.NODE_ENV !== "production") await import("./preview.cjs");')).toBe('preview.cjs');
    for (const line of [
      "if (process.env.PREVIEW) require('./preview.cjs');",
      "if (process.env.NODE_ENV === 'development' || process.env.PREVIEW) require('./preview.cjs');",
      "app.get('/', () => require('./preview.cjs'));",
      "if (process.env.NODE_ENV === 'production') require('./preview.cjs');",
      `${dev} start();\nrequire('./preview.cjs');`,
      `${dev} start()\nrequire('./preview.cjs');`,
      `${dev} { start(); } else { require('./preview.cjs'); }`,
      `// ${dev}\nrequire('./preview.cjs');`,
      `/*\n${dev}\n*/ require('./preview.cjs');`,
      `${dev} require('./preview.cjs');\nrequire('./preview.cjs');`,
    ]) expect(server(line, 'production'), line).toBe('preview.cjs');
  });

  it('is none where any of its files carries a probe, or it only loads its own code', () => {
    expect(start({ 'server.js': "import './a.js'; import './b.js';\n", 'a.js': big, 'b.js': FLAG })).toBeNull();
    expect(start({ 'server.js': "import './a.js'; import './missing.js'; import 'qs';\n", 'a.js': "import './server.js';\n" })).toBeNull();
    // A path it serves is no bundler's note.
    expect(start({ 'server.js': "import './a.js';\n", 'a.js': "app.use(express.static('./node_modules/bootstrap/dist/js/bootstrap.js'));\n" })).toBeNull();
  });
});

describe('the start entry taken for a bundle of dependency code', () => {
  const entry = (text: string): ReturnType<typeof uninstrumentedEntryBundle> => {
    const { dir, remove } = scratchDir('self-test-entry');
    try {
      const file = join(dir, 'server.js');
      writeFileSync(file, text);
      vi.spyOn(process, 'argv', 'get').mockReturnValue([process.execPath, file]);
      return uninstrumentedEntryBundle();
    } finally {
      vi.restoreAllMocks();
      remove();
    }
  };

  it('is not a small server that names a cache folder under node_modules, as Next.js standalone server.js does', () => {
    const next = `const nextConfig = {"turbopack":{"resolveAlias":{"@patchstack/connect/probes/turbopack-stub":"./node_modules/.cache/patchstack-probes/turbopack-stub-0123456789ab.mjs"}}};\nrequire('next');\n`;
    expect(entry(next)).toBeNull();
  });

  it('is a file with webpack module ids or esbuild notes on inlined dependency files', () => {
    expect(entry('var __webpack_modules__ = { "./node_modules/lodash/lodash.js": function () {} };\n')).not.toBeNull();
    expect(entry('// node_modules/lodash/lodash.js\nvar x = 1;\n')).not.toBeNull();
  });
});

// The same with webpack, whose bundle of the guard finds the load-time hooks where it was built (it writes
// the build machine's path for `import.meta.url`), so the canary those load says `working` on its own.
describe.skipIf(!built)('the probe self-test where the server runs from a webpack bundle', () => {
  const scratch = scratchDir('self-test-webpack');
  const dir = scratch.dir;

  beforeAll(() => {
    const connect = join(dir, 'node_modules', '@patchstack', 'connect');
    mkdirSync(connect, { recursive: true });
    cpSync(join(repoRoot, 'package.json'), join(connect, 'package.json'));
    cpSync(join(repoRoot, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
    symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(dir, 'node_modules', 'typescript'));
    const dep = join(dir, 'node_modules', 'big-dep');
    mkdirSync(dep, { recursive: true });
    writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'big-dep', version: '1.0.0', main: 'index.js' }));
    writeFileSync(join(dep, 'index.js'), bigDep());
    // The step `protect` writes, so the guard installs the hooks where it did not run.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'app', private: true, type: 'module', dependencies: { '@patchstack/connect': '*', 'big-dep': '1.0.0' },
      scripts: { postinstall: 'patchstack-connect probes instrument --include "*"' },
    }));
    mkdirSync(join(dir, 'patchstack'), { recursive: true });
    writeFileSync(join(dir, 'patchstack', 'guard.mjs'), [
      "import { createProtection, startGuardProbeRules } from '@patchstack/connect/protect';",
      "import rules from './rules.json' with { type: 'json' };",
      "startGuardProbeRules({ rules, mode: 'block' });",
      "export const protection = await createProtection({ rules, mode: 'block' });",
    ].join('\n'));
    cpSync(join(repoRoot, 'src', 'protect', 'templates', 'rules.json'), join(dir, 'patchstack', 'rules.json'));
    writeFileSync(join(dir, 'server.mjs'), SERVER);
  });
  afterAll(() => scratch.remove());

  async function webpackBundle(name: string, options: { minify: boolean; esm: boolean }): Promise<string> {
    const webpack = (await import('webpack')).default;
    const filename = `${name}.${options.esm ? 'mjs' : 'cjs'}`;
    await new Promise<void>((resolve, reject) => {
      webpack({
        mode: options.minify ? 'production' : 'development', devtool: false, target: 'node22', context: dir, entry: './server.mjs',
        output: { path: join(dir, 'out'), filename, ...(options.esm ? { module: true, chunkFormat: 'module', library: { type: 'module' } } : {}) },
        experiments: { outputModule: options.esm }, externals: { typescript: 'commonjs typescript' }, infrastructureLogging: { level: 'none' },
      }, (error, stats) => (error || stats?.hasErrors() ? reject(error ?? new Error(stats!.toString('errors-only'))) : resolve()));
    });
    return join(dir, 'out', filename);
  }

  function selfTest(file: string): string {
    const run = spawnSync(process.execPath, [file], {
      cwd: dir, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PATCHSTACK_TELEMETRY: 'off', PATCHSTACK_ENDPOINT: 'http://127.0.0.1:1/monitor/pulse/manifest', NODE_OPTIONS: '' },
    });
    const out = `${run.stdout}${run.stderr}`;
    return /\[patchstack\] probe self-test: [^\n]*/.exec(out)?.[0] ?? out;
  }

  it('is partial for a bundle of dependencies with no probes, started where it was built', async () => {
    restoreOnDisk(dir);
    expect(selfTest(await webpackBundle('plain', { minify: false, esm: false }))).toMatch(/probe self-test: partial \(the start entry/);
    expect(selfTest(await webpackBundle('plain-min', { minify: true, esm: true }))).toMatch(/probe self-test: partial \(the start entry/);
  }, 180_000);

  it('is working for a minified ES module bundle of dependencies `probes instrument` gave probes', async () => {
    instrumentOnDisk(dir);
    try {
      expect(selfTest(await webpackBundle('probed-min', { minify: true, esm: true }))).toMatch(/probe self-test: working/);
    } finally {
      restoreOnDisk(dir);
    }
  }, 180_000);
});
