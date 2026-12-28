import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { instrumentOnDisk, instrumentTargets, instrumentedOnDisk } from '../../src/probes/disk.js';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { patchstackProbes } from '../../src/probes/vite.js';
import { PatchstackProbesWebpackPlugin, withPatchstackProbes } from '../../src/probes/webpack.js';
import { scratchDir } from './helpers.js';
import { webpackLoader } from './webpack-loader-build.js';
import patchstackProbesLoader from '../../src/probes/webpack-loader.js';

// A browser build takes the originals of the dependencies `probes instrument` changed on disk: from an app
// whose dependencies are all hoisted to a workspace root, and with PATCHSTACK_PROBES off, where those files
// stay changed until `probes instrument` runs again.

const ORIGINAL = 'export function parse(s) { return String(s).split("&"); }\n';

function write(files: Record<string, string>, dir: string): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** `lib` in `<root>/node_modules`, instrumented there, and an app in `<root>/<app>` that imports it. */
function project(root: string, app: string, workspace: boolean): string {
  write({
    'package.json': JSON.stringify({ name: 'root', private: true, ...(workspace ? { workspaces: ['apps/*'] } : {}), dependencies: workspace ? {} : { lib: '1.0.0' } }),
    'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
    'node_modules/lib/index.js': ORIGINAL,
    [`${app}/package.json`]: JSON.stringify({ name: 'web', private: true, dependencies: { lib: '1.0.0' } }),
    [`${app}/entry.mjs`]: "import { parse } from 'lib';\ndocument.title = parse(location.search).join(',');\n",
  }, root);
  const dir = join(root, app);
  const result = instrumentOnDisk(root, workspace ? { appDir: dir } : {});
  expect(result.instrumented).toBe(1);
  expect(readFileSync(join(root, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
  return dir;
}

async function webpackBrowserBundle(dir: string, extra: { context?: string; symlinks?: boolean } = {}): Promise<string> {
  const loader = await webpackLoader();
  const { default: webpack } = await import('webpack');
  const compiler = webpack({
    mode: 'none', target: 'web', context: extra.context ?? dir, entry: join(dir, 'entry.mjs'),
    ...(extra.symlinks === false ? { resolve: { symlinks: false } } : {}),
    output: { path: join(dir, 'dist-webpack'), filename: 'main.js' },
    plugins: [new PatchstackProbesWebpackPlugin({ loader }) as never],
  });
  const stats = await new Promise<import('webpack').Stats>((resolve, reject) => compiler.run((error, result) => (error || !result ? reject(error) : resolve(result))));
  await new Promise((resolve) => compiler.close(resolve));
  expect(stats.hasErrors(), String(stats.toJson().errors?.map((e) => e.message))).toBe(false);
  return readFileSync(join(dir, 'dist-webpack', 'main.js'), 'utf8');
}

async function esbuildBrowserBundle(dir: string, preserveSymlinks = false): Promise<string> {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({ entryPoints: [join(dir, 'entry.mjs')], bundle: true, platform: 'browser', write: false, absWorkingDir: dir, preserveSymlinks, logLevel: 'silent', plugins: [patchstackProbesEsbuild() as never] });
  return result.outputFiles[0]!.text;
}

async function viteClientBundle(dir: string): Promise<string> {
  const { build } = await import('vite');
  const out = await build({
    root: dir, configFile: false, logLevel: 'silent', plugins: [patchstackProbes() as never],
    build: { write: false, minify: false, rollupOptions: { input: join(dir, 'entry.mjs') } },
  });
  const outputs = (Array.isArray(out) ? out : [out]) as Array<{ output: Array<{ type: string; code?: string }> }>;
  return outputs.flatMap((o) => o.output).filter((chunk) => chunk.type === 'chunk').map((chunk) => chunk.code).join('\n');
}

const expectOriginal = (bundle: string) => {
  expect(bundle).not.toContain('__patchstack_probes');
  expect(bundle).toContain('String(s).split("&")');
};

let restoreCwd = () => {};
afterEach(() => {
  restoreCwd();
  restoreCwd = () => {};
  delete process.env.PATCHSTACK_PROBES;
});

function inDir(dir: string): void {
  const previous = process.cwd();
  process.chdir(dir);
  restoreCwd = () => process.chdir(previous);
}

describe('an app whose dependencies are all hoisted to the workspace root', () => {
  it('is found instrumented through the root, and its browser builds take the originals', async () => {
    const { dir: root, remove } = scratchDir('hoisted');
    try {
      const app = project(root, 'apps/web', true);
      expect(instrumentTargets(app)).toEqual([root]);
      expect(instrumentedOnDisk(app)).toBe(true);
      expectOriginal(await webpackBrowserBundle(app));
      expectOriginal(await esbuildBrowserBundle(app));
      // Next.js from the app's folder: Turbopack gets the browser rule, beside the server ones.
      inDir(app);
      const rules = withPatchstackProbes(() => ({}), { turbopack: true })('phase-development-server').turbopack!.rules!['*.js'] as Array<{ condition: unknown; loaders: Array<{ options: unknown }> }>;
      expect(rules.map((rule) => rule.condition)).toEqual([{ all: ['foreign', 'node'] }, { all: ['foreign', 'edge-light'] }, { all: ['foreign', 'browser'] }]);
      expect(rules[2]!.loaders[0]!.options).toEqual({ target: 'browser', originals: true });
    } finally {
      remove();
    }
  }, 120_000);

  it('is not taken for instrumented through a folder above that declares no workspaces', () => {
    const { dir: root, remove } = scratchDir('not-workspace');
    try {
      const app = project(root, 'apps/web', false);
      expect(instrumentTargets(app)).toEqual([app]);
      expect(instrumentedOnDisk(app)).toBe(false);
    } finally {
      remove();
    }
  });
});

describe('next dev started before anything is instrumented', () => {
  const run = (loaderOptions: unknown, file: string): string => {
    let out: string | undefined;
    const context = { resourcePath: file, getOptions: () => loaderOptions, callback: (error: Error | null, code?: string) => { if (error) throw error; out = code; } };
    patchstackProbesLoader.call(context as never, readFileSync(file, 'utf8'));
    return out!;
  };

  for (const off of [false, true]) {
    it(`takes the originals once another app instruments the dependencies it shares${off ? ', with probes off' : ''}`, () => {
      const { dir: root, remove } = scratchDir('dev-later');
      const env = process.env.NODE_ENV;
      try {
        write({
          'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }),
          'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
          'node_modules/lib/index.js': ORIGINAL,
          'apps/web/package.json': JSON.stringify({ name: 'web', private: true, dependencies: { lib: '1.0.0' } }),
          'apps/api/package.json': JSON.stringify({ name: 'api', private: true, dependencies: { lib: '1.0.0' } }),
        }, root);
        const web = join(root, 'apps', 'web');
        inDir(web);
        if (off) process.env.PATCHSTACK_PROBES = 'off';
        expect(instrumentedOnDisk(web)).toBe(false);
        // A production build in a workspace adds the browser loader on a clean tree too: another app's
        // build may instrument the dependencies they share while it runs.
        process.env.NODE_ENV = 'production';
        const built = withPatchstackProbes(() => ({}), { turbopack: true })('phase-production-build') as any;
        expect(JSON.stringify(built.turbopack?.rules ?? {})).toContain('"originals":true');
        // The dev server, as an object config and as a function of the phase.
        process.env.NODE_ENV = 'development';
        const configs = [withPatchstackProbes({}, { turbopack: true }) as any, withPatchstackProbes(() => ({}), { turbopack: true })('phase-development-server') as any];
        const lib = join(root, 'node_modules', 'lib', 'index.js');
        for (const config of configs) {
          const rules = config.turbopack.rules['*.js'] as Array<{ condition: unknown; loaders: Array<{ options: unknown }> }>;
          const browser = rules.find((rule) => JSON.stringify(rule.condition) === JSON.stringify({ all: ['foreign', 'browser'] }))!;
          expect(browser.loaders[0]!.options).toEqual({ target: 'browser', originals: true });
          // Nothing instrumented yet: the loader passes the file through.
          expect(run(browser.loaders[0]!.options, lib)).toBe(ORIGINAL);
        }
        // The other app's build instruments the shared dependency while the dev server runs.
        expect(instrumentOnDisk(root, { appDir: join(root, 'apps', 'api') }).instrumented).toBe(1);
        expect(readFileSync(lib, 'utf8')).toContain('__patchstack_probes');
        for (const config of configs) {
          const rules = config.turbopack.rules['*.js'] as Array<{ condition: unknown; loaders: Array<{ options: unknown }> }>;
          const browser = rules.find((rule) => JSON.stringify(rule.condition) === JSON.stringify({ all: ['foreign', 'browser'] }))!;
          expect(run(browser.loaders[0]!.options, lib)).toBe(ORIGINAL);
          // webpack: the client build gets the originals rule too.
          const added: unknown[] = [];
          const out = config.webpack({ plugins: [] }, { isServer: false });
          for (const plugin of out.plugins) plugin.apply({ options: { module: { rules: added }, target: 'web', context: web }, webpack: {}, hooks: { thisCompilation: { tap() {} } } });
          expect(JSON.stringify(added)).toContain('"originals":true');
        }
      } finally {
        process.env.NODE_ENV = env;
        restoreCwd();
        restoreCwd = () => {};
        remove();
      }
    });
  }
});

describe('with PATCHSTACK_PROBES off after a build that instrumented node_modules', () => {
  it('browser builds take the originals through every plugin', async () => {
    const { dir: root, remove } = scratchDir('probes-off');
    try {
      const app = project(root, '.', false);
      process.env.PATCHSTACK_PROBES = 'off';
      expectOriginal(await webpackBrowserBundle(app));
      expectOriginal(await esbuildBrowserBundle(app));
      expectOriginal(await viteClientBundle(app));
      // The files stay as `probes instrument` left them, for it to put back or keep.
      expect(readFileSync(join(root, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
    } finally {
      remove();
    }
  }, 120_000);

  it('the Next.js wrapper adds the browser originals and nothing for the server', () => {
    const { dir: root, remove } = scratchDir('probes-off-next');
    try {
      inDir(root);
      process.env.PATCHSTACK_PROBES = 'off';
      // Loaded for anything but a build or a dev server: the config as it was.
      const config = { reactStrictMode: true };
      expect(withPatchstackProbes(config, { turbopack: true })).toBe(config);
      expect(withPatchstackProbes(() => config, { turbopack: true })('phase-production-server')).toBe(config);
      // `next dev` (and `next build`) gets the browser originals whether or not anything is instrumented yet.
      const clean = withPatchstackProbes(() => config, { turbopack: true })('phase-development-server') as any;
      expect(clean.turbopack.rules['*.js']).toEqual([{ condition: { all: ['foreign', 'browser'] }, loaders: [{ loader: expect.any(String), options: { target: 'browser', originals: true } }] }]);
      project(root, '.', false);
      const wrapped = withPatchstackProbes(() => config, { turbopack: true })('phase-development-server') as any;
      expect(wrapped.reactStrictMode).toBe(true);
      expect(wrapped).not.toHaveProperty('outputFileTracingIncludes');
      expect(wrapped).not.toHaveProperty('compiler');
      const rules = wrapped.turbopack.rules['*.js'];
      expect(rules).toEqual([{ condition: { all: ['foreign', 'browser'] }, loaders: [{ loader: expect.any(String), options: { target: 'browser', originals: true } }] }]);
      // webpack: the plugin adds the originals rule to the client build only.
      const build = (isServer: boolean) => {
        const rules: unknown[] = [];
        const out = wrapped.webpack({ plugins: [] }, { isServer });
        for (const plugin of out.plugins) plugin.apply({ options: { module: { rules }, target: isServer ? 'node' : 'web', context: root }, webpack: {}, hooks: { thisCompilation: { tap() {} } } });
        return rules;
      };
      expect(build(false)).toHaveLength(1);
      expect(build(true)).toEqual([]);
    } finally {
      restoreCwd();
      restoreCwd = () => {};
      remove();
    }
  });
});

describe('browser builds of an instrumented app, whatever the layout', () => {
  it('webpack with a context below the folder that holds node_modules takes the originals', async () => {
    const { dir: root, remove } = scratchDir('context-below');
    try {
      const app = project(root, '.', false);
      mkdirSync(join(app, 'src'), { recursive: true });
      expectOriginal(await webpackBrowserBundle(app, { context: join(app, 'src') }));
    } finally {
      remove();
    }
  }, 120_000);

  it('a build that keeps symlinks (a pnpm layout) takes the originals', async () => {
    const { dir: root, remove } = scratchDir('symlinked');
    try {
      const store = 'node_modules/.pnpm/lib@1.0.0/node_modules/lib';
      write({
        'package.json': JSON.stringify({ name: 'web', private: true, dependencies: { lib: '1.0.0' } }),
        [`${store}/package.json`]: JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
        [`${store}/index.js`]: ORIGINAL,
        'entry.mjs': "import { parse } from 'lib';\ndocument.title = parse(location.search).join(',');\n",
      }, root);
      symlinkSync(join(root, store), join(root, 'node_modules', 'lib'), 'dir');
      expect(instrumentOnDisk(root, {}).instrumented).toBe(1);
      expect(readFileSync(join(root, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
      expectOriginal(await esbuildBrowserBundle(root, true));
      expectOriginal(await webpackBrowserBundle(root, { symlinks: false }));
      expectOriginal(await esbuildBrowserBundle(root));
    } finally {
      remove();
    }
  }, 120_000);

  it('Bun.build with no target builds for the browser, as Bun does', () => {
    type Recorded = { filter: RegExp }[];
    const setup = (initialOptions: Record<string, unknown>): Recorded => {
      const loads: Recorded = [];
      const build = {
        initialOptions, config: initialOptions,
        onStart: () => {}, onEnd: () => {}, onResolve: () => {},
        onLoad: (options: { filter: RegExp }) => { loads.push(options); },
      };
      (patchstackProbesEsbuild() as unknown as { setup: (b: unknown) => void }).setup(build);
      return loads;
    };
    // A browser build only swaps in originals: one load hook, for JavaScript files alone.
    const browserOnly = (loads: Recorded) => loads.length === 1 && !loads[0]!.filter.test('/app/node_modules/lib/index.ts');
    expect(browserOnly(setup({ entrypoints: ['./entry.js'] }))).toBe(true);
    expect(browserOnly(setup({ entrypoints: ['./entry.js'], target: 'browser' }))).toBe(true);
    expect(browserOnly(setup({ entrypoints: ['./entry.js'], target: 'node' }))).toBe(false);
    expect(browserOnly(setup({ entrypoints: ['./entry.js'], target: 'bun' }))).toBe(false);
  });
});

describe('the Next.js build worker', () => {
  it('gives the browser the originals in the config `next build` loads again in its build worker', () => {
    const saved = { env: process.env.NODE_ENV, worker: process.env.NEXT_PRIVATE_BUILD_WORKER, phase: process.env.NEXT_PHASE };
    try {
      // The worker loads the config with neither the phase nor `build` on its command line.
      delete process.env.NEXT_PHASE;
      process.env.NODE_ENV = 'production';
      process.env.NEXT_PRIVATE_BUILD_WORKER = '1';
      const config = withPatchstackProbes({}, { turbopack: true }) as any;
      const rules = config.turbopack.rules['*.js'] as Array<{ condition: unknown; loaders: Array<{ options: unknown }> }>;
      const browser = rules.find((rule) => JSON.stringify(rule.condition) === JSON.stringify({ all: ['foreign', 'browser'] }));
      expect(browser?.loaders[0]!.options).toEqual({ target: 'browser', originals: true });
    } finally {
      for (const [key, name] of [['env', 'NODE_ENV'], ['worker', 'NEXT_PRIVATE_BUILD_WORKER'], ['phase', 'NEXT_PHASE']] as const) {
        if (saved[key] === undefined) delete process.env[name];
        else process.env[name] = saved[key];
      }
    }
  });
});
