import { describe, it, expect } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { browserOriginal, instrumentOnDisk, DISK_JOURNAL_DIR, ProbeOriginalError } from '../../src/probes/disk.js';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { patchstackProbes } from '../../src/probes/vite.js';
import { PatchstackProbesWebpackPlugin } from '../../src/probes/webpack.js';
import { INSTRUMENTED_HEADER } from '../../src/probes/transform.js';
import { scratchDir } from './helpers.js';
import { webpackLoader } from './webpack-loader-build.js';
import patchstackProbesLoader from '../../src/probes/webpack-loader.js';

// A browser build that reads a dependency carrying the transform's header takes its original from the
// journal `probes instrument` keeps. Where that original is not at hand, the build fails and says to run
// `probes restore`: it never ships the probes, nor the original of another file.

const ORIGINAL = 'export function parse(s) { return String(s).split("&"); }\n';
const OTHER = 'export function other(a, b) { return [a, b].join("|"); }\n';

function write(files: Record<string, string>, dir: string): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** An app with two instrumented dependencies, `lib` and `other`. Returns the path of `lib`'s file. */
function project(dir: string): string {
  write({
    'package.json': JSON.stringify({ name: 'web', private: true, dependencies: { lib: '1.0.0', other: '1.0.0' } }),
    'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
    'node_modules/lib/index.js': ORIGINAL,
    'node_modules/other/package.json': JSON.stringify({ name: 'other', version: '1.0.0', type: 'module', main: 'index.js' }),
    'node_modules/other/index.js': OTHER,
    'entry.mjs': "import { parse } from 'lib';\nimport { other } from 'other';\ndocument.title = other(parse(location.search).join(','), 1);\n",
  }, dir);
  expect(instrumentOnDisk(dir).instrumented).toBe(2);
  const file = join(dir, 'node_modules', 'lib', 'index.js');
  const text = readFileSync(file, 'utf8');
  expect(text.split(INSTRUMENTED_HEADER)).toHaveLength(2);
  return file;
}

const journal = (dir: string) => join(dir, 'node_modules', DISK_JOURNAL_DIR);

async function webpackBrowserErrors(dir: string): Promise<string[]> {
  const loader = await webpackLoader();
  const { default: webpack } = await import('webpack');
  const compiler = webpack({
    mode: 'none', target: 'web', context: dir, entry: join(dir, 'entry.mjs'),
    output: { path: join(dir, 'dist-webpack'), filename: 'main.js' },
    plugins: [new PatchstackProbesWebpackPlugin({ loader }) as never],
  });
  const stats = await new Promise<import('webpack').Stats>((resolve, reject) => compiler.run((error, result) => (error || !result ? reject(error) : resolve(result))));
  await new Promise((resolve) => compiler.close(resolve));
  return (stats.toJson().errors ?? []).map((e) => e.message);
}

async function esbuildBrowserBuild(dir: string): Promise<string> {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({ entryPoints: [join(dir, 'entry.mjs')], bundle: true, platform: 'browser', write: false, absWorkingDir: dir, logLevel: 'silent', plugins: [patchstackProbesEsbuild() as never] });
  return result.outputFiles[0]!.text;
}

async function viteClientBuild(dir: string): Promise<unknown> {
  const { build } = await import('vite');
  return build({
    root: dir, configFile: false, logLevel: 'silent', plugins: [patchstackProbes() as never],
    build: { write: false, minify: false, rollupOptions: { input: join(dir, 'entry.mjs') } },
  });
}

/** The webpack loader in its `originals` mode (the Next.js and Turbopack browser rule), called as webpack calls it. */
function loaderOriginals(file: string, source: string): { error: Error | null; content?: string } {
  let answer: { error: Error | null; content?: string } | null = null;
  patchstackProbesLoader.call(
    { resourcePath: file, getOptions: () => ({ originals: true }), callback: (error: Error | null, content?: string) => (answer = { error, content }) } as never,
    source,
  );
  return answer!;
}

describe('a browser build of an instrumented file whose original is not at hand', () => {
  it('fails through every plugin, telling the user to run `probes restore`', async () => {
    const { dir, remove } = scratchDir('original-missing');
    try {
      const file = project(dir);
      rmSync(journal(dir), { recursive: true, force: true });
      const instrumented = readFileSync(file, 'utf8');
      expect(() => browserOriginal(file, instrumented)).toThrow(ProbeOriginalError);
      expect(() => browserOriginal(file, instrumented)).toThrow(/npx @patchstack\/connect probes restore/);
      expect(loaderOriginals(file, instrumented).error).toBeInstanceOf(ProbeOriginalError);
      await expect(esbuildBrowserBuild(dir)).rejects.toThrow(/probes restore/);
      await expect(viteClientBuild(dir)).rejects.toThrow(/probes restore/);
      expect((await webpackBrowserErrors(dir)).join('\n')).toMatch(/probes restore/);
    } finally {
      remove();
    }
  }, 120_000);

  it('fails where the journal has no line for the file', () => {
    const { dir, remove } = scratchDir('original-no-line');
    try {
      const file = project(dir);
      const path = join(journal(dir), 'journal.ndjson');
      writeFileSync(path, readFileSync(path, 'utf8').split('\n').filter((line) => !line.includes('lib/index.js')).join('\n'));
      expect(() => browserOriginal(file, readFileSync(file, 'utf8'))).toThrow(/probes restore/);
    } finally {
      remove();
    }
  }, 60_000);

  it('never gives the original of what is on disk for other content the build has', () => {
    const { dir, remove } = scratchDir('original-other-content');
    try {
      const file = project(dir);
      // The journal has the original of what is on disk; the build has another instrumented file's text.
      const supplied = readFileSync(join(dir, 'node_modules', 'other', 'index.js'), 'utf8');
      expect(() => browserOriginal(file, supplied)).toThrow(ProbeOriginalError);
      expect(loaderOriginals(file, supplied).error).toBeInstanceOf(ProbeOriginalError);
      // Instrumented content for a file no longer on disk fails the same way.
      const instrumented = readFileSync(file, 'utf8');
      rmSync(file);
      expect(() => browserOriginal(file, instrumented)).toThrow(ProbeOriginalError);
    } finally {
      remove();
    }
  }, 60_000);

  it('gives back the original where the file on disk is the content the build has', () => {
    const { dir, remove } = scratchDir('original-at-hand');
    try {
      const file = project(dir);
      expect(browserOriginal(file, readFileSync(file, 'utf8'))).toBe(ORIGINAL);
      expect(loaderOriginals(file, readFileSync(file, 'utf8'))).toEqual({ error: null, content: ORIGINAL });
    } finally {
      remove();
    }
  }, 60_000);

  it('takes content without the header as it is, even where it names the registry', () => {
    const { dir, remove } = scratchDir('original-no-header');
    try {
      const file = project(dir);
      rmSync(journal(dir), { recursive: true, force: true });
      const clean = 'export const key = "__patchstack_probes"; export const n = 1;\n';
      expect(browserOriginal(file, clean)).toBeNull();
      expect(loaderOriginals(file, clean)).toEqual({ error: null, content: clean });
    } finally {
      remove();
    }
  }, 60_000);
});
