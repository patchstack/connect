import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runProtect } from '../../src/protect/install/index.js';
import { unwireProbes, wireProbes } from '../../src/protect/install/probes.js';

const text = (dir: string, file: string) => readFileSync(path.join(dir, file), 'utf8');
const ORIGINALS_ONLY = "import { patchstackProbeOriginals } from '@patchstack/connect/probes';\n\nexport default { plugins: [patchstackProbeOriginals()] };\n";

/** A workspace with a server package (`api`) and a browser-only Vite package (`site`). */
function workspace(siteScripts: Record<string, string>, siteFiles: Record<string, string> = {}, siteDeps: Record<string, string> = { vite: '5' }, connect = true) {
  const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-browser-members-'));
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
  // Connect hoisted to the root's node_modules, where the packages' configs load it from; a stand-in.
  if (connect) {
    const pkg = path.join(root, 'node_modules', '@patchstack', 'connect');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@patchstack/connect', exports: { './probes': { import: './probes.mjs', require: './probes.cjs' } } }));
    writeFileSync(path.join(pkg, 'probes.mjs'), "export function patchstackProbeOriginals() { return { name: 'patchstack:probe-originals' }; }\n");
    writeFileSync(path.join(pkg, 'probes.cjs'), "exports.patchstackProbeOriginals = () => ({ name: 'patchstack:probe-originals' });\n");
  }
  const api = path.join(root, 'apps', 'api');
  mkdirSync(api, { recursive: true });
  writeFileSync(path.join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { express: '5' }, scripts: { build: 'tsc', start: 'node server.js' } }, null, 2) + '\n');
  writeFileSync(path.join(api, 'server.js'), "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('ok'));\napp.listen(3000);\n");
  const site = path.join(root, 'apps', 'site');
  const files = { 'index.html': '<script type="module" src="/src/main.ts"></script>\n', 'src/main.ts': 'document.title = "x";\n', ...siteFiles };
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(site, file)), { recursive: true });
    writeFileSync(path.join(site, file), body);
  }
  writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: siteDeps, scripts: siteScripts }, null, 2) + '\n');
  return { root, api, site };
}

describe('browser-only workspace packages', () => {
  it('name the package in the "no server code was found" line', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { root } = workspace({ build: 'vite build' });
    try {
      runProtect(root, { probes: true });
      expect(log.mock.calls.map((call) => String(call[0])).find((line) => line.includes('no server code was found'))).toContain('no server code was found in site');
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('get a Vite config that only reads the originals where they have none, and removal takes it out', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { root, site } = workspace({ build: 'vite build' });
    try {
      expect(wireProbes(site, 'generic').changed).toEqual(['vite.config.mjs']);
      expect(text(site, 'vite.config.mjs')).toBe(ORIGINALS_ONLY);
      // The config loads, with Connect resolved from the package's own folder.
      const loaded = await import(pathToFileURL(path.join(site, 'vite.config.mjs')).href);
      expect(loaded.default.plugins.map((p: { name: string }) => p.name)).toEqual(['patchstack:probe-originals']);
      // The build script is left as it is: no step instruments anything for a browser bundle.
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe('vite build');
      expect(wireProbes(site, 'generic').changed).toEqual([]);
      expect(unwireProbes(site).changed).toEqual(['vite.config.mjs']);
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("get the plugin in their own Vite config, and once they point at a server it goes again", () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({\n  plugins: [react()],\n});\n";
    const { root, site } = workspace({ dev: 'vite', build: 'vite build' }, { 'vite.config.ts': config });
    try {
      expect(wireProbes(site, 'generic').changed).toEqual(['vite.config.ts']);
      expect(text(site, 'vite.config.ts')).toBe(
        "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nimport { patchstackProbeOriginals } from '@patchstack/connect/probes';\n\nexport default defineConfig({\n  plugins: [react(), patchstackProbeOriginals()],\n});\n",
      );
      expect(wireProbes(site, 'generic').changed).toEqual([]);
      // A server dependency: the package is no longer browser-only, and the plugin would keep probes out.
      const pkg = JSON.parse(text(site, 'package.json'));
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ ...pkg, dependencies: { vite: '5', hono: '4' } }, null, 2) + '\n');
      expect(wireProbes(site, 'generic').changed[0]).toBe('vite.config.ts');
      expect(text(site, 'vite.config.ts')).not.toContain('patchstackProbeOriginals');
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leave a config the scripts name, or another bundler, as a step to do by hand', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const named = workspace({ build: 'vite build --config tools/vite.mjs' });
    const other = workspace({ build: 'parcel build index.html' }, {}, { parcel: '2' });
    try {
      const a = wireProbes(named.site, 'generic');
      expect(a.changed).toEqual([]);
      expect(a.manual?.[0]).toContain('patchstackProbeOriginals()');
      const b = wireProbes(other.site, 'generic');
      expect(b.changed).toEqual([]);
      expect(b.manual?.[0]).toContain("target: 'browser'");
    } finally {
      log.mockRestore();
      rmSync(named.root, { recursive: true, force: true });
      rmSync(other.root, { recursive: true, force: true });
    }
  });

  it('get Connect as a dev dependency where it cannot be loaded from them (pnpm, no dependency on it), and the plugin', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const { root, site } = workspace({ build: 'vite build' }, { 'vite.config.ts': config }, { vite: '5' }, false);
    const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
    try {
      expect(() => createRequire(path.join(site, 'vite.config.ts')).resolve('@patchstack/connect/probes')).toThrow();
      const wired = wireProbes(site, 'generic');
      expect(wired.changed).toEqual(expect.arrayContaining(['package.json', 'vite.config.ts']));
      // The install is a step to take, shown with the other manual steps, not only in the detail.
      const step = "dormant probes: run your package manager's install and commit the lockfile, so site can load @patchstack/connect before its next build";
      expect(wired.manual).toEqual([step]);
      expect(JSON.parse(text(site, 'package.json')).devDependencies).toEqual({ '@patchstack/connect': `^${version}` });
      expect(text(site, 'vite.config.ts')).toContain('plugins: [patchstackProbeOriginals()]');
      // Again: nothing changes, and while Connect still does not load from it, the step is still shown.
      const again = wireProbes(site, 'generic');
      expect(again.changed).toEqual([]);
      expect(again.manual).toEqual([step]);
      // Under pnpm it names the command.
      writeFileSync(path.join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      expect(wireProbes(site, 'generic').manual?.[0]).toContain('run `pnpm install` and commit the lockfile');
      rmSync(path.join(root, 'pnpm-lock.yaml'));
      // Removal takes the plugin out and keeps the dev dependency, which ships nothing.
      unwireProbes(site);
      expect(text(site, 'vite.config.ts')).toBe(config);
      expect(JSON.parse(text(site, 'package.json')).devDependencies).toEqual({ '@patchstack/connect': `^${version}` });
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('get Connect with the spec the server package uses, a local path made relative to them', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const local = workspace({ build: 'vite build' }, { 'vite.config.ts': config }, { vite: '5' }, false);
    const git = workspace({ build: 'vite build' }, { 'vite.config.ts': config }, { vite: '5' }, false);
    const dependOn = (dir: string, spec: string) => {
      const manifest = JSON.parse(text(dir, 'package.json'));
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...manifest, dependencies: { ...manifest.dependencies, '@patchstack/connect': spec } }));
    };
    dependOn(local.api, 'file:vendor/connect.tgz');
    dependOn(git.api, 'github:patchstack/connect#v1');
    const cwd = vi.spyOn(process, 'cwd');
    try {
      cwd.mockReturnValue(local.api);
      wireProbes(local.site, 'generic');
      expect(JSON.parse(text(local.site, 'package.json')).devDependencies).toEqual({ '@patchstack/connect': 'file:../api/vendor/connect.tgz' });
      cwd.mockReturnValue(git.api);
      wireProbes(git.site, 'generic');
      expect(JSON.parse(text(git.site, 'package.json')).devDependencies).toEqual({ '@patchstack/connect': 'github:patchstack/connect#v1' });
    } finally {
      cwd.mockRestore();
      log.mockRestore();
      rmSync(local.root, { recursive: true, force: true });
      rmSync(git.root, { recursive: true, force: true });
    }
  });

  it('get Connect as a dev dependency where only NODE_PATH reaches it, which ESM does not read (a pnpm bin shim sets it)', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const { root, site } = workspace({ build: 'vite build' }, { 'vite.config.ts': config }, { vite: '5' }, false);
    // Connect in a store folder only NODE_PATH names, as pnpm's shim exports it.
    const store = path.join(root, 'node_modules', '.pnpm', 'connect', 'node_modules');
    const pkg = path.join(store, '@patchstack', 'connect');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@patchstack/connect', exports: { './probes': { require: './probes.cjs' } } }));
    writeFileSync(path.join(pkg, 'probes.cjs'), 'exports.patchstackProbeOriginals = () => ({});\n');
    const Module = createRequire(import.meta.url)('node:module');
    const before = process.env.NODE_PATH;
    process.env.NODE_PATH = store;
    Module._initPaths();
    try {
      expect(createRequire(path.join(site, 'vite.config.ts')).resolve('@patchstack/connect/probes')).toContain(store);
      const wired = wireProbes(site, 'generic');
      expect(wired.changed).toEqual(expect.arrayContaining(['package.json', 'vite.config.ts']));
      expect(JSON.parse(text(site, 'package.json')).devDependencies).toHaveProperty(['@patchstack/connect']);
    } finally {
      if (before === undefined) delete process.env.NODE_PATH;
      else process.env.NODE_PATH = before;
      Module._initPaths();
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('are wired beside a plain Node server the generic guard is scaffolded for', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { root, api, site } = workspace({ build: 'vite build' });
    try {
      writeFileSync(path.join(api, 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }, null, 2) + '\n');
      writeFileSync(path.join(api, 'server.js'), "const http = require('node:http');\nhttp.createServer((req, res) => res.end('ok')).listen(3000);\n");
      const result = runProtect(api, { probes: true });
      expect(result.status).toBe('scaffolded');
      expect('changed' in result ? result.changed : []).toEqual(expect.arrayContaining(['../site/vite.config.mjs']));
      expect(text(site, 'vite.config.mjs')).toBe(ORIGINALS_ONLY);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lose the plugin when --remove-probes runs in the server package, unless another package still adds probes', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const { root, api, site } = workspace({ build: 'vite build' }, { 'vite.config.ts': config });
    try {
      runProtect(api, { probes: true });
      expect(text(site, 'vite.config.ts')).toContain('patchstackProbeOriginals()');
      // A second server package that still runs the step keeps the browser package's plugin.
      const worker = path.join(root, 'apps', 'worker');
      mkdirSync(worker, { recursive: true });
      writeFileSync(path.join(worker, 'package.json'), JSON.stringify({ name: 'worker', scripts: { build: 'tsc && patchstack-connect probes instrument --best-effort' } }, null, 2) + '\n');
      expect(unwireProbes(api).changed.filter((file) => file.startsWith('../site/'))).toEqual([]);
      expect(text(site, 'vite.config.ts')).toContain('patchstackProbeOriginals()');
      rmSync(worker, { recursive: true, force: true });
      runProtect(api, { probes: true });
      expect(unwireProbes(api).changed).toEqual(expect.arrayContaining(['../site/vite.config.ts']));
      expect(text(site, 'vite.config.ts')).toBe(config);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keep the plugin of an Express server with a Vite client when --remove-probes runs in another server package', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { root, api } = workspace({ build: 'vite build' });
    const web = path.join(root, 'apps', 'web');
    const viteConfig = "import { defineConfig } from 'vite';\nimport { patchstackProbeOriginals } from '@patchstack/connect/probes';\n\nexport default defineConfig({\n  plugins: [patchstackProbeOriginals()],\n});\n";
    mkdirSync(web, { recursive: true });
    writeFileSync(path.join(web, 'package.json'), JSON.stringify({ name: 'web', dependencies: { express: '5', vite: '5' }, scripts: { build: 'vite build && patchstack-connect probes instrument --best-effort', start: 'node server.js' } }, null, 2) + '\n');
    writeFileSync(path.join(web, 'vite.config.ts'), viteConfig);
    try {
      runProtect(api, { probes: true });
      unwireProbes(api);
      expect(text(web, 'vite.config.ts')).toBe(viteConfig);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lose the plugin on removal however the config was formatted since', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const esm = 'import { defineConfig } from "vite"\nimport { patchstackProbeOriginals } from "@patchstack/connect/probes"\n\nexport default defineConfig({\n  plugins: [patchstackProbeOriginals()],\n})\n';
    const cjs = 'const { defineConfig } = require("vite")\nconst { patchstackProbeOriginals } = require("@patchstack/connect/probes")\n\nmodule.exports = defineConfig({\n  plugins: [patchstackProbeOriginals()],\n})\n';
    const a = workspace({ build: 'vite build' }, { 'vite.config.mjs': esm });
    const b = workspace({ build: 'vite build' }, { 'vite.config.cjs': cjs });
    try {
      expect(unwireProbes(a.site).changed).toEqual(['vite.config.mjs']);
      expect(text(a.site, 'vite.config.mjs')).toBe('import { defineConfig } from "vite"\n\nexport default defineConfig({\n  plugins: [],\n})\n');
      expect(unwireProbes(b.site).changed).toEqual(['vite.config.cjs']);
      expect(text(b.site, 'vite.config.cjs')).toBe('const { defineConfig } = require("vite")\n\nmodule.exports = defineConfig({\n  plugins: [],\n})\n');
    } finally {
      log.mockRestore();
      rmSync(a.root, { recursive: true, force: true });
      rmSync(b.root, { recursive: true, force: true });
    }
  });

  it("keep a sibling's own Connect plugin when --remove-probes runs in the server package", () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const own = "import { patchstackProbes } from '@patchstack/connect/probes';\n\nexport default { plugins: [patchstackProbes()] };\n";
    const { root, api, site } = workspace({ build: 'vite build' }, { 'vite.config.mjs': own });
    try {
      runProtect(api, { probes: true });
      expect(unwireProbes(api).changed.filter((file) => file.startsWith('../site/'))).toEqual([]);
      expect(text(site, 'vite.config.mjs')).toBe(own);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('give another bundler its own hint, whether or not Connect loads from the package', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { root, site } = workspace({ build: 'parcel build index.html' }, {}, { parcel: '2' }, false);
    try {
      expect(wireProbes(site, 'generic').manual).toEqual([expect.stringContaining("target: 'browser'")]);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('lose the plugin on removal from the server package after their build gained a lint step', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const { root, api, site } = workspace({ build: 'vite build' }, { 'vite.config.ts': config });
    try {
      runProtect(api, { probes: true });
      expect(text(site, 'vite.config.ts')).toContain('patchstackProbeOriginals()');
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { build: 'eslint . && vite build' } }, null, 2) + '\n');
      expect(unwireProbes(api).changed).toEqual(expect.arrayContaining(['../site/vite.config.ts']));
      expect(text(site, 'vite.config.ts')).toBe(config);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('name a sibling config removal cannot edit, a defineConfig callback that returns in more than one place', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const callback = "import { defineConfig } from 'vite';\nimport { patchstackProbeOriginals } from '@patchstack/connect/probes';\n\nexport default defineConfig((env) => {\n  if (env.mode === 'test') return { plugins: [] };\n  return { plugins: [patchstackProbeOriginals()] };\n});\n";
    const { root, api, site } = workspace({ build: 'vite build' }, { 'vite.config.ts': callback });
    try {
      writeFileSync(path.join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { express: '5' }, scripts: { build: 'tsc && patchstack-connect probes instrument --best-effort' } }, null, 2) + '\n');
      const removed = unwireProbes(api);
      expect(removed.changed).toEqual(['package.json']);
      expect(removed.hint).toContain('remove patchstackProbeOriginals() from ../site/vite.config.ts by hand');
      expect(text(site, 'vite.config.ts')).toBe(callback);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('are wired by protect run inside the server package beside them', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const { root, api, site } = workspace({ build: 'vite build' }, { 'vite.config.ts': config });
    try {
      const result = runProtect(api, { probes: true });
      expect('changed' in result ? result.changed : []).toEqual(expect.arrayContaining(['../site/vite.config.ts']));
      expect(text(site, 'vite.config.ts')).toContain('plugins: [patchstackProbeOriginals()]');
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('are wired by protect at the workspace root or inside the package, beside a server package; alone they get nothing', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const { root, api, site } = workspace({ dev: 'vite', build: 'pnpm exec vite build' }, { 'vite.config.ts': config });
    try {
      const result = runProtect(root, { probes: true });
      expect('changed' in result ? result.changed : []).toEqual(expect.arrayContaining(['apps/api/package.json', 'apps/site/vite.config.ts']));
      expect(text(site, 'vite.config.ts')).toContain('plugins: [patchstackProbeOriginals()]');
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe('pnpm exec vite build');
      const again = runProtect(root, { probes: true });
      expect(('changed' in again ? again.changed : []).filter((file) => file.startsWith('apps/site/'))).toEqual([]);
      expect(unwireProbes(root).changed).toEqual(expect.arrayContaining(['apps/site/vite.config.ts']));
      expect(text(site, 'vite.config.ts')).toBe(config);

      const inside = runProtect(site, { probes: true });
      expect(inside).toMatchObject({ status: 'not-applicable', changed: ['vite.config.ts'] });
      expect(unwireProbes(site).changed).toEqual(['vite.config.ts']);

      rmSync(api, { recursive: true, force: true });
      const alone = runProtect(site, { probes: true });
      expect(alone.status).toBe('not-applicable');
      expect('changed' in alone ? alone.changed : undefined).toBeUndefined();
      expect(text(site, 'vite.config.ts')).toBe(config);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
