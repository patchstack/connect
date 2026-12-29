import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { copyFileSync, cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import webpack from 'webpack';
import { nodeFileTrace } from '@vercel/nft';
import { repoRoot, scratchDir } from './helpers.js';

// The guard's load-time hooks (`probes-guard.cjs`) and the `typescript` they plan with stay out of a
// bundle of the guard: a bundler that followed them would add some 10 MB and a slower cold start to every
// bundled function. A file tracer (Vercel's and Netlify's nft) ships both, where the
// install ran no scripts and the hooks are what adds the probes.
//
// Needs `npm run build` first (the package's `dist`).
const built = existsSync(join(repoRoot, 'dist', 'probes-guard.cjs'));

describe.skipIf(!built)('the guard\'s load-time hooks in a bundled or traced function', () => {
  const scratch = scratchDir('guard-nft');
  const dir = scratch.dir;

  beforeAll(() => {
    const connect = join(dir, 'node_modules', '@patchstack', 'connect');
    mkdirSync(connect, { recursive: true });
    cpSync(join(repoRoot, 'package.json'), join(connect, 'package.json'));
    cpSync(join(repoRoot, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
    symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(dir, 'node_modules', 'typescript'));
    symlinkSync(join(repoRoot, 'node_modules', 'express'), join(dir, 'node_modules', 'express'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, dependencies: { express: '5', '@patchstack/connect': '*' } }));
    mkdirSync(join(dir, 'patchstack'));
    copyFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.cjs'), join(dir, 'patchstack', 'guard.cjs'));
    copyFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.js'), join(dir, 'patchstack', 'guard.mjs'));
    writeFileSync(join(dir, 'api.mjs'), 'import "./patchstack/guard.mjs";\nimport express from "express";\nexport default express();\n');
    writeFileSync(join(dir, 'api.cjs'), 'require("./patchstack/guard.cjs");\nconst express = require("express");\nmodule.exports = express();\n');
    writeFileSync(join(dir, 'protect.cjs'), 'module.exports = require("@patchstack/connect/protect");\n');
    writeFileSync(join(dir, 'protect.mjs'), 'export * from "@patchstack/connect/protect";\n');
  });
  afterAll(() => scratch.remove());

  const leaked = (files: string[]) => files.filter((file) => /probes-guard\.cjs$|typescript[\\/]lib[\\/]typescript\.js$/.test(file));

  it.each(['api.cjs', 'api.mjs'])('nft ships probes-guard.cjs and typescript with %s', async (entry) => {
    const { fileList } = await nodeFileTrace([join(dir, entry)], { base: '/' });
    const files = [...fileList].map((file) => `/${file}`);
    expect(files.some((file) => file.endsWith('/node_modules/@patchstack/connect/dist/probes-guard.cjs'))).toBe(true);
    expect(files.some((file) => file.endsWith('/node_modules/typescript/lib/typescript.js'))).toBe(true);
  }, 60_000);

  it.each([['protect.cjs', 'cjs'], ['protect.mjs', 'esm']] as const)('esbuild leaves both out of a bundle of %s', async (entry, format) => {
    const result = await build({ entryPoints: [join(dir, entry)], bundle: true, platform: 'node', format, write: false, metafile: true, logLevel: 'silent', outdir: join(dir, 'out') });
    expect(leaked(Object.keys(result.metafile.inputs))).toEqual([]);
  }, 60_000);

  it('webpack leaves both out of a bundle of the CommonJS build', async () => {
    const stats = await new Promise<webpack.Stats>((done, fail) => webpack({
      mode: 'production', target: 'node', entry: join(dir, 'protect.cjs'), context: dir,
      output: { path: join(dir, 'wp'), filename: 'out.js' }, optimization: { minimize: false },
    }, (error, result) => (error || !result ? fail(error) : done(result))));
    const modules = (stats.toJson({ modules: true }).modules ?? []).map((m) => String(m.name));
    expect(modules.some((name) => name.includes('@patchstack/connect/dist/protect.cjs'))).toBe(true);
    expect(leaked(modules)).toEqual([]);
  }, 120_000);
});
