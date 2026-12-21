import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { instrumentOnDisk, onDiskOriginal, restoreOnDisk, DISK_JOURNAL_DIR } from '../../src/probes/disk.js';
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
      mkdirSync(join(dir, 'node_modules', DISK_JOURNAL_DIR), { recursive: true });
      writeFileSync(join(dir, 'node_modules', DISK_JOURNAL_DIR, 'lock'), String(process.pid));
      expect(() => instrumentOnDisk(dir)).toThrow(/another `probes instrument`/);
      expect(readFileSync(file, 'utf8')).toBe(LIB);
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
