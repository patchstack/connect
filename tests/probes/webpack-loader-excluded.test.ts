import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scratchDir } from './helpers.js';

// Every file filter the loader builds, counted: each one builds matchers over the whole include list.
const filters = vi.hoisted(() => ({ built: 0 }));
vi.mock('../../src/probes/include.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/probes/include.js')>();
  return { ...actual, fileFilter: (...args: Parameters<typeof actual.fileFilter>) => (filters.built++, actual.fileFilter(...args)) };
});

const { default: loader } = await import('../../src/probes/webpack-loader.js');
const { DEFAULT_MANIFEST } = await import('../../src/probes/build.js');
const { REGISTRY, STUB_SOURCE } = await import('../../src/protect/probes/stub.js');

describe('the webpack loader on files its build does not instrument', () => {
  it('builds its file filter once per set of options, never per file, and still carries another build\'s probe map', () => {
    const { dir, remove } = scratchDir('loader-excluded');
    try {
      const pkg = join(dir, 'node_modules', 'other');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
      const include = Array.from({ length: 5000 }, (_, i) => `pkg-${i}`);
      const plain = 'export function f(a) { return a + 1; }\n';
      const run = (file: string, source: string) => {
        const buildInfo: Record<string, unknown> = {};
        let out: string | undefined;
        loader.call({ resourcePath: file, getOptions: () => ({ include, target: 'node' }), _module: { buildInfo }, callback: (error: Error | null, code?: string) => { if (error) throw error; out = code; } } as never, source);
        return { out, buildInfo };
      };
      const before = filters.built;
      for (let i = 0; i < 100; i++) expect(run(join(pkg, `m${i}.js`), plain).out).toBe(plain);
      // One session for these options; none for each file it leaves alone.
      expect(filters.built - before).toBe(1);

      // A file another build instrumented, with that build's probe map beside it: carried, still with no
      // filter built for it.
      // What another build's output looks like to this one: it names the probe registry.
      const source = `${REGISTRY}.x;\n${plain}`;
      const entry = { names: ['other@1.0.0/m.js:f'], fingerprints: 'x' };
      writeFileSync(join(pkg, DEFAULT_MANIFEST), JSON.stringify({ version: 2, modules: { abcdefghij: entry } }));
      const carried = run(join(pkg, 'carried.js'), source);
      expect(carried.out).toBe(source);
      expect(carried.buildInfo.patchstackProbesAdopted).toEqual({ abcdefghij: entry });
      expect(filters.built - before).toBe(1);

      // Such a file carries the registry stub too: the plugin's banner defines the registry for the chunk,
      // so that copy is left out. Without the banner (standalone), or with a map to follow, it stays.
      const withStub = `;${STUB_SOURCE};${REGISTRY}.x;\n${plain}`;
      const stripped = run(join(pkg, 'carried.js'), withStub);
      expect(stripped.out).toBe(`;${REGISTRY}.x;\n${plain}`);
      expect(stripped.buildInfo.patchstackProbesStub).toBe(true);
      // As does a file `probes instrument` changed on disk, which names its probes inline and has no map
      // beside it: the plugin is told to add the banner all the same.
      const elsewhere = join(dir, 'node_modules', 'ondisk');
      mkdirSync(elsewhere, { recursive: true });
      writeFileSync(join(elsewhere, 'package.json'), JSON.stringify({ name: 'ondisk', version: '1.0.0' }));
      const onDisk = run(join(elsewhere, 'index.js'), withStub);
      expect(onDisk.out).toBe(`;${REGISTRY}.x;\n${plain}`);
      expect(onDisk.buildInfo).toEqual({ patchstackProbesStub: true });
      let kept: string | undefined;
      loader.call({ resourcePath: join(pkg, 'carried.js'), getOptions: () => ({ include, target: 'node', standalone: true }), _module: { buildInfo: {} }, callback: (error: Error | null, code?: string) => { if (error) throw error; kept = code; } } as never, withStub);
      expect(kept).toBe(withStub);
      loader.call({ resourcePath: join(pkg, 'carried.js'), getOptions: () => ({ include, target: 'node' }), _module: { buildInfo: {} }, callback: (error: Error | null, code?: string) => { if (error) throw error; kept = code; } } as never, withStub, { version: 3 });
      expect(kept).toBe(withStub);
    } finally {
      remove();
    }
  });

  it('with an advisory list of thousands of packages, builds one filter for every file of a rule', () => {
    const { dir, remove } = scratchDir('loader-excluded-list');
    try {
      const pkg = join(dir, 'node_modules', 'other');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
      const packages = Array.from({ length: 5000 }, (_, i) => `pkg-${i}`);
      // As webpack gives it: one options object for every module of the rule.
      const options = { include: ['pkg-0'], target: 'node', advisoryList: { source: 'api', packages, returnProbes: packages.slice(0, 500) } };
      const plain = 'export function f(a) { return a + 1; }\n';
      const before = filters.built;
      for (let i = 0; i < 100; i++) {
        let out: string | undefined;
        loader.call({ resourcePath: join(pkg, `m${i}.js`), getOptions: () => options, _module: { buildInfo: {} }, callback: (error: Error | null, code?: string) => { if (error) throw error; out = code; } } as never, plain);
        expect(out).toBe(plain);
      }
      expect(filters.built - before).toBe(1);
    } finally {
      remove();
    }
  });
});
