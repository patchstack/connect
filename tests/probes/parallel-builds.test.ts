import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { browserOriginal, instrumentOnDisk, restoreOnDisk, DISK_JOURNAL_DIR } from '../../src/probes/disk.js';
import { withPatchstackProbes } from '../../src/probes/webpack.js';
import patchstackProbesLoader from '../../src/probes/webpack-loader.js';
import { bundleForNode, repoRoot, scratchDir } from './helpers.js';
import { webpackLoader } from './webpack-loader-build.js';

// Builds that overlap in one workspace: one app's build instruments and restores the dependencies it
// shares with another while that one builds for the browser. The browser output never carries probes,
// whether the journal was there, absent, or being written when the build started.

const LIB = 'export function parse(s) { return String(s).split("&"); }\nexport { join } from "./join.js";\n';
const JOIN = 'export function join(parts, sep) { return parts.map((p) => String(p).trim()).join(sep); }\n';
const PLAIN = 'export const plain = "kept as it is";\n';

function write(files: Record<string, string>, dir: string): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** A workspace whose apps `web` and `api` share `lib` at the root; only `web` uses `plain`. */
function workspace(root: string): { web: string; api: string; lib: string; libJoin: string; plain: string } {
  write({
    'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }),
    'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
    'node_modules/lib/index.js': LIB,
    'node_modules/lib/join.js': JOIN,
    'node_modules/plain/package.json': JSON.stringify({ name: 'plain', version: '1.0.0', type: 'module', main: 'index.js' }),
    'node_modules/plain/index.js': PLAIN,
    'apps/web/package.json': JSON.stringify({ name: 'web', private: true, dependencies: { lib: '1.0.0', plain: '1.0.0' } }),
    'apps/web/entry.mjs': "import { parse, join } from 'lib';\nimport { plain } from 'plain';\ndocument.title = join(parse(location.search), ',') + plain;\n",
    'apps/api/package.json': JSON.stringify({ name: 'api', private: true, dependencies: { lib: '1.0.0' } }),
  }, root);
  return {
    web: join(root, 'apps', 'web'),
    api: join(root, 'apps', 'api'),
    lib: join(root, 'node_modules', 'lib', 'index.js'),
    libJoin: join(root, 'node_modules', 'lib', 'join.js'),
    plain: join(root, 'node_modules', 'plain', 'index.js'),
  };
}

const expectNoProbes = (bundle: string) => {
  expect(bundle).not.toContain('__patchstack_probes');
  expect(bundle).toContain('String(s).split("&")');
  expect(bundle).toContain('String(p).trim()');
  expect(bundle).toContain('kept as it is');
};

let count = 0;
async function webpackBuild(dir: string, extra: { plugins?: unknown[]; rules?: unknown[] }): Promise<string> {
  const { default: webpack } = await import('webpack');
  const out = join(dir, `dist-${++count}`);
  const compiler = webpack({
    mode: 'none', target: 'web', context: dir, entry: join(dir, 'entry.mjs'),
    output: { path: out, filename: 'main.js' },
    plugins: (extra.plugins ?? []) as never,
    module: { rules: (extra.rules ?? []) as never },
  });
  const stats = await new Promise<import('webpack').Stats>((resolve, reject) => compiler.run((error, result) => (error || !result ? reject(error) : resolve(result))));
  await new Promise((resolve) => compiler.close(resolve));
  expect(stats.hasErrors(), String(stats.toJson().errors?.map((e) => e.message))).toBe(false);
  return readFileSync(join(out, 'main.js'), 'utf8');
}

type Rule = { condition: unknown; loaders: Array<{ loader: string; options: unknown }> };

/** The client builds a Next.js production config gives: webpack through its hook, Turbopack through its browser rule. */
function clientBuilds(config: any, web: string): Array<() => Promise<string>> {
  const rule = (config.turbopack.rules['*.js'] as Rule[]).find((r) => JSON.stringify(r.condition) === JSON.stringify({ all: ['foreign', 'browser'] }));
  expect(rule, 'the browser rule').toBeDefined();
  return [
    () => webpackBuild(web, { plugins: config.webpack({ plugins: [] }, { isServer: false }).plugins }),
    // Turbopack runs the rule's loaders on each dependency file, with the webpack loader API.
    () => webpackBuild(web, { rules: [{ test: /\.(?:c|m)?js$/, include: /[\\/]node_modules[\\/]/, use: rule!.loaders.map((l) => ({ loader: l.loader, options: l.options })) }] }),
  ];
}

const saved = { cwd: process.cwd(), env: process.env.NODE_ENV };
afterEach(() => {
  process.chdir(saved.cwd);
  process.env.NODE_ENV = saved.env;
  delete process.env.PATCHSTACK_PROBES;
});

describe('production builds that overlap in a workspace', () => {
  for (const off of [false, true]) {
    it(`keep probes out of the browser while another app instruments and restores the shared dependencies${off ? ', probes off' : ''}`, async () => {
      const { dir: root, remove } = scratchDir('parallel');
      try {
        const { web, api, lib } = workspace(root);
        const loader = await webpackLoader();
        process.chdir(web);
        process.env.NODE_ENV = 'production';
        if (off) process.env.PATCHSTACK_PROBES = 'off';
        // The config loads on a clean tree: no journal anywhere.
        expect(existsSync(join(root, 'node_modules', DISK_JOURNAL_DIR))).toBe(false);
        const config = withPatchstackProbes(() => ({}), { turbopack: true, loader })('phase-production-build');
        const builds = clientBuilds(config, web);

        // The other app's build instruments and restores, over and over, in its own process.
        const disk = await bundleForNode(join(repoRoot, 'src', 'probes', 'disk.ts'), 'disk-for-parallel');
        const run = join(root, 'cycle.mjs');
        writeFileSync(run, [
          `const d = await import(${JSON.stringify(disk)});`,
          'const [root, app, cycles] = process.argv.slice(2);',
          'const wait = new Int32Array(new SharedArrayBuffer(4));',
          'for (let i = 0; i < Number(cycles); i++) {',
          '  if (d.instrumentOnDisk(root, { appDir: app }).instrumented !== 2) throw new Error("instrumented " + i);',
          '  Atomics.wait(wait, 0, 0, i % 3);',
          '  d.restoreOnDisk(root);',
          '}',
          'd.instrumentOnDisk(root, { appDir: app });',
        ].join('\n'));
        const cycling = spawn(process.execPath, [run, root, api, '60'], { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        cycling.stderr.on('data', (chunk) => (stderr += chunk));
        let done = false;
        const exited = new Promise<number | null>((resolve) => cycling.on('exit', (code) => { done = true; resolve(code); }));
        // Two builds of each kind at once, round after round, until the other app's build is done.
        let rounds = 0;
        while (!done || rounds < 3) {
          for (const bundle of await Promise.all([...builds, ...builds].map((build) => build()))) expectNoProbes(bundle);
          rounds++;
        }
        expect(await exited, stderr).toBe(0);
        // It ends instrumented: the builds still take the originals.
        expect(readFileSync(lib, 'utf8')).toContain('__patchstack_probes');
        for (const bundle of await Promise.all(builds.map((build) => build()))) expectNoProbes(bundle);
      } finally {
        remove();
      }
    }, 180_000);
  }
});

describe('the browser originals loader', () => {
  const run = (file: string, source: string, map?: unknown): { code?: string; map?: unknown } => {
    const out: { code?: string; map?: unknown } = {};
    const context = { resourcePath: file, getOptions: () => ({ target: 'browser', originals: true }), callback: (error: Error | null, code?: string, m?: unknown) => { if (error) throw error; out.code = code; out.map = m; } };
    patchstackProbesLoader.call(context as never, source, map);
    return out;
  };

  it('passes a file without probes through as it is, without looking at the disk', () => {
    const map = { version: 3, sources: [], mappings: '' };
    // The file is not even there: nothing is read for it.
    const out = run('/nowhere/node_modules/plain/index.js', PLAIN, map);
    expect(out.code).toBe(PLAIN);
    expect(out.map).toBe(map);
  });

  it('gives the file as it is now when another run restored it after the build read it, journal gone', () => {
    const { dir: root, remove } = scratchDir('restored-since');
    try {
      const { api, lib } = workspace(root);
      instrumentOnDisk(root, { appDir: api });
      const read = readFileSync(lib, 'utf8');
      expect(read).toContain('__patchstack_probes');
      expect(restoreOnDisk(root).restored).toBe(2);
      expect(existsSync(join(root, 'node_modules', DISK_JOURNAL_DIR))).toBe(false);
      expect(run(lib, read).code).toBe(LIB);
    } finally {
      remove();
    }
  });

  it('reads the journal again where another run appended to it within the same file time', () => {
    const { dir, remove } = scratchDir('journal-same-time');
    try {
      // By its real path: a path through a link would be looked up again under the real one.
      const root = realpathSync(dir);
      const { api, lib, libJoin } = workspace(root);
      instrumentOnDisk(root, { appDir: api });
      const journal = join(root, 'node_modules', DISK_JOURNAL_DIR, 'journal.ndjson');
      const full = readFileSync(journal, 'utf8');
      const lines = full.trim().split('\n');
      expect(lines).toHaveLength(2);
      const joinLine = lines.find((line) => line.includes('lib/join.js'))!;
      // A build reads the journal while it holds join.js's line only, at one file time...
      const time = statSync(journal).mtime;
      writeFileSync(journal, `${joinLine}\n`);
      utimesSync(journal, time, time);
      expect(browserOriginal(libJoin, readFileSync(libJoin, 'utf8'))).toBe(JOIN);
      // ...and the other line lands within that same time, as on a file system with coarse times.
      writeFileSync(journal, full);
      utimesSync(journal, time, time);
      expect(run(lib, readFileSync(lib, 'utf8')).code).toBe(LIB);
    } finally {
      remove();
    }
  });

  it('takes the originals past a line cut off at the end of the journal, as a run still writing leaves it', () => {
    const { dir: root, remove } = scratchDir('journal-mid-write');
    try {
      const { api, lib, libJoin } = workspace(root);
      instrumentOnDisk(root, { appDir: api });
      appendFileSync(join(root, 'node_modules', DISK_JOURNAL_DIR, 'journal.ndjson'), '{"file":"lib/oth');
      expect(run(lib, readFileSync(lib, 'utf8')).code).toBe(LIB);
      expect(run(libJoin, readFileSync(libJoin, 'utf8')).code).toBe(JOIN);
    } finally {
      remove();
    }
  });
});
