// Runs one fixture app through each way dormant probes reach dependency code, and returns what the app
// printed. A fixture is a directory with a `node_modules` tree and an ES module entry that imports the
// probe runtime from `./runtime.mjs` (written here) and prints one line of JSON.
//
//   node-cjs   instrumented files on disk, loaded by Node's CommonJS loader (entry converted to CommonJS)
//   node-esm   instrumented files on disk, loaded by Node's ES module loader
//   node-hook  untouched files, instrumented as Node loads them (module.registerHooks; Node 24 and later)
//   esbuild    one bundle built with the esbuild plugin
//   vite       a Vite SSR build with every dependency bundled (Rollup plugin API)
//   webpack    a webpack production build with the webpack plugin and loader
//   edge       an esbuild bundle for the browser platform, run in a fresh realm with no Node globals and
//              with code generation from strings disallowed, as on Workers and other edge runtimes
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { instrumentTree, bundleForNode, repoRoot, runNode, scratchDir } from './helpers.js';
import { webpackLoader } from './webpack-loader-build.js';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { patchstackProbes } from '../../src/probes/vite.js';
import { PatchstackProbesWebpackPlugin } from '../../src/probes/webpack.js';

export const ENVIRONMENTS = ['node-cjs', 'node-esm', 'node-hook', 'esbuild', 'vite', 'webpack', 'edge'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export interface RunOptions {
  /** Directory holding `node_modules` and the entry. */
  fixture: string;
  /** Entry file name inside the fixture, an ES module. */
  entry: string;
  /** Compile return-value probes in. */
  returnProbes?: boolean;
  /** Build and run the app the same way, without instrumenting anything: what probes must not change. */
  baseline?: boolean;
  /** Files to write into the app before it is built, by path relative to the fixture. */
  files?: Record<string, string>;
  /** What to instrument (see src/probes/include.ts), in every environment. Default: each path's default. */
  include?: string[] | '*';
  /** Which instrumented files get patch sites. Default: every one (the test packages are in no profile). */
  patchSites?: boolean;
}

const RUNTIME = join(repoRoot, 'src', 'protect', 'probes', 'runtime.js');
const nodeMajor = Number(process.versions.node.split('.')[0]);
const nodeMinor = Number(process.versions.node.split('.')[1]);
const detectsModuleSyntax = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 7) || (nodeMajor === 20 && nodeMinor >= 19);

/** Why an environment cannot run on this Node, or null. */
export function unavailable(env: Environment): string | null {
  if (env === 'node-hook' && nodeMajor < 24) return 'load-time probes need Node 24';
  // Some fixtures import packages whose ES module build is a `.js` file in a package without
  // `"type": "module"` (marked 4): Node loads those only where it detects module syntax, from 20.19 and 22.7.
  if (env === 'node-esm' && !detectsModuleSyntax) return 'importing these fixtures needs module syntax detection (Node 20.19 or 22.7 and later)';
  return null;
}

export async function runIn(env: Environment, options: RunOptions): Promise<string> {
  const { dir, remove } = scratchDir(env);
  try {
    const app = join(dir, 'app');
    const instrumentOnDisk = !options.baseline && (env === 'node-cjs' || env === 'node-esm');
    if (instrumentOnDisk) instrumentTree(options.fixture, app, { returnProbes: options.returnProbes, include: options.include, patchSites: options.patchSites ?? true });
    else cpSync(options.fixture, app, { recursive: true });
    writeFileSync(join(app, 'runtime.mjs'), `export * from ${JSON.stringify(RUNTIME)};\n`);
    for (const [name, text] of Object.entries(options.files ?? {})) writeFileSync(join(app, name), text);
    const entry = join(app, options.entry);
    switch (env) {
      case 'node-esm':
        return runNode([entry], { cwd: app });
      case 'node-cjs':
        return await runCommonJs(app, entry);
      case 'node-hook':
        return options.baseline ? runNode([entry], { cwd: app }) : await runHook(app, entry, options);
      case 'esbuild':
        return await runEsbuild(app, entry, options, 'node');
      case 'edge':
        return await runEsbuild(app, entry, options, 'edge');
      case 'vite':
        return await runVite(app, entry, options);
      case 'webpack':
        return await runWebpack(app, entry, options);
    }
  } finally {
    remove();
  }
}

async function runCommonJs(app: string, entry: string): Promise<string> {
  const esbuild = await import('esbuild');
  await esbuild.build({ entryPoints: [RUNTIME], bundle: true, platform: 'node', format: 'cjs', outfile: join(app, 'runtime.cjs'), logLevel: 'silent' });
  const converted = esbuild.transformSync(readFileSync(entry, 'utf8'), { format: 'cjs', loader: 'js' }).code;
  const cjs = entry.replace(/\.mjs$/, '.cjs');
  writeFileSync(cjs, converted.replace(/["']\.\/runtime\.mjs["']/g, '"./runtime.cjs"'));
  return runNode([cjs], { cwd: app });
}

async function runHook(app: string, entry: string, options: RunOptions): Promise<string> {
  const preload = await bundleForNode(join(repoRoot, 'tests', 'probes', 'hook-preload.ts'), 'hook-preload');
  return runNode(['--import', preload, entry], {
    cwd: app,
    env: {
      PS_TEST_RETURN_PROBES: options.returnProbes ? '1' : '0',
      PS_TEST_PATCH_SITES: options.patchSites === false ? '0' : '1',
      PS_TEST_CACHE_DIR: join(app, '.probe-cache'),
      PS_TEST_INCLUDE: options.include === undefined ? undefined : JSON.stringify(options.include),
    },
  });
}

async function runEsbuild(app: string, entry: string, options: RunOptions, target: 'node' | 'edge'): Promise<string> {
  const esbuild = await import('esbuild');
  const out = join(app, 'dist');
  const edge = target === 'edge';
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    absWorkingDir: app,
    outdir: out,
    platform: edge ? 'browser' : 'node',
    // CommonJS for Node: esbuild refuses some sloppy-mode code in ESM output, with or without probes.
    format: edge ? 'iife' : 'cjs',
    conditions: edge ? ['workerd', 'worker'] : [],
    sourcemap: true,
    logLevel: 'silent',
    plugins: options.baseline ? [] : [patchstackProbesEsbuild({ returnProbes: options.returnProbes, include: options.include, patchSites: options.patchSites ?? true })],
  });
  const bundle = join(out, options.entry.replace(/\.mjs$/, '.js'));
  if (!edge) return runNode([bundle], { cwd: app });
  // A realm with the web globals Workers provide and nothing from Node: no process, require or Buffer, and
  // no eval or new Function.
  const runner = join(app, 'edge-runner.cjs');
  writeFileSync(
    runner,
    [
      "const vm = require('node:vm');",
      "const code = require('node:fs').readFileSync(process.argv[2], 'utf8');",
      // Workers with Node compatibility and Next.js edge expose AsyncLocalStorage as a global.
      "const { AsyncLocalStorage } = require('node:async_hooks');",
      'const web = { console, TextEncoder, TextDecoder, URL, URLSearchParams, atob, btoa, structuredClone, queueMicrotask, setTimeout, clearTimeout, crypto, AsyncLocalStorage };',
      'const context = vm.createContext(web, { codeGeneration: { strings: false, wasm: false } });',
      'vm.runInContext(code, context);',
    ].join('\n'),
  );
  return runNode(['--disallow-code-generation-from-strings', runner, bundle], { cwd: app });
}

async function runVite(app: string, entry: string, options: RunOptions): Promise<string> {
  const vite = await import('vite');
  const out = join(app, 'dist');
  await vite.build({
    configFile: false,
    root: app,
    logLevel: 'silent',
    plugins: options.baseline ? [] : [patchstackProbes({ returnProbes: options.returnProbes, include: options.include, patchSites: options.patchSites ?? true })],
    ssr: { noExternal: true, target: 'node' },
    build: { ssr: entry, outDir: out, emptyOutDir: true, sourcemap: true, minify: false },
  });
  const built = readdirSync(out).find((name) => /\.(m?js)$/.test(name) && name.startsWith(options.entry.replace(/\.mjs$/, '')));
  if (!built) throw new Error(`no Vite output for ${options.entry}: ${readdirSync(out).join(', ')}`);
  return runNode([join(out, built)], { cwd: app });
}

async function runWebpack(app: string, entry: string, options: RunOptions): Promise<string> {
  const loader = await webpackLoader();
  const { default: webpack } = await import('webpack');
  const out = join(app, 'dist');
  const compiler = webpack({
    mode: 'production',
    target: 'node',
    context: app,
    entry,
    output: { path: out, filename: 'main.cjs' },
    devtool: 'source-map',
    plugins: options.baseline ? [] : [new PatchstackProbesWebpackPlugin({ returnProbes: options.returnProbes, include: options.include, patchSites: options.patchSites ?? true, loader }) as never],
  });
  const stats = await new Promise<import('webpack').Stats>((resolve, reject) =>
    compiler.run((error, result) => (error || !result ? reject(error) : resolve(result))),
  );
  await new Promise((resolve) => compiler.close(resolve));
  if (stats.hasErrors()) throw new Error(stats.toString({ all: false, errors: true }));
  return runNode([join(out, 'main.cjs')], { cwd: app });
}
