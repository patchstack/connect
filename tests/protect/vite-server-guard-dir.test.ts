import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runProtect, runVerify } from '../../src/protect/install/index.js';

// A Vite app and its Express API in one package: src/ is the browser's source, so the guard and its rules
// file go beside the server, where nothing the browser bundle reads can import them by accident.

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-vite-server-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const files = {
  'package.json': JSON.stringify({ name: 'shop', type: 'module', scripts: { dev: 'vite', build: 'vite build', start: 'node server/index.js' }, dependencies: { express: '^4.21.0', react: '^18.3.0' }, devDependencies: { vite: '^5.4.0' } }, null, 2),
  'vite.config.ts': "import { defineConfig } from 'vite';\n\nexport default defineConfig({ plugins: [] });\n",
  'index.html': '<script type="module" src="/src/main.tsx"></script>\n',
  'src/main.tsx': 'document.title = "shop";\n',
  'server/index.js': "import express from 'express';\n\nconst app = express();\napp.use(express.json());\napp.get('/api/items', (req, res) => res.json([]));\napp.listen(3000);\n",
};

describe('a Vite app with an Express server in one package', () => {
  it('gets the guard in the server folder, not in the browser source', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app(files);
    runProtect(dir, { probes: false });
    expect(existsSync(join(dir, 'server/patchstack/guard.js'))).toBe(true);
    expect(existsSync(join(dir, 'server/patchstack/rules.json'))).toBe(true);
    expect(readdirSync(join(dir, 'src'))).toEqual(['main.tsx']);
    expect(readFileSync(join(dir, 'server/index.js'), 'utf8')).toContain('from "./patchstack/guard.js";');
    expect(runVerify(dir).wired).toBe(true);
  });

  it('keeps a guard an earlier run put in src/patchstack where it is', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app({ ...files, 'src/patchstack/.keep': '' });
    runProtect(dir, { probes: false });
    expect(existsSync(join(dir, 'src/patchstack/guard.js'))).toBe(true);
    expect(existsSync(join(dir, 'server/patchstack'))).toBe(false);
  });

  it('keeps a guard an earlier run put in patchstack/ at the root where it is', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app({ ...files, 'patchstack/.keep': '' });
    runProtect(dir, { probes: false });
    expect(existsSync(join(dir, 'patchstack/guard.js'))).toBe(true);
    expect(existsSync(join(dir, 'server/patchstack'))).toBe(false);
  });

  it('finds a guard wired by hand into a Hono server beside src/', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const server = "import { serve } from '@hono/node-server';\nimport { Hono } from 'hono';\n\nconst app = new Hono();\napp.get('/api/items', (c) => c.json([]));\n\nserve({ fetch: app.fetch, port: 3000 });\n";
    const dir = app({ ...files, 'package.json': JSON.stringify({ name: 'shop', type: 'module', scripts: { build: 'vite build', start: 'node server/index.js' }, dependencies: { hono: '^4.0.0', '@hono/node-server': '^1.0.0', react: '^18.3.0' }, devDependencies: { vite: '^5.4.0' } }, null, 2), 'server/index.js': server });
    runProtect(dir, { probes: false });
    expect(existsSync(join(dir, 'server/patchstack/guard.js'))).toBe(true);
    expect(runVerify(dir).wired).toBe(false);
    // Wired as the plan protect printed says.
    writeFileSync(join(dir, 'server/index.js'), `import { protectFetch } from './patchstack/guard.js';\n${server.replace('fetch: app.fetch,', 'fetch: protectFetch(app.fetch.bind(app)),')}`);
    expect(runVerify(dir).wired).toBe(true);
  });
});
