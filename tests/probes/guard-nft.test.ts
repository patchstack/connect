import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { copyFileSync, cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nodeFileTrace } from '@vercel/nft';
import { repoRoot, scratchDir } from './helpers.js';

// A function host that traces its files (Vercel's and Netlify's nft) ships only what the entry reaches
// through static requires and imports. Where the install ran no scripts, the guard's load-time hooks are
// what adds the probes, so the hooks module and the `typescript` it plans with have to be among them.
//
// Needs `npm run build` first (the package's `dist`).
const built = existsSync(join(repoRoot, 'dist', 'probes-guard.cjs'));

describe.skipIf(!built)('an Express function traced by @vercel/nft', () => {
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
    writeFileSync(join(dir, 'api.cjs'), 'require("./patchstack/guard.cjs");\nconst express = require("express");\nmodule.exports = express();\n');
    writeFileSync(join(dir, 'api.mjs'), 'import "./patchstack/guard.mjs";\nimport express from "express";\nexport default express();\n');
  });
  afterAll(() => scratch.remove());

  it.each(['api.cjs', 'api.mjs'])('%s: ships probes-guard.cjs and the typescript it requires', async (entry) => {
    const { fileList } = await nodeFileTrace([join(dir, entry)], { base: '/' });
    const files = [...fileList].map((file) => `/${file}`);
    expect(files.some((file) => file.endsWith('/node_modules/@patchstack/connect/dist/probes-guard.cjs'))).toBe(true);
    expect(files.some((file) => file.endsWith('/node_modules/typescript/lib/typescript.js'))).toBe(true);
  }, 60_000);
});
