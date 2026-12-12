import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildInputMap } from '../../src/map/index.js';
import { createGitignoreMatcher } from '../../src/map/gitignore.js';
import { budgetDocument } from '../../src/map/budget.js';

/**
 * Why an import inventory is incomplete, per skipped directory: what its name suggests, whether git
 * ignores it, whether it held source, and where the walked source lives. `importsComplete` keeps its
 * meaning; the narrower `importsCompleteExceptIgnoredBuildOutput` is true only when every gap is a
 * gitignored build output or cache.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-reasons-'));
  dirs.push(dir);
  // A repository of its own, so no .gitignore above the temporary directory is read.
  mkdirSync(path.join(dir, '.git'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { express: '4.18.0' } }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

const SERVER = "import express from 'express';\nconst app = express();\napp.post('/i', (req, res) => { res.end(String(req.body.a)); });\n";
const BUILT = "const express = require('express');\nmodule.exports = express();\n";

async function gapsOf(dir: string) {
  const { map } = await buildInputMap(dir, {});
  return { coverage: map!.coverage, gaps: map!.coverage.importCoverageGaps! };
}

describe('a gitignored build output holding source', () => {
  it('is named, classified and marked ignored, and only the narrower claim holds', async () => {
    const dir = project({ '.gitignore': 'node_modules\n/dist\n.next/\n', 'src/server.ts': SERVER, 'dist/server.js': BUILT, '.next/server/app.js': BUILT });

    const { coverage, gaps } = await gapsOf(dir);

    expect(coverage.importsComplete).toBe(false);
    expect(gaps.skippedDirs).toEqual([
      { path: '.next', kind: 'build-output', gitignored: true, holdsSource: true },
      { path: 'dist', kind: 'build-output', gitignored: true, holdsSource: true },
    ]);
    expect(gaps.sourceRoots).toEqual(['src']);
    expect(gaps.importsCompleteExceptIgnoredBuildOutput).toBe(true);
  });
});

describe('the narrower claim does not hold', () => {
  it('for a build output git does not ignore', async () => {
    const dir = project({ '.gitignore': 'node_modules\n', 'src/server.ts': SERVER, 'dist/server.js': BUILT });

    const { gaps } = await gapsOf(dir);

    expect(gaps.skippedDirs).toEqual([{ path: 'dist', kind: 'build-output', gitignored: false, holdsSource: true }]);
    expect(gaps.importsCompleteExceptIgnoredBuildOutput).toBe(false);
  });

  it('for vendored code, even ignored', async () => {
    const dir = project({ '.gitignore': 'vendor/\n', 'src/server.ts': SERVER, 'vendor/lib.js': BUILT });

    const { gaps } = await gapsOf(dir);

    expect(gaps.skippedDirs).toEqual([{ path: 'vendor', kind: 'vendored', gitignored: true, holdsSource: true }]);
    expect(gaps.importsCompleteExceptIgnoredBuildOutput).toBe(false);
  });

  it('for static assets and an unlisted dot-directory', async () => {
    const dir = project({ '.gitignore': 'public\n.hidden\n', 'src/server.ts': SERVER, 'public/x.js': BUILT, '.hidden/y.js': BUILT });

    const { gaps } = await gapsOf(dir);

    expect(gaps.skippedDirs!.map((d) => [d.path, d.kind])).toEqual([['.hidden', 'hidden'], ['public', 'static-assets']]);
    expect(gaps.importsCompleteExceptIgnoredBuildOutput).toBe(false);
  });

  it('when no source was walked at all — the build output may be the whole app', async () => {
    const dir = project({ '.gitignore': 'dist\n', 'dist/server.js': BUILT });

    const { gaps } = await gapsOf(dir);

    expect(gaps.sourceRoots).toEqual([]);
    expect(gaps.importsCompleteExceptIgnoredBuildOutput).toBe(false);
  });

  it('when another gap remains', async () => {
    const dir = project({ '.gitignore': 'dist\n', 'src/server.ts': SERVER + "require(process.env.X);\n", 'dist/server.js': BUILT });

    const { gaps } = await gapsOf(dir);

    expect(gaps.unresolvableImports).toBeGreaterThan(0);
    expect(gaps.importsCompleteExceptIgnoredBuildOutput).toBe(false);
  });

  it('for a directory the probe could not settle', async () => {
    const dir = project({ '.gitignore': 'build\n', 'src/server.ts': SERVER });
    const target = mkdtempSync(path.join(tmpdir(), 'ps-target-'));
    dirs.push(target);
    writeFileSync(path.join(target, 'server.ts'), SERVER);
    symlinkSync(target, path.join(dir, 'build'), 'dir');

    const { gaps } = await gapsOf(dir);

    expect(gaps.skippedDirs).toEqual([{ path: 'build', kind: 'build-output', gitignored: true, holdsSource: 'unknown' }]);
    // Unsettled build output that git ignores is still generated output, so the narrower claim stands.
    expect(gaps.importsCompleteExceptIgnoredBuildOutput).toBe(true);
  });
});

describe('a map fitted to the ingest limits', () => {
  it('withdraws the narrower claim once imports are left out', async () => {
    const dir = project({ '.gitignore': 'dist\n', 'src/server.ts': SERVER, 'dist/s.js': BUILT });
    const { map } = await buildInputMap(dir, {});
    expect(map!.coverage.importCoverageGaps!.importsCompleteExceptIgnoredBuildOutput).toBe(true);
    const imports = Array.from({ length: 6000 }, (_, i) => ({ ...map!.imports![0]!, package: `pkg-${i}` }));

    const out = budgetDocument({ ...map!, imports });

    expect(out.coverage.importCoverageGaps!.omittedForSize).toBeGreaterThan(0);
    expect(out.coverage.importCoverageGaps!.importsCompleteExceptIgnoredBuildOutput).toBe(false);
  });
});

describe('a complete inventory', () => {
  it('carries none of the reasons, so its document and identity are unchanged', async () => {
    const dir = project({ '.gitignore': 'dist\n', 'src/server.ts': SERVER, 'dist/app.css': 'body{}' });

    const { coverage, gaps } = await gapsOf(dir);

    expect(coverage.importsComplete).toBe(true);
    expect(gaps).not.toHaveProperty('skippedDirs');
    expect(gaps).not.toHaveProperty('sourceRoots');
    expect(gaps).not.toHaveProperty('importsCompleteExceptIgnoredBuildOutput');
  });
});

describe('the bounds', () => {
  it('caps the directory list and counts the rest', async () => {
    // Every directory is a gitignored build output, so only the ten left unlisted withhold the claim.
    const files: Record<string, string> = { '.gitignore': 'dist\n', 'src/server.ts': SERVER };
    for (let i = 0; i < 60; i++) files[`pkg${String(i).padStart(2, '0')}/dist/x.js`] = BUILT;
    const dir = project(files);

    const { gaps } = await gapsOf(dir);

    expect(gaps.skippedDirs).toHaveLength(50);
    expect(gaps.skippedDirsTruncated).toBe(10);
    expect(gaps.skippedDirsWithSource).toHaveLength(60);
    expect(gaps.sourceRoots!.length).toBeLessThanOrEqual(20);
    expect(gaps.importsCompleteExceptIgnoredBuildOutput).toBe(false);
  });

  it('names nothing outside the project', async () => {
    const dir = project({ '.gitignore': 'dist\n', 'src/server.ts': SERVER, 'dist/s.js': BUILT });

    const { gaps } = await gapsOf(dir);

    const text = JSON.stringify(gaps);
    expect(text).not.toContain(tmpdir());
    expect(text).not.toContain('..');
  });
});

describe('reading .gitignore', () => {
  function repo(files: Record<string, string>) {
    const dir = project(files);
    return createGitignoreMatcher(dir);
  }

  it('matches a name at any depth, and an anchored path only from its file', () => {
    const ignored = repo({ '.gitignore': 'dist\n/out\n' });
    expect(ignored('dist')).toBe(true);
    expect(ignored(path.join('packages', 'a', 'dist'))).toBe(true);
    expect(ignored('out')).toBe(true);
    expect(ignored(path.join('packages', 'out'))).toBe(false);
  });

  it('reads a nested .gitignore relative to where it sits', () => {
    const ignored = repo({ 'packages/a/.gitignore': 'build/\n' });
    expect(ignored(path.join('packages', 'a', 'build'))).toBe(true);
    expect(ignored('build')).toBe(false);
  });

  it('counts an ignored ancestor', () => {
    const ignored = repo({ '.gitignore': 'generated/\n' });
    expect(ignored(path.join('generated', 'dist'))).toBe(true);
  });

  it('handles * and **', () => {
    const ignored = repo({ '.gitignore': '.next*\napps/**/build\n' });
    expect(ignored('.next-cache')).toBe(true);
    expect(ignored(path.join('apps', 'web', 'x', 'build'))).toBe(true);
  });

  it('reads a negation that takes the directory back as not ignored', () => {
    const ignored = repo({ '.gitignore': 'dist\n!dist\n' });
    expect(ignored('dist')).toBe(false);
  });

  it('reads a pattern it does not understand, in a negation, as not ignored', () => {
    const ignored = repo({ '.gitignore': 'dist\n![a-z]ist\n' });
    expect(ignored('dist')).toBe(false);
  });

  it('reads the files from the repository root, not only the project', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ps-root-'));
    dirs.push(root);
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });
    writeFileSync(path.join(root, '.gitignore'), '.output\n');
    expect(createGitignoreMatcher(path.join(root, 'apps', 'web'))('.output')).toBe(true);
  });

  it('reads no .gitignore above the repository root for a path that leaves it', () => {
    const outer = mkdtempSync(path.join(tmpdir(), 'ps-outer-'));
    dirs.push(outer);
    writeFileSync(path.join(outer, '.gitignore'), 'outside\n');
    mkdirSync(path.join(outer, 'app', '.git'), { recursive: true });
    expect(createGitignoreMatcher(path.join(outer, 'app'))(path.join('..', 'outside'))).toBe(false);
  });

  it('does not read a comment or blank line as a pattern', () => {
    const ignored = repo({ '.gitignore': '# dist\n\n' });
    expect(ignored('dist')).toBe(false);
  });
});
