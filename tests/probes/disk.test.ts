import { describe, it, expect } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { forgetProbeSettings, instrumentOnDisk, instrumentTargets, instrumentedOnDisk, onDiskOriginal, recordProbeSettings, recordedProbeSettings, restoreOnDisk, unionProbeSettings, DISK_JOURNAL_DIR } from '../../src/probes/disk.js';
import { DEFAULT_PATCH_SITES } from '../../src/probes/include.js';
import { bundleForNode, repoRoot, runNode, scratchDir } from './helpers.js';

// Probes written into node_modules on disk, for runtimes with neither a bundler nor load-time hooks.
const LIB = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
// The oldest Node the package supports, where it is installed: no `module.registerHooks` there.
const NODE_OLDEST = join(process.env.HOME ?? '', '.nvm', 'versions', 'node', 'v22.12.0', 'bin', 'node');

function app(dir: string): { file: string; store: string } {
  // A pnpm layout: the package lives under .pnpm, its file hard-linked from a store other projects share.
  const pkg = join(dir, 'node_modules', '.pnpm', 'lib@1.0.0', 'node_modules', 'lib');
  mkdirSync(pkg, { recursive: true });
  const storeDir = join(dir, 'store');
  mkdirSync(storeDir, { recursive: true });
  const store = join(storeDir, 'index.js');
  writeFileSync(store, LIB);
  linkSync(store, join(pkg, 'index.js'));
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
  const runtime = join(repoRoot, 'src', 'protect', 'probes', 'runtime.js');
  writeFileSync(
    join(dir, 'entry.mjs'),
    [
      `import { activateProbeRules, configureProbes, runInProbeRequest } from ${JSON.stringify(runtime)};`,
      "import { createRequire } from 'node:module';",
      "const lib = createRequire(import.meta.url)('./node_modules/.pnpm/lib@1.0.0/node_modules/lib/index.js');",
      'configureProbes({ report: () => {} });',
      "const r = activateProbeRules([{ id: 'r', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block' }]);",
      "let outcome = 'passed';",
      "try { runInProbeRequest({}, () => lib.parse('too long')); } catch (e) { outcome = e.code; }",
      'console.log(JSON.stringify({ active: r.active.length, ok: lib.parse("a&b"), outcome }));',
    ].join('\n'),
  );
  return { file: join(pkg, 'index.js'), store };
}

const blocked = { active: 1, ok: ['a', 'b'], outcome: 'PATCHSTACK_PROBE_BLOCKED' };

describe('on-disk probes', () => {
  it('instrument through a pnpm hard link without touching the shared store, idempotently, and restore byte for byte', () => {
    const { dir, remove } = scratchDir('disk');
    try {
      const { file, store } = app(dir);
      const before = statSync(store).ino;
      const first = instrumentOnDisk(dir);
      expect(first).toMatchObject({ instrumented: 1, probes: 1, already: 0, failed: [] });
      expect(readFileSync(file, 'utf8')).toContain('__patchstack_probes');
      expect(readFileSync(store, 'utf8')).toBe(LIB);
      expect(statSync(file).ino).not.toBe(before);
      expect(instrumentOnDisk(dir)).toMatchObject({ instrumented: 0, already: 1 });
      expect(JSON.parse(runNode([join(dir, 'entry.mjs')], { cwd: dir }).trim())).toEqual(blocked);

      expect(restoreOnDisk(dir)).toEqual({ restored: 1, failed: [] });
      expect(readFileSync(file, 'utf8')).toBe(LIB);
      expect(existsSync(join(dir, 'node_modules', DISK_JOURNAL_DIR))).toBe(false);
      expect(JSON.parse(runNode([join(dir, 'entry.mjs')], { cwd: dir }).trim())).toMatchObject({ active: 0, outcome: 'passed' });
    } finally {
      remove();
    }
  });

  it("instrument the package stores of Bun's isolated installs and Deno's node_modules folder", () => {
    for (const store of ['.bun', '.deno']) {
      const { dir, remove } = scratchDir('disk-store');
      try {
        const pkg = join(dir, 'node_modules', store, 'lib@1.0.0', 'node_modules', 'lib');
        mkdirSync(pkg, { recursive: true });
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
        writeFileSync(join(pkg, 'index.js'), LIB);
        mkdirSync(join(dir, 'node_modules', '.cache', 'tool'), { recursive: true });
        writeFileSync(join(dir, 'node_modules', '.cache', 'tool', 'index.js'), LIB);
        expect(instrumentOnDisk(dir)).toMatchObject({ instrumented: 1, failed: [] });
        expect(readFileSync(join(pkg, 'index.js'), 'utf8')).toContain('__patchstack_probes');
        expect(readFileSync(join(dir, 'node_modules', '.cache', 'tool', 'index.js'), 'utf8')).toBe(LIB);
        expect(restoreOnDisk(dir)).toEqual({ restored: 1, failed: [] });
        if (store === '.deno') {
          // A Deno project imports npm packages through its import map or `npm:` specifiers, which no
          // package.json lists: every package Deno put in node_modules is the app's.
          writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { '@patchstack/connect': '1' } }));
          expect(instrumentOnDisk(dir, { dryRun: true }).instrumented).toBe(0);
          writeFileSync(join(dir, 'deno.json'), JSON.stringify({ imports: { lib: 'npm:lib@1.0.0' } }));
          expect(instrumentOnDisk(dir, { dryRun: true }).instrumented).toBe(1);
        }
      } finally {
        remove();
      }
    }
  });

  it('keep the originals compressed, and still restore from one kept as is by an earlier version', () => {
    const { dir, remove } = scratchDir('disk-gz');
    try {
      const { file } = app(dir);
      instrumentOnDisk(dir);
      const originals = join(dir, 'node_modules', DISK_JOURNAL_DIR, 'originals');
      const kept = readdirSync(originals);
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.every((name) => name.endsWith('.gz'))).toBe(true);
      expect(onDiskOriginal(file)).toBe(LIB);
      // As an earlier version kept it: the original under its hash, uncompressed.
      for (const name of kept) {
        writeFileSync(join(originals, name.slice(0, -3)), gunzipSync(readFileSync(join(originals, name))));
        rmSync(join(originals, name));
      }
      expect(restoreOnDisk(dir)).toEqual({ restored: 1, failed: [] });
      expect(readFileSync(file, 'utf8')).toBe(LIB);
    } finally {
      remove();
    }
  });

  it('say where files were instrumented with other settings, and patch sites for packages not installed', () => {
    const { dir, remove } = scratchDir('disk-settings');
    try {
      app(dir);
      expect(instrumentOnDisk(dir, { include: ['lib'] })).toMatchObject({ instrumented: 1, settingsChanged: false, patchSitesMissing: [] });
      expect(instrumentOnDisk(dir, { include: ['lib'] })).toMatchObject({ already: 1, settingsChanged: false });
      expect(instrumentOnDisk(dir, { include: ['lib'], patchSites: ['lib', 'not-installed'] })).toMatchObject({ already: 1, settingsChanged: true, patchSitesMissing: ['not-installed'] });
      // Still said on the next run: the file keeps the probes it had.
      expect(instrumentOnDisk(dir, { include: ['lib'], patchSites: ['lib'] })).toMatchObject({ settingsChanged: true });
      restoreOnDisk(dir);
      expect(instrumentOnDisk(dir, { include: ['lib'], patchSites: ['lib'] })).toMatchObject({ instrumented: 1, settingsChanged: false });
    } finally {
      remove();
    }
  });

  it('leave a file a reinstall replaced alone on restore, and journal its new original', () => {
    const { dir, remove } = scratchDir('disk-reinstall');
    try {
      const { file } = app(dir);
      instrumentOnDisk(dir);
      const upgraded = LIB.replace('split', 'split /* 1.0.1 */');
      writeFileSync(file, upgraded);
      expect(restoreOnDisk(dir).restored).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(upgraded);
      instrumentOnDisk(dir);
      restoreOnDisk(dir);
      expect(readFileSync(file, 'utf8')).toBe(upgraded);
    } finally {
      remove();
    }
  });

  it("instrument the application's production dependencies only, by default", () => {
    const { dir, remove } = scratchDir('disk-prod');
    try {
      const pkg = (name: string, deps: Record<string, string> = {}) => {
        const at = join(dir, 'node_modules', name);
        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies: deps }));
        writeFileSync(join(at, 'index.js'), LIB);
        return join(at, 'index.js');
      };
      const runtime = pkg('runtime-lib', { 'nested-lib': '1' });
      const nested = pkg('nested-lib');
      const tool = pkg('build-tool', { 'tool-helper': '1' });
      const helper = pkg('tool-helper');
      const framework = pkg('react');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { 'runtime-lib': '1', react: '1' }, devDependencies: { 'build-tool': '1' } }));
      expect(instrumentOnDisk(dir)).toMatchObject({ instrumented: 2, failed: [] });
      for (const file of [runtime, nested]) expect(readFileSync(file, 'utf8')).toContain('__patchstack_probes');
      // Every dependency instrumented, for a Node server: patch sites in every package.
      for (const file of [runtime, nested]) expect(readFileSync(file, 'utf8')).toMatch(/__psf\.[pq]\(/);
      restoreOnDisk(dir);
      // A narrower set may be read by a bundler: packages outside the default patch set get block-only sites.
      instrumentOnDisk(dir, { include: ['runtime-lib', 'nested-lib'] });
      for (const file of [runtime, nested]) expect(readFileSync(file, 'utf8')).not.toMatch(/__psf\.[pq]\(/);
      restoreOnDisk(dir);
      // So does Next.js, whose middleware is bundled for the edge from these files, even with `*`.
      instrumentOnDisk(dir, { include: ['*', 'profile:nextjs'] });
      for (const file of [runtime, nested]) expect(readFileSync(file, 'utf8')).not.toMatch(/__psf\.[pq]\(/);
      restoreOnDisk(dir);
      instrumentOnDisk(dir, { patchSites: ['runtime-lib'] });
      expect(readFileSync(runtime, 'utf8')).toMatch(/__psf\.[pq]\(/);
      expect(readFileSync(nested, 'utf8')).not.toMatch(/__psf\.[pq]\(/);
      // Build tools, and framework internals unless named in `include`, are left as they are.
      for (const file of [tool, helper, framework]) expect(readFileSync(file, 'utf8')).toBe(LIB);
      expect(instrumentOnDisk(dir, { include: ['react'] }).instrumented).toBe(1);
      // `'*'`: every package, build tools and framework internals included.
      expect(instrumentOnDisk(dir, { include: '*' }).instrumented).toBe(2);
    } finally {
      remove();
    }
  });

  it("instrument a workspace root's node_modules for the workspace package's production dependencies", () => {
    const { dir, remove } = scratchDir('disk-workspace');
    try {
      const pkg = (name: string, deps: Record<string, string> = {}) => {
        const at = join(dir, 'node_modules', name);
        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies: deps }));
        writeFileSync(join(at, 'index.js'), LIB);
        return join(at, 'index.js');
      };
      const runtime = pkg('runtime-lib', { 'nested-lib': '1' });
      const nested = pkg('nested-lib');
      const tool = pkg('build-tool');
      // The root declares the workspaces and none of the app's dependencies, as most workspace roots do.
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, workspaces: ['apps/*'], devDependencies: { 'build-tool': '1' } }));
      const api = join(dir, 'apps', 'api');
      mkdirSync(api, { recursive: true });
      writeFileSync(join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { 'runtime-lib': '1' } }));
      expect(instrumentOnDisk(dir, { dryRun: true }).instrumented).toBe(0);
      expect(instrumentOnDisk(dir, { appDir: api })).toMatchObject({ instrumented: 2, failed: [] });
      for (const file of [runtime, nested]) expect(readFileSync(file, 'utf8')).toContain('__patchstack_probes');
      expect(readFileSync(tool, 'utf8')).toBe(LIB);
      // Two applications served by the root: the union of their production dependencies, and nothing else.
      const worker = join(dir, 'apps', 'worker');
      mkdirSync(worker, { recursive: true });
      writeFileSync(join(worker, 'package.json'), JSON.stringify({ name: 'worker', dependencies: { 'worker-lib': '1' } }));
      const workerLib = pkg('worker-lib');
      expect(restoreOnDisk(dir).restored).toBe(2);
      expect(instrumentOnDisk(dir, { appDir: [api, worker, api] })).toMatchObject({ instrumented: 3, failed: [] });
      for (const file of [runtime, nested, workerLib]) expect(readFileSync(file, 'utf8')).toContain('__patchstack_probes');
      expect(readFileSync(tool, 'utf8')).toBe(LIB);
    } finally {
      remove();
    }
  });

  it("work on the node_modules of a workspace library the app needs, where the library keeps its own copy", () => {
    const { dir, remove } = scratchDir('disk-linked-library');
    try {
      const pkg = (at: string, name: string, version: string, deps: Record<string, string> = {}) => {
        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version, dependencies: deps }));
        writeFileSync(join(at, 'index.js'), LIB);
        return join(at, 'index.js');
      };
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, workspaces: ['apps/*', 'packages/*'] }));
      // The root hoists version 2; the library needs version 1 and keeps it in its own node_modules.
      const hoisted = pkg(join(dir, 'node_modules', 'qs-like'), 'qs-like', '2.0.0');
      const library = join(dir, 'packages', 'lib');
      pkg(library, 'lib', '1.0.0', { 'qs-like': '1' });
      const kept = pkg(join(library, 'node_modules', 'qs-like'), 'qs-like', '1.0.0');
      const unused = join(dir, 'packages', 'unused');
      pkg(unused, 'unused', '1.0.0');
      pkg(join(unused, 'node_modules', 'other'), 'other', '1.0.0');
      symlinkSync(join('..', 'packages', 'lib'), join(dir, 'node_modules', 'lib'), 'dir');
      symlinkSync(join('..', 'packages', 'unused'), join(dir, 'node_modules', 'unused'), 'dir');
      const web = join(dir, 'apps', 'web');
      mkdirSync(web, { recursive: true });
      writeFileSync(join(web, 'package.json'), JSON.stringify({ name: 'web', dependencies: { lib: '1', 'qs-like': '2' } }));
      // The root, and the library the app needs, once each; not a library only linked, never needed.
      const targets = instrumentTargets(web);
      expect(targets.map((t) => realpathSync(t))).toEqual([realpathSync(dir), realpathSync(library)]);
      expect(instrumentTargets(web)).toEqual(targets);
      expect(instrumentedOnDisk(web)).toBe(false);
      for (const target of targets) expect(instrumentOnDisk(target, { appDir: web })).toMatchObject({ failed: [] });
      for (const file of [hoisted, kept]) expect(readFileSync(file, 'utf8')).toContain('__patchstack_probes');
      expect(readFileSync(join(library, 'index.js'), 'utf8')).toBe(LIB);
      expect(readFileSync(join(unused, 'node_modules', 'other', 'index.js'), 'utf8')).toBe(LIB);
      expect(onDiskOriginal(kept)).toBe(LIB);
      // Only the library's folder instrumented: the app still reads as instrumented.
      expect(restoreOnDisk(dir).restored).toBe(1);
      expect(instrumentedOnDisk(web)).toBe(true);
      expect(restoreOnDisk(library).restored).toBe(1);
      expect(readFileSync(kept, 'utf8')).toBe(LIB);
      expect(instrumentedOnDisk(web)).toBe(false);
    } finally {
      remove();
    }
  });

  it('never reaches a linked library outside the workspace, or a folder inside it that is no member', () => {
    const { dir: top, remove } = scratchDir('disk-linked-outside');
    try {
      const pkg = (at: string, name: string, deps: Record<string, string> = {}) => {
        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies: deps }));
        writeFileSync(join(at, 'index.js'), LIB);
        return join(at, 'index.js');
      };
      const dir = join(top, 'repo');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, workspaces: ['apps/*', 'packages/*'] }));
      mkdirSync(join(dir, 'node_modules'), { recursive: true });
      // A member library, a checkout elsewhere on the machine, and a folder inside the repo no pattern names.
      const member = join(dir, 'packages', 'lib');
      pkg(member, 'lib', { 'dep-a': '1' });
      const memberDep = pkg(join(member, 'node_modules', 'dep-a'), 'dep-a');
      const external = join(top, 'elsewhere', 'ext');
      pkg(external, 'ext', { 'dep-b': '1' });
      const externalDep = pkg(join(external, 'node_modules', 'dep-b'), 'dep-b');
      const stray = join(dir, 'tools', 'stray');
      pkg(stray, 'stray', { 'dep-c': '1' });
      const strayDep = pkg(join(stray, 'node_modules', 'dep-c'), 'dep-c');
      symlinkSync(join('..', 'packages', 'lib'), join(dir, 'node_modules', 'lib'), 'dir');
      symlinkSync(external, join(dir, 'node_modules', 'ext'), 'dir');
      symlinkSync(join('..', 'tools', 'stray'), join(dir, 'node_modules', 'stray'), 'dir');
      const web = join(dir, 'apps', 'web');
      mkdirSync(web, { recursive: true });
      writeFileSync(join(web, 'package.json'), JSON.stringify({ name: 'web', dependencies: { lib: '1', ext: '1', stray: '1' } }));

      const targets = instrumentTargets(web);
      expect(targets.map((t) => realpathSync(t))).toEqual([realpathSync(dir), realpathSync(member)]);
      for (const target of targets) expect(instrumentOnDisk(target, { appDir: web })).toMatchObject({ failed: [] });
      expect(readFileSync(memberDep, 'utf8')).toContain('__patchstack_probes');
      for (const file of [externalDep, strayDep]) expect(readFileSync(file, 'utf8')).toBe(LIB);
      expect(existsSync(join(external, 'node_modules', DISK_JOURNAL_DIR))).toBe(false);

      // Named explicitly, the checkout is instrumented, and restored, on its own; the app never reads it as its own.
      expect(instrumentOnDisk(external)).toMatchObject({ failed: [] });
      expect(readFileSync(externalDep, 'utf8')).toContain('__patchstack_probes');
      for (const target of targets) restoreOnDisk(target);
      expect(instrumentedOnDisk(web)).toBe(false);
      expect(readFileSync(externalDep, 'utf8')).toContain('__patchstack_probes');
      expect(restoreOnDisk(external).restored).toBe(1);
      expect(readFileSync(externalDep, 'utf8')).toBe(LIB);
    } finally {
      remove();
    }
  });

  it('instrument the packages Next.js loads from node_modules rather than bundling, and what they load', () => {
    const { dir, remove } = scratchDir('disk-next-externals');
    try {
      const pkg = (name: string, deps: Record<string, string> = {}) => {
        const at = join(dir, 'node_modules', name);
        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies: deps }));
        writeFileSync(join(at, 'index.js'), LIB);
        return join(at, 'index.js');
      };
      const next = pkg('next', { react: '1' });
      const react = pkg('react');
      mkdirSync(join(dir, 'node_modules', 'next', 'dist', 'lib'), { recursive: true });
      // The list as Next.js 16 ships it: JSON with line comments. `acme-orm` stands for a newer entry.
      writeFileSync(join(dir, 'node_modules', 'next', 'dist', 'lib', 'server-external-packages.jsonc'), '[\n  // a comment\n  "acme-orm",\n  "eslint",\n  "mongoose"\n]\n');
      const mongoose = pkg('mongoose', { mongodb: '1' });
      const mongodb = pkg('mongodb', { bson: '1' });
      const bson = pkg('bson');
      const orm = pkg('acme-orm');
      const lint = pkg('eslint');
      const bundled = pkg('bundled-lib');
      const unused = pkg('pg');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { next: '16', react: '19', mongoose: '8', 'acme-orm': '1', eslint: '9', 'bundled-lib': '1' } }));
      expect(instrumentOnDisk(dir, { include: ['profile:next-externals'] })).toMatchObject({ instrumented: 4, failed: [] });
      for (const file of [mongoose, mongodb, bson, orm]) expect(readFileSync(file, 'utf8')).toContain('__patchstack_probes');
      // Next.js and React, a lint tool on the list, a package the build bundles, and one the app does not use.
      for (const file of [next, react, lint, bundled, unused]) expect(readFileSync(file, 'utf8')).toBe(LIB);
      // An app without Next.js: nothing.
      const { dir: other, remove: removeOther } = scratchDir('disk-no-next');
      try {
        mkdirSync(join(other, 'node_modules', 'mongoose'), { recursive: true });
        writeFileSync(join(other, 'node_modules', 'mongoose', 'package.json'), JSON.stringify({ name: 'mongoose', version: '8.0.0' }));
        writeFileSync(join(other, 'node_modules', 'mongoose', 'index.js'), LIB);
        writeFileSync(join(other, 'package.json'), JSON.stringify({ dependencies: { mongoose: '8' } }));
        expect(instrumentOnDisk(other, { include: ['profile:next-externals'] }).instrumented).toBe(0);
      } finally {
        removeOther();
      }
    } finally {
      remove();
    }
  });

  it('restore byte for byte a file that is not UTF-8, keeping the original as bytes', () => {
    const { dir, remove } = scratchDir('disk-bytes');
    try {
      const { file } = app(dir);
      // Valid UTF-8 with a byte order mark, which a text round trip would drop.
      const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(LIB)]);
      writeFileSync(file, bom);
      expect(instrumentOnDisk(dir).instrumented).toBe(1);
      restoreOnDisk(dir);
      expect(readFileSync(file).equals(bom)).toBe(true);
      // Latin-1 bytes are not valid UTF-8: such a file is left as it is.
      const latin1 = Buffer.from(LIB.replace('split', 'split/*\xe9*/'), 'latin1');
      writeFileSync(file, latin1);
      expect(instrumentOnDisk(dir)).toMatchObject({ instrumented: 0, unchanged: 1 });
      expect(readFileSync(file).equals(latin1)).toBe(true);
    } finally {
      remove();
    }
  });

  it('journal each file before replacing it, so restore works after a run that died', async () => {
    const { dir, remove } = scratchDir('disk-crash');
    try {
      const { file } = app(dir);
      const second = join(dir, 'node_modules', 'other', 'index.js');
      mkdirSync(join(dir, 'node_modules', 'other'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', 'other', 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
      writeFileSync(second, LIB);
      const disk = await bundleForNode(join(repoRoot, 'src', 'probes', 'disk.ts'), 'disk-for-crash');
      // The run dies right after it replaced its first file.
      writeFileSync(
        join(dir, 'crash.mjs'),
        [
          "import fs from 'node:fs';",
          "import { syncBuiltinESMExports } from 'node:module';",
          'const rename = fs.renameSync;',
          'fs.renameSync = (from, to) => { rename(from, to); if (!to.endsWith(".json")) process.exit(3); };',
          'syncBuiltinESMExports();',
          `const { instrumentOnDisk } = await import(${JSON.stringify(disk)});`,
          'instrumentOnDisk(process.argv[2]);',
        ].join('\n'),
      );
      expect(() => runNode([join(dir, 'crash.mjs'), dir])).toThrow();
      const changed = [file, second].filter((f) => readFileSync(f, 'utf8').includes('__patchstack_probes'));
      expect(changed).toHaveLength(1);
      // The dead run's lock is taken over.
      expect(restoreOnDisk(dir)).toEqual({ restored: 1, failed: [] });
      for (const f of [file, second]) expect(readFileSync(f, 'utf8')).toBe(LIB);
    } finally {
      remove();
    }
  });

  it('refuse to run while another run holds the folder', () => {
    const { dir, remove } = scratchDir('disk-lock');
    try {
      const { file } = app(dir);
      writeFileSync(join(dir, 'node_modules', `${DISK_JOURNAL_DIR}.lock`), String(process.pid));
      expect(() => instrumentOnDisk(dir)).toThrow(/another `probes instrument`/);
      expect(readFileSync(file, 'utf8')).toBe(LIB);
    } finally {
      remove();
    }
  });

  it('hold the lock through a restore\'s cleanup, so a run started then cannot lose its journal', async () => {
    const { dir, remove } = scratchDir('disk-race');
    try {
      const { file } = app(dir);
      const disk = await bundleForNode(join(repoRoot, 'src', 'probes', 'disk.ts'), 'disk-for-race');
      const run = join(dir, 'run.mjs');
      writeFileSync(run, `const d = await import(${JSON.stringify(disk)}); console.log(JSON.stringify(process.argv[2] === 'restore' ? d.restoreOnDisk(process.argv[3]) : d.instrumentOnDisk(process.argv[3]).instrumented));`);
      instrumentOnDisk(dir);
      // A restore stops just before it removes the journal's folder, as a slow disk would leave it.
      const hold = join(dir, 'hold');
      mkdirSync(hold);
      const restoring = spawn(process.execPath, [run, 'restore', dir], { env: { ...process.env, PATCHSTACK_PROBES_TEST_HOLD_RESTORE: hold }, stdio: ['ignore', 'pipe', 'pipe'] });
      let restored = '';
      restoring.stdout.on('data', (chunk) => (restored += chunk));
      const exited = new Promise<number | null>((resolve) => restoring.on('exit', resolve));
      while (!existsSync(join(hold, 'ready'))) await new Promise((r) => setTimeout(r, 10));
      // A second process starting to instrument now is refused: the restore still holds the lock.
      expect(() => runNode([run, 'instrument', dir])).toThrow(/another `probes instrument`/);
      writeFileSync(join(hold, 'go'), '');
      expect(await exited).toBe(0);
      expect(JSON.parse(restored)).toEqual({ restored: 1, failed: [] });
      expect(readFileSync(file, 'utf8')).toBe(LIB);
      // Then it runs, and its journal stays: every file it instrumented can be restored.
      expect(JSON.parse(runNode([run, 'instrument', dir]))).toBe(1);
      expect(existsSync(join(dir, 'node_modules', DISK_JOURNAL_DIR, 'journal.ndjson'))).toBe(true);
      expect(restoreOnDisk(dir)).toEqual({ restored: 1, failed: [] });
      expect(readFileSync(file, 'utf8')).toBe(LIB);
      expect(existsSync(join(dir, 'node_modules', `${DISK_JOURNAL_DIR}.lock`))).toBe(false);
    } finally {
      remove();
    }
  });

  it('give builds for the browser the original of an instrumented file', () => {
    const { dir, remove } = scratchDir('disk-original');
    try {
      const { file } = app(dir);
      expect(onDiskOriginal(file)).toBeNull();
      instrumentOnDisk(dir);
      expect(onDiskOriginal(file)).toBe(LIB);
      expect(onDiskOriginal(join(dir, 'entry.mjs'))).toBeNull();
    } finally {
      remove();
    }
  });

  it('report without writing on a dry run, and honour include and exclude', () => {
    const { dir, remove } = scratchDir('disk-dry');
    try {
      const { file } = app(dir);
      expect(instrumentOnDisk(dir, { dryRun: true })).toMatchObject({ instrumented: 1 });
      expect(readFileSync(file, 'utf8')).toBe(LIB);
      expect(instrumentOnDisk(dir, { exclude: ['lib'] }).instrumented).toBe(0);
      expect(instrumentOnDisk(dir, { include: ['other'] }).instrumented).toBe(0);
    } finally {
      remove();
    }
  });

  it.skipIf(!existsSync(NODE_OLDEST))('block on the oldest supported Node, without load-time hooks', () => {
    const { dir, remove } = scratchDir('disk-oldest');
    try {
      app(dir);
      instrumentOnDisk(dir);
      expect(JSON.parse(execFileSync(NODE_OLDEST, [join(dir, 'entry.mjs')], { cwd: dir, encoding: 'utf8' }).trim())).toEqual(blocked);
    } finally {
      remove();
    }
  });

  it('block under Bun, where it is installed', () => {
    let bun = true;
    try {
      execFileSync('bun', ['--version']);
    } catch {
      bun = false;
    }
    if (!bun) return;
    const { dir, remove } = scratchDir('disk-bun');
    try {
      app(dir);
      instrumentOnDisk(dir);
      expect(JSON.parse(execFileSync('bun', [join(dir, 'entry.mjs')], { cwd: dir, encoding: 'utf8' }).trim())).toEqual(blocked);
    } finally {
      remove();
    }
  });

  it('run from the command line', async () => {
    const { dir, remove } = scratchDir('disk-cli');
    try {
      const { file } = app(dir);
      const cli = await bundleForNode(join(repoRoot, 'src', 'cli.ts'), 'cli-for-disk-test');
      const out = runNode([cli, 'probes', 'instrument', dir, '--dry-run'], { cwd: dir });
      expect(out).toContain('Would instrument 1 files (1 probes)');
      expect(readFileSync(file, 'utf8')).toBe(LIB);
      expect(runNode([cli, 'probes', 'instrument', dir], { cwd: dir })).toContain('Instrumented 1 files');
      expect(runNode([cli, 'probes', 'restore', dir], { cwd: dir })).toContain('Restored 1 files');
      expect(readFileSync(file, 'utf8')).toBe(LIB);
    } finally {
      remove();
    }
  }, 60_000);
});

describe('settings each application records for a shared node_modules', () => {
  it('unites settings so every application gets what its own would', () => {
    // One application: its own settings, unchanged.
    expect(unionProbeSettings([{ include: ['*', 'profile:nextjs'] }])).toEqual({ include: ['*', 'profile:nextjs'] });
    // An application with no include stands for its default set (`*`). Where one puts patch sites
    // everywhere and another keeps tiers (Next.js, a named set), the files they share keep the tiers: the
    // workspace reconcile gives patch sites everywhere to the packages only the first one uses.
    const tiers = [...DEFAULT_PATCH_SITES];
    expect(unionProbeSettings([{ include: ['*', 'profile:nextjs', 'profile:next-externals'] }, {}])).toEqual({ include: ['*', 'profile:nextjs', 'profile:next-externals'], patchSites: tiers });
    expect(unionProbeSettings([{ include: ['profile:advisories', 'qs'] }, { include: ['*', 'profile:express'] }])).toEqual({ include: ['profile:advisories', 'qs', '*', 'profile:express'], patchSites: tiers });
    expect(unionProbeSettings([{}, {}])).toEqual({});
    expect(unionProbeSettings([{ include: ['*', 'profile:express'] }, {}])).toEqual({ include: ['*', 'profile:express'] });
    // `--all` is every package, and still not patch sites everywhere in what Next.js shares.
    expect(unionProbeSettings([{ include: '*' }, { include: ['profile:advisories', 'profile:nextjs'] }])).toEqual({ include: '*', patchSites: tiers });
    expect(unionProbeSettings([{ include: '*' }, { include: ['qs'], patchSites: ['qs'] }, { patchSites: false }])).toEqual({ include: '*', patchSites: ['qs'] });
    // Every exclude: the files are shared.
    expect(unionProbeSettings([{ exclude: ['a'] }, { exclude: ['b', 'a'] }, {}])).toEqual({ exclude: ['a', 'b'] });
    // Return probes and patch sites wherever any asks for them; one's false is its own.
    expect(unionProbeSettings([{ returnProbes: false }, { returnProbes: ['qs'] }])).toEqual({ returnProbes: ['qs'] });
    expect(unionProbeSettings([{ returnProbes: true }, { returnProbes: false }])).toEqual({ returnProbes: true });
    expect(unionProbeSettings([{ returnProbes: false }, { returnProbes: false }])).toEqual({ returnProbes: false });
    expect(unionProbeSettings([{ returnProbes: false }, {}])).toEqual({});
    expect(unionProbeSettings([{ patchSites: ['qs'] }, { include: ['profile:nextjs'] }]).patchSites).toEqual(expect.arrayContaining(['qs', ...DEFAULT_PATCH_SITES]));
    // An application with nothing set puts patch sites everywhere; what it shares keeps the other's list.
    expect(unionProbeSettings([{ patchSites: ['qs'] }, {}])).toEqual({ patchSites: ['qs'] });
    expect(unionProbeSettings([{ patchSites: ['qs'] }, { patchSites: true }])).toEqual({ patchSites: ['qs'] });
    expect(unionProbeSettings([{ patchSites: true }, { patchSites: ['*'] }])).toEqual({ patchSites: true });
    expect(unionProbeSettings([{ patchSites: false }, {}])).toEqual({});
  });

  it('keeps each application\'s record through restore, and reads back only well-formed entries', () => {
    const { dir, remove } = scratchDir('disk-apps-record');
    try {
      mkdirSync(join(dir, 'node_modules', 'qs'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', 'qs', 'package.json'), JSON.stringify({ name: 'qs', version: '1.0.0' }));
      writeFileSync(join(dir, 'node_modules', 'qs', 'index.js'), 'exports.parse = function parse(s) { return String(s).split("&"); };\n');
      const web = join(dir, 'apps', 'web');
      const api = join(dir, 'apps', 'api');
      const step = 'patchstack-connect probes instrument --best-effort';
      recordProbeSettings(dir, web, { step, settings: { include: ['*', 'profile:nextjs'], patchSites: ['qs'] } });
      recordProbeSettings(dir, api, { step: null, settings: { exclude: ['qs'] } });
      recordProbeSettings(dir, web, { step, settings: { include: ['*', 'profile:nextjs', 'profile:next-externals'] } });
      // The root's own application, under its own key.
      recordProbeSettings(dir, dir, { step, settings: { returnProbes: true } });
      expect(instrumentOnDisk(dir).instrumented).toBe(1);
      restoreOnDisk(dir);
      expect(existsSync(join(dir, 'node_modules', DISK_JOURNAL_DIR))).toBe(false);
      expect(recordedProbeSettings(dir, web)).toEqual({ step, settings: { include: ['*', 'profile:nextjs', 'profile:next-externals'] } });
      expect(recordedProbeSettings(dir, api)).toEqual({ step: null, settings: { exclude: ['qs'] } });
      expect(recordedProbeSettings(dir, dir)).toEqual({ step, settings: { returnProbes: true } });
      expect(recordedProbeSettings(dir, join(dir, 'apps', 'none'))).toBeNull();
      // A removed application's entry goes; the others stay.
      forgetProbeSettings(dir, [api]);
      expect(recordedProbeSettings(dir, api)).toBeNull();
      expect(recordedProbeSettings(dir, web)).not.toBeNull();
      // An entry in another shape, a record of another version, or a file that does not parse, is left out.
      const file = join(dir, 'node_modules', `${DISK_JOURNAL_DIR}-apps.json`);
      writeFileSync(file, JSON.stringify({ version: 2, apps: { 'apps/web': { step, settings: { include: 3 } }, 'apps/api': { step: 4, settings: {} }, '.': { step: null, settings: { returnProbes: ['qs'] } } } }));
      expect(recordedProbeSettings(dir, web)).toBeNull();
      expect(recordedProbeSettings(dir, api)).toBeNull();
      expect(recordedProbeSettings(dir, dir)).toEqual({ step: null, settings: { returnProbes: ['qs'] } });
      writeFileSync(file, JSON.stringify({ version: 1, apps: { 'apps/web': {} } }));
      expect(recordedProbeSettings(dir, web)).toBeNull();
      writeFileSync(file, '{');
      expect(recordedProbeSettings(dir, web)).toBeNull();
      recordProbeSettings(dir, web, { step: null, settings: {} });
      expect(recordedProbeSettings(dir, web)).toEqual({ step: null, settings: {} });
    } finally {
      remove();
    }
  });
});
