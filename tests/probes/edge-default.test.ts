import { describe, it, expect, afterEach, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProbeBuildSession, EDGE_ALL_DEPENDENCIES_ENV } from '../../src/probes/build.js';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { ADVISORY_PACKAGES, RETURN_PROBE_PACKAGES } from '../../src/probes/advisory-packages.js';
import { PatchstackProbesWebpackPlugin, withPatchstackProbes } from '../../src/probes/webpack.js';
import patchstackProbesLoader from '../../src/probes/webpack-loader.js';
import { patchstackProbes } from '../../src/probes/vite.js';
import { patchstackProbesNitro } from '../../src/probes/nitro.js';
import { scratchDir } from './helpers.js';
import { webpackLoader } from './webpack-loader-build.js';

// `plaindep` has no advisory and is in no profile; `qs` and `crypto-js` are on the advisory list, and
// `crypto-js` also gets return probes.
const PACKAGES: Record<string, string> = {
  plaindep: 'exports.shout = function shout(s) { return String(s).toUpperCase() + "!"; };\n',
  qs: 'exports.parse = function parse(s) { return Object.fromEntries(String(s).split("&").map((p) => p.split("="))); };\n',
  'crypto-js': 'exports.hash = function hash(s) { return String(s).length; };\n',
};

function app(label: string): { dir: string; remove: () => void } {
  const scratch = scratchDir(label);
  for (const [name, source] of Object.entries(PACKAGES)) {
    mkdirSync(join(scratch.dir, 'node_modules', name), { recursive: true });
    writeFileSync(join(scratch.dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
    writeFileSync(join(scratch.dir, 'node_modules', name, 'index.js'), source);
  }
  writeFileSync(join(scratch.dir, 'entry.js'), "const a = require('plaindep'); const b = require('qs'); const c = require('crypto-js'); module.exports = [a.shout('x'), b.parse('a=1'), c.hash('x')];\n");
  return scratch;
}

const file = (dir: string, name: string) => join(dir, 'node_modules', name, 'index.js');

let cleanup = () => {};
const env = process.env[EDGE_ALL_DEPENDENCIES_ENV];
afterEach(() => {
  cleanup();
  cleanup = () => {};
  if (env === undefined) delete process.env[EDGE_ALL_DEPENDENCIES_ENV];
  else process.env[EDGE_ALL_DEPENDENCIES_ENV] = env;
});

describe('the default tier on every target', () => {
  it('give a dependency with no advisory block-only probes on node and edge targets', () => {
    const { dir, remove } = app('tier-sessions');
    cleanup = remove;
    expect(ADVISORY_PACKAGES).not.toContain('plaindep');
    for (const target of ['node', 'edge'] as const) {
      const session = new ProbeBuildSession({ cacheDir: false }, target);
      const path = file(dir, 'plaindep');
      expect(session.wants(path), target).toBe(path);
      const plan = session.plan(readFileSync(path, 'utf8'), path)!;
      expect(plan.probes.length, target).toBeGreaterThan(0);
      expect(plan.patchSites, target).toBe(false);
      expect(plan.returnProbes, target).toBe(false);
      // Framework internals stay out.
      expect(session.wants('/app/node_modules/react/index.js'), target).toBeNull();
      expect(session.wants('/app/node_modules/next/dist/server/next-server.js'), target).toBeNull();
    }
  });

  it('give an advisory package the full tier on node and edge targets', () => {
    const { dir, remove } = app('tier-advisory');
    cleanup = remove;
    expect(RETURN_PROBE_PACKAGES).toContain('crypto-js');
    for (const target of ['node', 'edge'] as const) {
      const session = new ProbeBuildSession({ cacheDir: false }, target);
      const qs = session.plan(readFileSync(file(dir, 'qs'), 'utf8'), file(dir, 'qs'))!;
      expect(qs.patchSites, target).toBe(true);
      const crypto = session.plan(readFileSync(file(dir, 'crypto-js'), 'utf8'), file(dir, 'crypto-js'))!;
      expect([crypto.patchSites, crypto.returnProbes], target).toEqual([true, true]);
    }
  });

  it('instrument only advisory packages and edge framework profiles on edge with the opt-out, by option or environment', () => {
    const { dir, remove } = app('tier-opt-out');
    cleanup = remove;
    const plain = file(dir, 'plaindep');
    const qs = file(dir, 'qs');
    const off = new ProbeBuildSession({ edgeAllDependencies: false }, 'edge');
    expect(off.wants(plain)).toBeNull();
    expect(off.wants(qs)).toBe(qs);
    expect(off.wants('/app/node_modules/hono/dist/hono.js')).not.toBeNull();
    // A `*` entry stands for the narrow set too.
    expect(new ProbeBuildSession({ include: ['*'], edgeAllDependencies: false }, 'edge').wants(plain)).toBeNull();
    // Node targets keep every dependency.
    expect(new ProbeBuildSession({ edgeAllDependencies: false }, 'node').wants(plain)).toBe(plain);
    process.env[EDGE_ALL_DEPENDENCIES_ENV] = '0';
    expect(new ProbeBuildSession({}, 'edge').wants(plain)).toBeNull();
    expect(new ProbeBuildSession({}, 'edge').wants(qs)).toBe(qs);
    expect(new ProbeBuildSession({}, 'node').wants(plain)).toBe(plain);
    // The option wins over the environment.
    expect(new ProbeBuildSession({ edgeAllDependencies: true }, 'edge').wants(plain)).toBe(plain);
    process.env[EDGE_ALL_DEPENDENCIES_ENV] = 'on';
    expect(new ProbeBuildSession({}, 'edge').wants(plain)).toBe(plain);
  });

  it('put block-only probes for a dependency with no advisory into a Workers build, and leave them out with the opt-out', async () => {
    const { dir, remove } = app('tier-esbuild');
    cleanup = remove;
    const esbuild = await import('esbuild');
    const build = async (options: { edgeAllDependencies?: boolean }) => {
      const result = await esbuild.build({
        entryPoints: [join(dir, 'entry.js')], bundle: true, write: false, format: 'esm', platform: 'browser',
        conditions: ['workerd', 'worker', 'browser'], logLevel: 'silent', absWorkingDir: dir,
        plugins: [patchstackProbesEsbuild({ cacheDir: false, manifest: false, ...options })],
      });
      return result.outputFiles[0]!.text;
    };
    const on = await build({});
    expect(on).toContain('"plaindep@1.0.0:index.js:"');
    expect(on).toContain('"qs@1.0.0:index.js:"');
    const off = await build({ edgeAllDependencies: false });
    expect(off).not.toContain('plaindep@1.0.0');
    expect(off).toContain('"qs@1.0.0:index.js:"');
  });

  it('put block-only probes for a dependency with no advisory into Next.js server and edge builds, never the client build', async () => {
    const { dir, remove } = app('tier-next');
    cleanup = remove;
    const loader = await webpackLoader();
    const { default: webpack } = await import('webpack');
    const build = async (runtime: 'nodejs' | 'edge' | 'client', options: { edgeAllDependencies?: boolean } = {}) => {
      const wrapped = withPatchstackProbes({}, { loader, cacheDir: false, ...options, turbopack: false });
      const context = runtime === 'client' ? { isServer: false } : { isServer: true, nextRuntime: runtime };
      const config = wrapped.webpack!({ plugins: [] }, context) as { plugins: PatchstackProbesWebpackPlugin[] };
      const out = join(dir, `dist-${runtime}-${options.edgeAllDependencies ?? 'default'}`);
      const compiler = webpack({
        mode: 'none', target: runtime === 'nodejs' ? 'node' : runtime === 'edge' ? 'webworker' : 'web', context: dir, entry: join(dir, 'entry.js'),
        output: { path: out, filename: 'main.js' }, plugins: config.plugins as never,
      });
      const stats = await new Promise<import('webpack').Stats>((resolve, reject) => compiler.run((error, result) => (error || !result ? reject(error) : resolve(result))));
      await new Promise((resolve) => compiler.close(resolve));
      expect(stats.hasErrors()).toBe(false);
      return readFileSync(join(out, 'main.js'), 'utf8');
    };
    const edge = await build('edge');
    expect(edge).toContain('"plaindep@1.0.0:index.js:"');
    expect(edge).toContain('"qs@1.0.0:index.js:"');
    expect(await build('nodejs')).toMatch(/__patchstack_probes\.r\("_?[0-9a-z]{10}",\d+,"plaindep@1\.0\.0:index\.js:"/);
    const client = await build('client');
    expect(client).not.toContain('patchstack_probes');
    const off = await build('edge', { edgeAllDependencies: false });
    expect(off).not.toContain('plaindep@1.0.0');
    expect(off).toContain('"qs@1.0.0:index.js:"');
  }, 120_000);

  it("instrument a dependency with no advisory through Turbopack's edge loader rule", () => {
    const { dir, remove } = app('tier-turbopack');
    cleanup = remove;
    const wrapped = withPatchstackProbes({}, { turbopack: true, cacheDir: false }) as any;
    const edgeRule = wrapped.turbopack.rules['*.js'].find((rule: any) => rule.condition?.all?.includes('edge-light'));
    const run = (options: Record<string, unknown>) => {
      let out: string | undefined;
      const path = file(dir, 'plaindep');
      patchstackProbesLoader.call(
        { resourcePath: path, getOptions: () => options, callback: (error: Error | null, content?: string) => { if (error) throw error; out = content; } } as never,
        readFileSync(path, 'utf8'),
      );
      return out!;
    };
    expect(run(edgeRule.loaders[0].options)).toContain('"plaindep@1.0.0:index.js:"');
    const narrow = (withPatchstackProbes({}, { turbopack: true, cacheDir: false, edgeAllDependencies: false }) as any).turbopack.rules['*.js'].find((rule: any) => rule.condition?.all?.includes('edge-light'));
    expect(narrow.loaders[0].options.edgeAllDependencies).toBe(false);
    expect(run(narrow.loaders[0].options)).not.toContain('plaindep@1.0.0');
  });
});

describe('the default tier where edge is inferred from a signal browser workers share', () => {
  const webpackBuild = async (dir: string, label: string, resolve: Record<string, unknown>, options: Record<string, unknown> = {}) => {
    const loader = await webpackLoader();
    const { default: webpack } = await import('webpack');
    const out = join(dir, `dist-${label}`);
    const compiler = webpack({
      mode: 'none', target: 'webworker', context: dir, entry: join(dir, 'entry.js'), resolve,
      output: { path: out, filename: 'main.js' }, plugins: [new PatchstackProbesWebpackPlugin({ loader, cacheDir: false, ...options }) as never],
    });
    const stats = await new Promise<import('webpack').Stats>((resolve, reject) => compiler.run((error, result) => (error || !result ? reject(error) : resolve(result))));
    await new Promise((resolve) => compiler.close(resolve));
    expect(stats.hasErrors()).toBe(false);
    return readFileSync(join(out, 'main.js'), 'utf8');
  };

  it('give a webpack webworker build only the advisory packages, unless it resolves workerd or edge-light', async () => {
    const { dir, remove } = app('tier-webworker');
    cleanup = remove;
    const plain = await webpackBuild(dir, 'plain', {});
    expect(plain).not.toContain('plaindep@1.0.0');
    expect(plain).toContain('"qs@1.0.0:index.js:"');
    for (const condition of ['workerd', 'edge-light']) {
      const edge = await webpackBuild(dir, condition, { conditionNames: [condition, 'worker', 'browser', 'require', 'import'] });
      expect(edge, condition).toContain('"plaindep@1.0.0:index.js:"');
    }
    // An explicit target or option still wins.
    expect(await webpackBuild(dir, 'explicit-target', {}, { target: 'edge' })).toContain('"plaindep@1.0.0:index.js:"');
    expect(await webpackBuild(dir, 'explicit-option', {}, { edgeAllDependencies: true })).toContain('"plaindep@1.0.0:index.js:"');
  }, 120_000);

  it('give an esbuild neutral or bare worker build only the advisory packages, unless it resolves workerd or edge-light', async () => {
    const { dir, remove } = app('tier-neutral');
    cleanup = remove;
    const esbuild = await import('esbuild');
    const build = async (platform: 'neutral' | 'browser', conditions: string[], options: Record<string, unknown> = {}) => {
      const result = await esbuild.build({
        entryPoints: [join(dir, 'entry.js')], bundle: true, write: false, format: 'esm', platform, mainFields: ['main'],
        conditions, logLevel: 'silent', absWorkingDir: dir,
        plugins: [patchstackProbesEsbuild({ cacheDir: false, manifest: false, ...options })],
      });
      return result.outputFiles[0]!.text;
    };
    for (const [platform, conditions] of [['neutral', []], ['browser', ['worker', 'browser']]] as const) {
      const narrow = await build(platform, [...conditions]);
      expect(narrow, platform).not.toContain('plaindep@1.0.0');
      expect(narrow, platform).toContain('"qs@1.0.0:index.js:"');
      expect(await build(platform, [...conditions, 'workerd']), platform).toContain('"plaindep@1.0.0:index.js:"');
      expect(await build(platform, [...conditions], { target: 'edge' }), platform).toContain('"plaindep@1.0.0:index.js:"');
      expect(await build(platform, [...conditions], { edgeAllDependencies: true }), platform).toContain('"plaindep@1.0.0:index.js:"');
    }
  }, 120_000);
});

describe('the edge default in loader options', () => {
  const webpackOptions = (target: unknown, conditionNames?: string[]) => {
    const rules: { use: { options: Record<string, unknown> }[] }[] = [];
    new PatchstackProbesWebpackPlugin({ cacheDir: false }).apply({
      options: { module: { rules }, target, ...(conditionNames ? { resolve: { conditionNames } } : {}) },
      hooks: { thisCompilation: { tap() {} } },
    } as never);
    return rules[0]!.use[0]!.options;
  };
  const turbopackOptions = () => {
    const wrapped = withPatchstackProbes({}, { turbopack: true, cacheDir: false }) as any;
    return wrapped.turbopack.rules['*.js'].find((rule: any) => rule.condition?.all?.includes('edge-light')).loaders[0].options;
  };

  it('carry the environment variable, so a persistent cache keyed on them sees it change', () => {
    delete process.env[EDGE_ALL_DEPENDENCIES_ENV];
    expect(webpackOptions('webworker', ['workerd']).edgeAllDependencies).toBe(true);
    expect(webpackOptions('webworker').edgeAllDependencies).toBe(false);
    expect(turbopackOptions().edgeAllDependencies).toBe(true);
    process.env[EDGE_ALL_DEPENDENCIES_ENV] = '0';
    expect(webpackOptions('webworker', ['workerd']).edgeAllDependencies).toBe(false);
    expect(turbopackOptions().edgeAllDependencies).toBe(false);
    process.env[EDGE_ALL_DEPENDENCIES_ENV] = '1';
    expect(webpackOptions('webworker').edgeAllDependencies).toBe(true);
    // Node targets carry nothing: the setting does not apply to them.
    expect(webpackOptions('node')).not.toHaveProperty('edgeAllDependencies');
  });
});

describe('the default tier in Vite environments and Nitro edge presets', () => {
  const transformWith = (plugin: ReturnType<typeof patchstackProbes>, environment: Record<string, unknown> | undefined, path: string) => {
    const ctx = environment ? { environment } : {};
    plugin.configResolved({});
    plugin.buildStart.call(ctx);
    return plugin.transform.call(ctx, readFileSync(path, 'utf8'), path, environment ? undefined : {});
  };

  it('give a Vite environment that resolves workerd every dependency, and a client environment nothing', () => {
    const { dir, remove } = app('tier-vite');
    cleanup = remove;
    const plain = file(dir, 'plaindep');
    const worker = { name: 'worker', config: { consumer: 'server', resolve: { conditions: ['workerd', 'worker'] } } };
    expect(transformWith(patchstackProbes({ cacheDir: false }), worker, plain)?.code).toContain('"plaindep@1.0.0:index.js:"');
    expect(transformWith(patchstackProbes({ cacheDir: false, edgeAllDependencies: false }), worker, plain)?.code).toBeUndefined();
    const client = { name: 'client', config: { consumer: 'client', resolve: { conditions: ['browser'] } } };
    expect(transformWith(patchstackProbes({ cacheDir: false }), client, plain)?.code).toBeUndefined();
    expect(transformWith(patchstackProbes({ cacheDir: false }), client, file(dir, 'qs'))?.code).toBeUndefined();
  });

  it('give a Nitro edge preset every dependency', () => {
    const { dir, remove } = app('tier-nitro');
    cleanup = remove;
    const plain = file(dir, 'plaindep');
    const pluginFor = (options: Record<string, unknown>) => {
      const hooks = new Map<string, (...args: any[]) => unknown>();
      patchstackProbesNitro({ cacheDir: false, requestSeam: false, ...options }).setup({
        options: { node: false, preset: 'cloudflare-module' },
        hooks: { hook: (name, fn) => hooks.set(name, fn) },
      });
      const config: { plugins?: unknown[] } = {};
      hooks.get('rollup:before')!({}, config);
      return config.plugins![0] as ReturnType<typeof patchstackProbes>;
    };
    expect(transformWith(pluginFor({}), undefined, plain)?.code).toContain('"plaindep@1.0.0:index.js:"');
    expect(transformWith(pluginFor({ edgeAllDependencies: false }), undefined, plain)?.code).toBeUndefined();
  });
});

describe('the edge default setting', () => {
  it('warn on an environment value it does not know, and keep every dependency', () => {
    const { dir, remove } = app('tier-invalid-env');
    cleanup = remove;
    const plain = file(dir, 'plaindep');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      process.env[EDGE_ALL_DEPENDENCIES_ENV] = 'maybe';
      expect(new ProbeBuildSession({}, 'edge').wants(plain)).toBe(plain);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${EDGE_ALL_DEPENDENCIES_ENV}="maybe"`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('taken as on'));
    } finally {
      warn.mockRestore();
    }
  });

  it('cost a block-only site in a minified edge bundle no more than 40 bytes gzip', async () => {
    const { dir, remove } = app('tier-site-bytes');
    cleanup = remove;
    // The plain dependency with many functions, so the per-module record is a small part of the cost.
    const count = 60;
    const source = Array.from({ length: count }, (_, i) => `exports.f${i} = function f${i}(a, b) { return String(a).slice(${i}) + b; };\n`).join('');
    writeFileSync(file(dir, 'plaindep'), source);
    writeFileSync(join(dir, 'entry.js'), "const a = require('plaindep'); const b = require('qs'); export default [a, b.parse('a=1')];\n");
    const esbuild = await import('esbuild');
    const build = async (edgeAllDependencies: boolean) => {
      const result = await esbuild.build({
        entryPoints: [join(dir, 'entry.js')], bundle: true, write: false, format: 'esm', platform: 'browser', minify: true,
        conditions: ['workerd', 'worker', 'browser'], logLevel: 'silent', absWorkingDir: dir,
        plugins: [patchstackProbesEsbuild({ cacheDir: false, manifest: false, edgeAllDependencies })],
      });
      return result.outputFiles[0]!.text;
    };
    const plan = new ProbeBuildSession({ cacheDir: false }, 'edge').plan(source, file(dir, 'plaindep'))!;
    expect(plan.probes.length).toBeGreaterThanOrEqual(count);
    const all = await build(true);
    expect(all).toContain('"plaindep@1.0.0:index.js:"');
    const grown = gzipSync(all, { level: 9 }).length - gzipSync(await build(false), { level: 9 }).length;
    // Measured at about 15 bytes; the docs give about 22 for real dependencies.
    expect(grown / plan.probes.length).toBeLessThanOrEqual(40);
  });
});
