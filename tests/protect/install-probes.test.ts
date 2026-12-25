import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NO_COMPILER, setCompilerLoader } from '../../src/probes/transform.js';
import { runProtect } from '../../src/protect/install/index.js';
import { VITE_CONFIG_FILES, conventionalViteConfigs, instrumentingWorkspaceApps, probeChecks, removeInstrumentStep, unwireProbes, viteConfigsInUse, wireProbes } from '../../src/protect/install/probes.js';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { existsSync } from 'node:fs';

// `protect --probes`: dormant probes added to the app's build config, only when asked for.
function app(files: Record<string, string>, deps: Record<string, string> = {}, scripts?: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-probes-install-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: deps, ...(scripts ? { scripts } : {}) }, null, 2) + '\n');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
const require = createRequire(import.meta.url);
const text = (dir: string, file: string) => readFileSync(path.join(dir, file), 'utf8');

describe('protect --probes', () => {
  it('append the Vite plugin to the plugins the config already has, once', () => {
    const source = "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({\n  plugins: [react()],\n  server: { port: 3000 },\n});\n";
    const dir = app({ 'vite.config.ts': source });
    // The plugin, and the on-disk step for the dependencies the server build leaves external.
    expect(wireProbes(dir, 'tanstack-start')).toEqual({ changed: ['vite.config.ts', 'package.json'], hint: null });
    expect(JSON.parse(text(dir, 'package.json')).scripts.postinstall).toContain('probes instrument');
    expect(text(dir, 'vite.config.ts')).toBe(
      "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nimport { patchstackProbes } from '@patchstack/connect/probes';\n\nexport default defineConfig({\n  plugins: [react(), patchstackProbes()],\n  server: { port: 3000 },\n});\n",
    );
    expect(wireProbes(dir, 'tanstack-start').changed).toEqual([]);
  });

  it('add a plugins list to a config without one', () => {
    const dir = app({ 'vite.config.mjs': 'export default { server: { port: 3000 } };\n' });
    wireProbes(dir, 'react-router');
    expect(text(dir, 'vite.config.mjs')).toBe("import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()], server: { port: 3000 } };\n");
  });

  it('wrap a Next.js config, ES module or CommonJS', () => {
    const esm = app({ 'next.config.mjs': 'const config = { reactStrictMode: true };\nexport default config;\n' });
    wireProbes(esm, 'nextjs');
    expect(text(esm, 'next.config.mjs')).toBe("import { withPatchstackProbes } from '@patchstack/connect/probes';\nconst config = { reactStrictMode: true };\nexport default withPatchstackProbes(config);\n");
    const cjs = app({ 'next.config.js': "/** @type {import('next').NextConfig} */\nmodule.exports = { reactStrictMode: true };\n" });
    wireProbes(cjs, 'nextjs');
    // The @type comment stays on the statement it annotates.
    expect(text(cjs, 'next.config.js')).toBe("const { withPatchstackProbes } = require('@patchstack/connect/probes');\n/** @type {import('next').NextConfig} */\nmodule.exports = withPatchstackProbes({ reactStrictMode: true });\n");
  });

  it('leave a Next.js config function or wrapper call alone, and keep use strict first', () => {
    const fn = "module.exports = (phase, { defaultConfig }) => ({ ...defaultConfig, reactStrictMode: true });\n";
    const dir = app({ 'next.config.js': fn });
    const result = wireProbes(dir, 'nextjs');
    expect(result.changed).not.toContain('next.config.js');
    expect(result.hint).toContain('withPatchstackProbes');
    expect(text(dir, 'next.config.js')).toBe(fn);
    const call = app({ 'next.config.mjs': "import withX from 'x';\nexport default withX({});\n" });
    expect(wireProbes(call, 'nextjs').changed).not.toContain('next.config.mjs');
    const strict = app({ 'next.config.js': "'use strict';\nmodule.exports = { reactStrictMode: true };\n" });
    wireProbes(strict, 'nextjs');
    expect(text(strict, 'next.config.js')).toBe("'use strict';\nconst { withPatchstackProbes } = require('@patchstack/connect/probes');\nmodule.exports = withPatchstackProbes({ reactStrictMode: true });\n");
  });

  it('add the Nuxt module', () => {
    const dir = app({ 'nuxt.config.ts': "export default defineNuxtConfig({\n  modules: ['@nuxt/ui'],\n});\n" });
    wireProbes(dir, 'nuxt');
    expect(text(dir, 'nuxt.config.ts')).toBe("import { patchstackProbesNuxt } from '@patchstack/connect/probes';\nexport default defineNuxtConfig({\n  modules: ['@nuxt/ui', patchstackProbesNuxt()],\n});\n");
  });

  it('leave a config it cannot read alone, and say what to add', () => {
    const source = 'const base = { plugins: [] };\nexport default { ...base };\n';
    const dir = app({ 'vite.config.ts': source });
    const result = wireProbes(dir, 'tanstack-start');
    expect(result.changed).not.toContain('vite.config.ts');
    expect(result.hint).toContain('patchstackProbes()');
    expect(text(dir, 'vite.config.ts')).toBe(source);
    // A stack with nothing to add to and no framework profile says what to run.
    expect(wireProbes(dir, 'unknown-stack').hint).toContain('probes instrument');
  });

  it('also instrument on disk before the build where the Vite plugin does not reach the server code', () => {
    for (const stack of ['react-router', 'sveltekit']) {
      const dir = app({ 'vite.config.mjs': 'export default {};\n' }, {}, { build: 'vite build' });
      expect(wireProbes(dir, stack).changed, stack).toEqual(['vite.config.mjs', 'package.json']);
      expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe(`patchstack-connect probes instrument --include "profile:advisories,profile:${stack}" --best-effort && vite build`);
      unwireProbes(dir);
      expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe('vite build');
    }
  });

  it('add probes to an install made without them, leaving the guard files as they were', () => {
    const files = { 'next.config.mjs': 'const config = {};\nexport default config;\n', 'app/page.tsx': 'export default function Page() { return null; }\n' };
    const dir = app(files, { next: '16.0.0' }, { build: 'next build' });
    const first = runProtect(dir, { probes: false });
    const guardFiles = ('changed' in first ? first.changed : []).filter((f) => f !== 'package.json');
    const before = Object.fromEntries(guardFiles.map((f) => [f, text(dir, f)]));
    const again = runProtect(dir, { probes: true });
    expect('changed' in again && again.changed).toEqual(expect.arrayContaining(['next.config.mjs', 'package.json', 'instrumentation.ts']));
    for (const [file, content] of Object.entries(before)) if (file !== 'instrumentation.ts') expect(text(dir, file), file).toBe(content);
    // And once more changes nothing.
    const third = runProtect(dir, { probes: true });
    expect('changed' in third && third.changed.filter((f) => !guardFiles.includes(f))).toEqual([]);
  });

  it('change no build config when told not to', () => {
    const config = 'const config = {};\nexport default config;\n';
    const files = { 'next.config.mjs': config, 'app/page.tsx': 'export default function Page() { return null; }\n' };
    const plain = app(files, { next: '16.0.0' });
    runProtect(plain);
    expect(text(plain, 'next.config.mjs')).toBe(config);
    const asked = app(files, { next: '16.0.0' });
    const result = runProtect(asked, { probes: true });
    expect(text(asked, 'next.config.mjs')).toContain('withPatchstackProbes(config)');
    expect('changed' in result && result.changed).toContain('next.config.mjs');
  });

  it("add probes instrument to a server's build script, or to postinstall, once, and take it out again", () => {
    const built = app({}, { express: '5' }, { build: 'tsc -p .', start: 'node dist/server.js' });
    const before = text(built, 'package.json');
    expect(wireProbes(built, 'express')).toEqual({ changed: ['package.json'], hint: null });
    expect(JSON.parse(text(built, 'package.json')).scripts).toEqual({ build: 'patchstack-connect probes restore --best-effort && tsc -p . && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort', start: 'node dist/server.js' });
    expect(wireProbes(built, 'express').changed).toEqual([]);
    expect(unwireProbes(built).changed).toEqual(['package.json']);
    expect(text(built, 'package.json')).toBe(before);

    const plain = app({}, { fastify: '5' }, { start: 'node server.js' });
    wireProbes(plain, 'fastify');
    const alone = 'patchstack-connect probes instrument --include "*,profile:advisories,profile:fastify" --best-effort || echo "patchstack-connect not installed: dependencies not instrumented"';
    expect(JSON.parse(text(plain, 'package.json')).scripts.postinstall).toBe(alone);
    // An install without the command (devDependencies left out) goes on.
    expect(spawnSync('sh', ['-c', alone], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).status).toBe(0);
    expect(wireProbes(plain, 'fastify').changed).toEqual([]);
    expect(unwireProbes(plain).changed).toEqual(['package.json']);
    expect(JSON.parse(text(plain, 'package.json')).scripts.postinstall).toBeUndefined();
    // The step as earlier versions wrote it becomes the one that tolerates a missing command.
    const earlier = app({}, { fastify: '5' }, { postinstall: 'patchstack-connect probes instrument --include "*,profile:advisories,profile:fastify" --best-effort' });
    expect(wireProbes(earlier, 'fastify').changed).toEqual(['package.json']);
    expect(JSON.parse(text(earlier, 'package.json')).scripts.postinstall).toBe(alone);
    const hooked = app({}, { koa: '2' }, { postinstall: 'prisma generate' });
    wireProbes(hooked, 'generic');
    const grouped = 'prisma generate && (patchstack-connect probes instrument --include "*,profile:advisories" --best-effort || echo "patchstack-connect not installed: dependencies not instrumented")';
    expect(JSON.parse(text(hooked, 'package.json')).scripts.postinstall).toBe(grouped);
    unwireProbes(hooked);
    expect(JSON.parse(text(hooked, 'package.json')).scripts.postinstall).toBe('prisma generate');
  });

  it('keep an install without devDependencies going where the step follows the app\'s own postinstall', () => {
    const shell = (command: string) => spawnSync('sh', ['-c', command], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).status;
    const dir = app({}, { express: '4' }, { postinstall: 'true', start: 'node index.js' });
    wireProbes(dir, 'express');
    const step = JSON.parse(text(dir, 'package.json')).scripts.postinstall;
    expect(step).toBe('true && (patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort || echo "patchstack-connect not installed: dependencies not instrumented")');
    // The command is missing (`npm ci --omit=dev`): the install goes on; the app's own step failing still fails it.
    expect(shell(step)).toBe(0);
    expect(shell(step.replace(/^true/, 'false'))).not.toBe(0);
    expect(wireProbes(dir, 'express').changed).toEqual([]);

    // A chained step an earlier version wrote without the fallback, or a step written alone that the app
    // has since chained its own step in front of, becomes the grouped one.
    const bare = 'patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort';
    for (const earlier of [`true && ${bare}`, `true && ${bare} || echo "patchstack-connect not installed: dependencies not instrumented"`]) {
      const old = app({}, { express: '4' }, { postinstall: earlier });
      expect(wireProbes(old, 'express').changed).toEqual(['package.json']);
      expect(JSON.parse(text(old, 'package.json')).scripts.postinstall).toBe(step);
      expect(unwireProbes(old).changed).toEqual(['package.json']);
      expect(JSON.parse(text(old, 'package.json')).scripts.postinstall).toBe('true');
    }
  });

  it('report package.json as changed where probes are added beside the generic guard', () => {
    const dir = app({ 'server.js': 'console.log(1);\n' }, { koa: '2' }, { start: 'node server.js' });
    const result = runProtect(dir, { probes: true });
    expect(JSON.parse(text(dir, 'package.json')).scripts.postinstall ?? '').toContain('patchstack-connect probes instrument');
    expect(result).toMatchObject({ status: 'scaffolded', adapter: 'generic' });
    expect('changed' in result && result.changed).toContain('package.json');
  });


  it('instrument a wrangler Worker after install, which every wrangler deploy and dev run bundles from', () => {
    const step = 'patchstack-connect probes instrument --include "profile:advisories,profile:hono" --best-effort || echo "patchstack-connect not installed: dependencies not instrumented"';
    const worker = app({ 'wrangler.toml': 'name = "app"\n' }, { hono: '4' }, { build: 'wrangler deploy --dry-run --outdir dist', deploy: 'wrangler deploy' });
    expect(wireProbes(worker, 'generic').changed).toEqual(['package.json']);
    expect(JSON.parse(text(worker, 'package.json')).scripts).toEqual({ build: 'wrangler deploy --dry-run --outdir dist', deploy: 'wrangler deploy', postinstall: step });
    expect(wireProbes(worker, 'generic').changed).toEqual([]);
    // The step an earlier version put around the build moves after install.
    const earlier = app({ 'wrangler.jsonc': '{}' }, { hono: '4' }, { build: 'patchstack-connect probes restore --best-effort && wrangler deploy --dry-run && patchstack-connect probes instrument --include "profile:advisories,profile:hono" --best-effort' });
    expect(wireProbes(earlier, 'generic').changed).toEqual(['package.json']);
    expect(JSON.parse(text(earlier, 'package.json')).scripts).toEqual({ build: 'wrangler deploy --dry-run', postinstall: step });
    expect(unwireProbes(earlier).changed).toEqual(['package.json']);
    expect(JSON.parse(text(earlier, 'package.json')).scripts).toEqual({ build: 'wrangler deploy --dry-run' });
    // A client bundle in the build would read what an install instrumented: the step stays after the build.
    const assets = app({ 'wrangler.toml': 'name = "app"\n' }, { hono: '4' }, { build: 'vite build && wrangler deploy --dry-run' });
    wireProbes(assets, 'generic');
    expect(JSON.parse(text(assets, 'package.json')).scripts.postinstall).toBeUndefined();
  });

  it('put the originals back before a build that a post-build step instruments after, once, and take both out', () => {
    const dir = app({ 'server.mjs': "import express from 'express';\nexpress().listen(3000);\n" }, { express: '5', vite: '7' }, { build: 'vite build' });
    const before = text(dir, 'package.json');
    expect(wireProbes(dir, 'generic').changed).toEqual(['package.json']);
    expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe('patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort');
    expect(wireProbes(dir, 'generic').changed).toEqual([]);
    expect(unwireProbes(dir).changed).toEqual(['package.json']);
    expect(text(dir, 'package.json')).toBe(before);
    // A step an earlier version put after the build gets the restore on a re-run.
    const earlier = app({}, { express: '5' }, { build: 'vite build && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort' });
    expect(wireProbes(earlier, 'express').changed).toEqual(['package.json']);
    expect(JSON.parse(text(earlier, 'package.json')).scripts.build).toBe('patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort');
    expect(wireProbes(earlier, 'express').changed).toEqual([]);
    // A restore kept for a step written by hand stays with it.
    const own = app({}, { express: '5' }, { build: 'patchstack-connect probes restore && vite build && patchstack-connect probes instrument --include "lodash"' });
    expect(unwireProbes(own).changed).toEqual([]);
    // A restore written by hand, however it is spelt, is not doubled; one through npx stays after --remove-probes.
    for (const restore of ['patchstack-connect probes restore', 'npx @patchstack/connect probes restore', 'npx @patchstack/connect probes restore --best-effort']) {
      const hand = app({}, { express: '5' }, { build: `${restore} && vite build && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort` });
      expect(wireProbes(hand, 'express').changed, restore).toEqual([]);
      unwireProbes(hand);
      expect(JSON.parse(text(hand, 'package.json')).scripts.build).toBe(restore.startsWith('npx') ? `${restore} && vite build` : 'vite build');
    }
    // Before the build, where the Connect plugin puts the originals back, no restore is added.
    const plugin = app({ 'vite.config.ts': 'export default {};\n' }, {}, { build: 'vite build' });
    wireProbes(plugin, 'react-router');
    expect(JSON.parse(text(plugin, 'package.json')).scripts.build).toBe('patchstack-connect probes instrument --include "profile:advisories,profile:react-router" --best-effort && vite build');
  });

  it('add no probes where the build runs a client bundler and nothing points at a server, and say so', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const spa = app({ 'index.html': '<script type="module" src="/src/main.ts"></script>\n', 'src/main.ts': 'document.title = "x";\n' }, { vite: '5', react: '18' }, { build: 'vite build' });
      const result = wireProbes(spa, 'generic');
      expect(result.changed).toEqual([]);
      expect(result.hint).toContain('no server code was found');
      // The generic guard is scaffolded there: only the post-build step is left out.
      expect(result.hint).toContain('only the post-build `probes instrument` step was skipped; the guard is in place');
      expect(result.hint).not.toContain('probes and the guard need a server');
      expect(result.hint).toContain('widget and dependency scanning still apply');
      expect(JSON.parse(text(spa, 'package.json')).scripts.build).toBe('vite build');
      // The step an earlier version added there is taken out, with its restore.
      writeFileSync(path.join(spa, 'package.json'), JSON.stringify({ name: 'app', dependencies: { vite: '5' }, scripts: { build: 'vite build && patchstack-connect probes instrument --include "*,profile:advisories" --best-effort' } }, null, 2) + '\n');
      // What it instrumented in node_modules is put back too, or the next client build would bundle it.
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      mkdirSync(path.join(spa, 'node_modules', 'lib'), { recursive: true });
      writeFileSync(path.join(spa, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
      writeFileSync(path.join(spa, 'node_modules', 'lib', 'index.js'), lib);
      expect(instrumentOnDisk(spa, { include: ['lib'] }).instrumented).toBe(1);
      expect(wireProbes(spa, 'generic').changed).toEqual(['package.json']);
      expect(JSON.parse(text(spa, 'package.json')).scripts.build).toBe('vite build');
      expect(text(spa, 'node_modules/lib/index.js')).toBe(lib);
      // Anything that points at a server keeps the step: a server dependency, an entry that serves, a functions folder.
      for (const [files, deps] of [
        [{}, { vite: '5', hono: '4' }],
        [{ 'server.js': "require('http').createServer(() => {}).listen(3000);\n" }, { vite: '5' }],
        [{ 'api/hello.ts': 'export default function handler() {}\n' }, { vite: '5' }],
        [{}, { vite: '5', wrangler: '4' }],
      ] as Array<[Record<string, string>, Record<string, string>]>) {
        const dir = app(files, deps, { build: 'vite build' });
        expect(wireProbes(dir, 'generic').changed, JSON.stringify({ files, deps })).toEqual(['package.json']);
      }
      // A build without a client bundler is not this case.
      const plain = app({}, { vite: '5' }, { build: 'tsc' });
      expect(wireProbes(plain, 'generic').changed).toEqual(['package.json']);
    } finally {
      log.mockRestore();
    }
  });

  it("take out a client bundle's step from a workspace package and put back the root's node_modules, where its dependencies are hoisted", () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-install-ws-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const spa = path.join(root, 'apps', 'web');
      mkdirSync(path.join(spa, 'src'), { recursive: true });
      writeFileSync(path.join(spa, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(spa, 'src', 'main.ts'), 'document.title = "x";\n');
      writeFileSync(path.join(spa, 'package.json'), JSON.stringify({ name: 'web', dependencies: { vite: '5', lib: '1.0.0' }, scripts: { build: 'vite build && patchstack-connect probes instrument --include "*,profile:advisories" --best-effort' } }, null, 2) + '\n');
      // Every dependency is hoisted to the root's node_modules: the package has none of its own.
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      mkdirSync(path.join(root, 'node_modules', 'lib'), { recursive: true });
      writeFileSync(path.join(root, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
      writeFileSync(path.join(root, 'node_modules', 'lib', 'index.js'), lib);
      expect(instrumentOnDisk(root, { include: ['lib'] }).instrumented).toBe(1);
      expect(wireProbes(spa, 'generic').changed).toEqual(['package.json', 'vite.config.mjs']);
      // Its own step goes; as a workspace package, its build puts the originals back before it runs.
      expect(JSON.parse(text(spa, 'package.json')).scripts.build).toBe('patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --siblings --best-effort');
      expect(text(root, 'node_modules/lib/index.js')).toBe(lib);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A Node server that no sign names (its own entry under server/, a start script that runs it): no step is
  // added, and one already there is kept, brought up to date with its restore.
  it('keep a probes step where the build runs a client bundler and a server no sign names may run', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const step = 'patchstack-connect probes instrument --include "*,profile:advisories,profile:realtime" --best-effort';
      const files = { 'index.html': '<script type="module" src="/src/main.ts"></script>\n', 'src/main.ts': 'document.title = "x";\n', 'server/main.ts': "import http from 'node:http';\nhttp.createServer((q, s) => s.end('x')).listen(3000);\n" };
      const node = app(files, { vite: '5', ws: '8' }, { build: `vite build && tsc -p server && ${step}`, start: 'node dist/server/main.js' });
      expect(wireProbes(node, 'generic').changed).toEqual(['package.json']);
      expect(JSON.parse(text(node, 'package.json')).scripts.build).toBe(`patchstack-connect probes restore --best-effort && vite build && tsc -p server && ${step}`);
      const fresh = app(files, { vite: '5', ws: '8' }, { build: 'vite build && tsc -p server', start: 'node dist/server/main.js' });
      const unsure = wireProbes(fresh, 'generic');
      expect(unsure.changed).toEqual([]);
      expect(unsure.hint).toContain('do not rule a server out');
      expect(JSON.parse(text(fresh, 'package.json')).scripts.build).toBe('vite build && tsc -p server');
    } finally {
      log.mockRestore();
    }
  });

  it('wire nothing in a client bundle whose only server code is in edge functions deployed apart on Deno', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const files = {
        'index.html': '<div id="root"></div><script type="module" src="/src/main.tsx"></script>\n',
        'src/main.tsx': 'import { createRoot } from "react-dom/client";\ncreateRoot(document.getElementById("root")!).render(null);\n',
        'vite.config.ts': 'export default {};\n',
        'supabase/functions/parse/index.ts': 'Deno.serve(async (req) => new Response(await req.text()));\n',
        'supabase/functions/_shared/cors.ts': 'export const cors = {};\n',
      };
      const scripts = { dev: 'vite', build: 'vite build', 'build:dev': 'vite build --mode development', lint: 'eslint .', preview: 'vite preview' };
      const dir = app(files, { vite: '5', react: '18', 'react-dom': '18', '@supabase/supabase-js': '2' }, scripts);
      const result = runProtect(dir, { probes: true });
      expect(result).toMatchObject({ status: 'not-applicable', separate: ['supabase/functions'] });
      expect(result.status === 'not-applicable' && result.reason).toContain('No server code was found');
      expect(existsSync(path.join(dir, 'src', 'patchstack'))).toBe(false);
      expect(JSON.parse(text(dir, 'package.json')).scripts).toEqual(scripts);
      // A start script that runs a server of its own is not a client-only build: the usual scaffold.
      const served = app(files, { vite: '5', react: '18' }, { ...scripts, start: 'node server.js' });
      expect(runProtect(served, { probes: true }).status).toBe('scaffolded');
    } finally {
      log.mockRestore();
    }
  });

  it('take out an earlier step and its changes from a client bundle whose only server code runs on Deno', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const files = {
        'index.html': '<div id="root"></div><script type="module" src="/src/main.tsx"></script>\n',
        'src/main.tsx': 'import { createRoot } from "react-dom/client";\ncreateRoot(document.getElementById("root")!).render(null);\n',
        'vite.config.ts': 'export default {};\n',
        'supabase/functions/parse/index.ts': 'Deno.serve(async (req) => new Response(await req.text()));\n',
      };
      const lib = 'exports.parse = function parse(s) { return String(s).split(","); };\n';
      const missing = ' || echo "patchstack-connect not installed: dependencies not instrumented"';
      // Every form an installer wrote after install: alone, with its fallback, and grouped in a chain.
      for (const postinstall of [
        'patchstack-connect probes instrument --include "*,profile:advisories" --best-effort',
        `patchstack-connect probes instrument --include "*,profile:advisories" --best-effort${missing}`,
        `tsc -b && (patchstack-connect probes instrument --include "*,profile:advisories" --best-effort${missing})`,
      ]) {
        const dir = app(files, { vite: '5', react: '18', 'react-dom': '18', '@supabase/supabase-js': '2' }, { dev: 'vite', build: 'vite build', postinstall });
        mkdirSync(path.join(dir, 'node_modules', 'lib'), { recursive: true });
        writeFileSync(path.join(dir, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0' }));
        writeFileSync(path.join(dir, 'node_modules', 'lib', 'index.js'), lib);
        expect(instrumentOnDisk(dir, { include: ['lib'] }).instrumented).toBe(1);
        expect(text(dir, 'node_modules/lib/index.js')).not.toBe(lib);
        const result = runProtect(dir, { probes: true });
        expect(result, postinstall).toMatchObject({ status: 'not-applicable', separate: ['supabase/functions'] });
        // Nothing scaffolded, the step gone, and the files it changed back as they were: the browser bundle
        // the next build makes carries no probes.
        expect(existsSync(path.join(dir, 'src', 'patchstack'))).toBe(false);
        const scripts = JSON.parse(text(dir, 'package.json')).scripts;
        expect(scripts.postinstall === undefined || !scripts.postinstall.includes('probes instrument'), postinstall).toBe(true);
        expect(text(dir, 'node_modules/lib/index.js')).toBe(lib);
      }
    } finally {
      log.mockRestore();
    }
  });

  it('keep a next.config @type comment next to the config it annotates', () => {
    const config = "/** @type {import('next').NextConfig} */\nconst nextConfig = { reactStrictMode: true };\nexport default nextConfig;\n";
    const dir = app({ ...guard, 'next.config.mjs': config }, { next: '16.0.0' }, { build: 'next build' });
    wireProbes(dir, 'nextjs');
    expect(text(dir, 'next.config.mjs')).toMatch(/^import \{ withPatchstackProbes \} from '@patchstack\/connect\/probes';\n\/\*\* @type \{import\('next'\)\.NextConfig\} \*\/\nconst nextConfig/);
    unwireProbes(dir);
    expect(text(dir, 'next.config.mjs')).toBe(config);
  });

  it('say in protect --check whether the build adds probes and whether node_modules carries them', () => {
    const bare = app({}, { express: '4' }, { start: 'node server.js' });
    // A project that never set probes up is told they are optional, and how to add them: nothing fails.
    const notSetUp = probeChecks(bare, false);
    expect(notSetUp.map((c) => [c.label, c.ok, c.info])).toEqual([['dormant probes are optional and not set up', true, true]]);
    expect(notSetUp[0].hint).toMatch(/npx @patchstack\/connect protect/);
    // Set up on disk only: what the install still has to do is said.
    expect(probeChecks(bare, true).map((c) => [c.label, c.ok])).toEqual([
      ['the build or install adds dormant probes', false],
      ['node_modules carries probes now', true],
      ['a TypeScript compiler the probe transform can use', true],
    ]);
    wireProbes(bare, 'express');
    expect(probeChecks(bare, true).every((c) => c.ok && c.group === 'probes')).toBe(true);
    const vite = app({ 'vite.config.ts': "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n" }, { vite: '6' });
    // A build plugin in the config adds probes at the next build: before one has run, nothing carries them.
    const before = probeChecks(vite, false).find((c) => c.label === 'node_modules carries probes now')!;
    expect([before.ok, before.optional]).toEqual([false, true]);
    expect(before.hint).toMatch(/^not yet: the next build adds them/);
    // Once a build with the plugin has written its probe map beside the output, they are there.
    mkdirSync(path.join(vite, 'dist', 'server'), { recursive: true });
    writeFileSync(path.join(vite, 'dist', 'server', 'patchstack-probes.json'), '{}');
    expect(probeChecks(vite, false).every((c) => c.ok)).toBe(true);
    // A Next.js build under Turbopack leaves it in .next/server/chunks.
    const next = app({ 'next.config.mjs': "import { withPatchstackProbes } from '@patchstack/connect/probes';\nexport default withPatchstackProbes({});\n" }, { next: '15.0.0' });
    expect(probeChecks(next, false).find((c) => c.label === 'node_modules carries probes now')!.ok).toBe(false);
    mkdirSync(path.join(next, '.next', 'server', 'chunks'), { recursive: true });
    writeFileSync(path.join(next, '.next', 'server', 'chunks', 'patchstack-probes.json'), '{}');
    expect(probeChecks(next, false).find((c) => c.label === 'node_modules carries probes now')!.ok).toBe(true);
    // Without a usable TypeScript compiler the line fails and says why.
    setCompilerLoader(() => ({ version: '7.0.2' }));
    try {
      const missing = probeChecks(vite, false).find((c) => c.label === 'a TypeScript compiler the probe transform can use')!;
      expect(missing.ok).toBe(false);
      expect(missing.hint).toBe(NO_COMPILER);
    } finally {
      setCompilerLoader(null);
    }
  });

  it('say that Connect as a devDependency is left out of a production install', () => {
    const dir = app({}, { express: '4' }, { start: 'node server.js' });
    const pkg = JSON.parse(text(dir, 'package.json'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, devDependencies: { '@patchstack/connect': '^0.6.0' } }, null, 2) + '\n');
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.join(' ')));
    try {
      wireProbes(dir, 'express');
    } finally {
      spy.mockRestore();
    }
    expect(logs.join('\n')).toMatch(/@patchstack\/connect is a devDependency.*Move it to dependencies/);
  });

  it('add probes where the guard is left for the plan to finish, as with several server files', () => {
    const server = "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('ok'));\napp.listen(3000);\n";
    const dir = app({ 'server.js': server, 'server-seamonly.js': server, 'server-textfirst.js': server }, { express: '4' }, { start: 'node server.js' });
    const result = runProtect(dir, { probes: true });
    expect(JSON.parse(text(dir, 'package.json')).scripts.postinstall ?? '').toContain('patchstack-connect probes instrument');
    if (result.status !== 'wired') expect('changed' in result && result.changed).toContain('package.json');
  });

  it('take the framework profile the stack needs, and the realtime profile where the app serves WebSockets', () => {
    const include = (stack: string, deps: Record<string, string>) => {
      const dir = app({}, deps, { build: 'tsc' });
      wireProbes(dir, stack);
      return /--include "([^"]*)"/.exec(JSON.parse(text(dir, 'package.json')).scripts.build)?.[1];
    };
    expect(include('astro', { astro: '5' })).toBe('profile:advisories,profile:astro');
    expect(include('nestjs', { '@nestjs/core': '11' })).toBe('*,profile:advisories,profile:express');
    expect(include('nestjs', { '@nestjs/core': '11', '@nestjs/platform-fastify': '11' })).toBe('*,profile:advisories,profile:fastify');
    expect(include('generic', { koa: '2' })).toBe('*,profile:advisories');
    expect(include('express', { express: '5', 'socket.io': '4' })).toBe('*,profile:advisories,profile:express,profile:realtime');
    // A Vite stack with no framework profile gets the instrument step only for a realtime server.
    const vite = app({ 'vite.config.ts': 'export default {};\n' }, { ws: '8' }, { build: 'vite build' });
    expect(wireProbes(vite, 'tanstack-start').changed).toEqual(['vite.config.ts', 'package.json']);
    expect(JSON.parse(text(vite, 'package.json')).scripts.build).toBe('patchstack-connect probes instrument --include "profile:advisories,profile:realtime" --best-effort && vite build');
  });

  it('instrument every production dependency on a Node server, and only the curated set where the server may run on an edge runtime', () => {
    const include = (stack: string, deps: Record<string, string>, files: Record<string, string> = {}) => {
      const dir = app({ 'vite.config.ts': 'export default {};\n', ...files }, deps, { build: 'vite build' });
      wireProbes(dir, stack);
      return /--include "([^"]*)"/.exec(JSON.parse(text(dir, 'package.json')).scripts.build)?.[1];
    };
    expect(include('sveltekit', { '@sveltejs/adapter-node': '5' })).toBe('*,profile:advisories,profile:sveltekit');
    expect(include('sveltekit', { '@sveltejs/adapter-cloudflare': '7' })).toBe('profile:advisories,profile:sveltekit');
    expect(include('react-router', { '@react-router/node': '7', '@react-router/serve': '7' })).toBe('*,profile:advisories,profile:react-router');
    expect(include('react-router', { '@react-router/node': '7', '@cloudflare/vite-plugin': '1' })).toBe('profile:advisories,profile:react-router');
    expect(include('astro', { astro: '5', '@astrojs/node': '9' })).toBe('*,profile:advisories,profile:astro');
    expect(include('express', { express: '5' })).toBe('*,profile:advisories,profile:express');
    expect(include('generic', { hono: '4' }, { 'wrangler.toml': 'name = "app"\n' })).toBe('profile:advisories,profile:hono');
    // Hono runs anywhere; on Node only with its Node server.
    expect(include('generic', { hono: '4' })).toBe('profile:advisories,profile:hono');
    expect(include('generic', { hono: '4', '@hono/node-server': '1' })).toBe('*,profile:advisories,profile:hono');
    expect(include('astro', { astro: '5', '@astrojs/node': '9', '@astrojs/netlify': '6' })).toBe('profile:advisories,profile:astro');
  });

  it('give Next.js the packages its config keeps out of the server build', () => {
    const config = "export default {\n  serverExternalPackages: ['@acme/db', 'pino', process.env.X],\n  experimental: { serverComponentsExternalPackages: ['knex'] },\n};\n";
    const dir = app({ ...guard, 'next.config.mjs': config }, { next: '16.0.0' }, { build: 'next build' });
    wireProbes(dir, 'nextjs');
    const build = JSON.parse(text(dir, 'package.json')).scripts.build;
    expect(build).toBe('patchstack-connect probes instrument --include "profile:advisories,profile:nextjs,profile:next-externals,@acme/db,knex,pino" --best-effort && next build');
    unwireProbes(dir);
    expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe('next build');
  });

  it('bring a step an earlier version wrote up to today\'s include, and keep one changed by hand', () => {
    const earlier = app({}, { express: '4' }, { build: 'tsc && patchstack-connect probes instrument --include "profile:advisories,profile:express" --best-effort', start: 'node dist/server.js' });
    expect(wireProbes(earlier, 'express').changed).toEqual(['package.json']);
    expect(JSON.parse(text(earlier, 'package.json')).scripts.build).toBe('patchstack-connect probes restore --best-effort && tsc && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort');
    expect(wireProbes(earlier, 'express').changed).toEqual([]);
    // This version's own step follows the app: an edge deploy target added later narrows it.
    writeFileSync(path.join(earlier, 'wrangler.toml'), 'name = "app"\n');
    expect(wireProbes(earlier, 'express').changed).toEqual(['package.json']);
    expect(JSON.parse(text(earlier, 'package.json')).scripts.build).toBe('patchstack-connect probes restore --best-effort && tsc && patchstack-connect probes instrument --include "profile:advisories,profile:express" --best-effort');
    // A legacy upper-case package name from a Next.js config is still the installer's own step to remove.
    const next = app({ 'next.config.mjs': "export default { serverExternalPackages: ['JSONStream'] };\n" }, { next: '16.0.0' }, { build: 'next build' });
    wireProbes(next, 'nextjs');
    expect(JSON.parse(text(next, 'package.json')).scripts.build).toContain(',JSONStream" --best-effort && next build');
    unwireProbes(next);
    expect(JSON.parse(text(next, 'package.json')).scripts.build).toBe('next build');
    for (const own of ['tsc && patchstack-connect probes instrument --include "qs,lodash"', 'tsc && patchstack-connect probes instrument --include "profile:advisories,profile:express,lodash" --best-effort']) {
      const edited = app({}, { express: '4' }, { build: own });
      // Kept as written, with the originals put back before the build it runs after.
      expect(wireProbes(edited, 'express').changed).toEqual(['package.json']);
      expect(JSON.parse(text(edited, 'package.json')).scripts.build).toBe(`patchstack-connect probes restore --best-effort && ${own}`);
      expect(wireProbes(edited, 'express').changed).toEqual([]);
    }
  });

  it('take the step out wherever setup put it in the chain, and the Vite plugin and Nuxt module with it', async () => {
    const { wireBuildScripts } = await import('../../src/setup.js');
    for (const manager of ['npm', 'pnpm'] as const) {
      const dir = app({ 'vite.config.ts': "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [react()],\n});\n" }, {}, { build: 'vite build' });
      const config = text(dir, 'vite.config.ts');
      wireProbes(dir, 'react-router');
      wireBuildScripts(dir, manager);
      const wired = JSON.parse(text(dir, 'package.json')).scripts;
      unwireProbes(dir);
      const after = JSON.parse(text(dir, 'package.json')).scripts;
      expect(JSON.stringify(after), manager).not.toContain('probes instrument');
      // Only the step is gone: setup's own steps stay where setup put them.
      expect(after.build, manager).toBe(wired.build.split(' && ').filter((p: string) => !p.includes('probes instrument')).join(' && '));
      expect(text(dir, 'vite.config.ts'), manager).toBe(config);
      // npm: a build that is the bundler alone keeps its lifecycle hooks, not a chain of setup's steps.
      if (manager === 'npm') expect(wired.build).toBe('patchstack-connect probes instrument --include "profile:advisories,profile:react-router" --best-effort && vite build');
    }
    const nuxt = app({ 'nuxt.config.ts': 'export default defineNuxtConfig({});\n' });
    const before = text(nuxt, 'nuxt.config.ts');
    wireProbes(nuxt, 'nuxt');
    expect(text(nuxt, 'nuxt.config.ts')).toContain('patchstackProbesNuxt()');
    expect(unwireProbes(nuxt).changed).toEqual(['nuxt.config.ts']);
    expect(text(nuxt, 'nuxt.config.ts')).toBe(before);
  });

  it('take the plugin out of a config a formatter rewrote, and leave any other use of it alone', () => {
    const formatted = "import { defineConfig } from 'vite';\nimport { patchstackProbes } from '@patchstack/connect/probes';\n\nexport default defineConfig({\n  plugins: [\n    patchstackProbes(),\n    react(),\n  ],\n});\n";
    const dir = app({ 'vite.config.ts': formatted });
    unwireProbes(dir);
    expect(text(dir, 'vite.config.ts')).toBe("import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [\n    react(),\n  ],\n});\n");
    const own = "import { patchstackProbes } from '@patchstack/connect/probes';\nconst p = patchstackProbes();\nexport default { plugins: [p] };\n";
    const other = app({ 'vite.config.ts': own });
    expect(unwireProbes(other).hint).toContain('vite.config.ts');
    expect(text(other, 'vite.config.ts')).toBe(own);
  });

  it('take probes out of every workspace app from the root', () => {
    const root = app({ 'apps/web/package.json': JSON.stringify({ name: 'web', dependencies: { express: '5' }, scripts: { build: 'tsc' } }) });
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
    wireProbes(path.join(root, 'apps', 'web'), 'express');
    expect(text(root, 'apps/web/package.json')).toContain('probes instrument');
    expect(unwireProbes(root).changed).toEqual(['apps/web/package.json']);
    expect(text(root, 'apps/web/package.json')).not.toContain('probes instrument');
  });

  it('take out what earlier versions wrote', () => {
    for (const command of ['patchstack-connect probes instrument', 'patchstack-connect probes instrument --include "*,profile:nextjs" --best-effort']) {
      const dir = app({}, {}, { build: `${command} && next build` });
      unwireProbes(dir);
      expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe('next build');
    }
  });

  it('leave scripts it cannot extend alone, and say what to run', () => {
    const odd = app({}, {}, { build: '' });
    const result = wireProbes(odd, 'nestjs');
    expect(result.changed).toEqual([]);
    expect(result.hint).toContain('patchstack-connect probes instrument');
  });

  const guard = { 'patchstack.next.ts': 'export async function getPatchstackProtection() { return null; }\n' };

  it('give Next.js the wrapper, the instrument step with its profile, and the instrumentation hook', () => {
    const dir = app({ ...guard, 'next.config.mjs': 'export default { reactStrictMode: true };\n' }, { next: '16.0.0' }, { build: 'next build', start: 'next start' });
    const result = wireProbes(dir, 'nextjs');
    expect(result).toEqual({ changed: ['next.config.mjs', 'package.json', 'instrumentation.ts'], hint: null });
    expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe('patchstack-connect probes instrument --include "profile:advisories,profile:nextjs,profile:next-externals" --best-effort && next build');
    const hook = text(dir, 'instrumentation.ts');
    expect(hook).toContain('export async function register() {');
    expect(hook).toContain('process.env.NEXT_RUNTIME === "nodejs"');
    expect(hook).toContain('(await import("@patchstack/connect/probes/next-server")).installNodeServerSeam();');
    expect(hook).toContain('void (await import("./patchstack.next")).getPatchstackProtection().catch(() => {});');
    expect(hook).toContain('} catch (error) {');
    expect(wireProbes(dir, 'nextjs').changed).toEqual([]);
    expect(unwireProbes(dir).changed).toEqual(['package.json', 'instrumentation.ts', 'next.config.mjs']);
    expect(existsSync(path.join(dir, 'instrumentation.ts'))).toBe(false);
    expect(text(dir, 'next.config.mjs')).toBe('export default { reactStrictMode: true };\n');
    expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe('next build');
  });

  it('put the step after a Turbopack build before Next.js 16, move one written before it, and flag one kept there', () => {
    const include = 'patchstack-connect probes instrument --include "profile:advisories,profile:nextjs,profile:next-externals" --best-effort';
    const dir = app({ ...guard, 'next.config.mjs': 'export default {};\n' }, { next: '15.5.9' }, { build: 'next build --turbopack', start: 'next start' });
    wireProbes(dir, 'nextjs');
    expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe(`patchstack-connect probes restore --best-effort && next build --turbopack && ${include}`);
    expect(probeChecks(dir, true).filter((c) => !c.ok)).toEqual([]);
    // A step an earlier run put before the build moves after it, with the restore before the build.
    const earlier = app({ ...guard, 'next.config.mjs': 'export default {};\n' }, { next: '15.5.9' }, { build: `${include} && next build --turbopack` });
    expect(probeChecks(earlier, true).map((c) => [c.label, c.ok])).toContainEqual(['the browser build reads the original files', false]);
    wireProbes(earlier, 'nextjs');
    expect(JSON.parse(text(earlier, 'package.json')).scripts.build).toBe(`patchstack-connect probes restore --best-effort && next build --turbopack && ${include}`);
    // Next.js 16 gives the browser the originals itself: the step stays before the build.
    const sixteen = app({ ...guard, 'next.config.mjs': 'export default {};\n' }, { next: '16.0.0' }, { build: 'next build --turbopack' });
    wireProbes(sixteen, 'nextjs');
    expect(JSON.parse(text(sixteen, 'package.json')).scripts.build).toBe(`${include} && next build --turbopack`);
    // So does a Next.js 15 whose rules nest the built-in conditions, through the wrapper's rules.
    const nested = app({
      ...guard,
      'next.config.mjs': 'export default {};\n',
      'node_modules/next/package.json': JSON.stringify({ name: 'next', version: '15.5.9' }),
      'node_modules/next/dist/server/config-schema.js': "_zod.z.literal('foreign'), _zod.z.literal('edge-light')\nturbopack: zTurbopackConfig.optional(),\n",
    }, { next: '15.5.9' }, { build: 'next build --turbopack' });
    wireProbes(nested, 'nextjs');
    expect(JSON.parse(text(nested, 'package.json')).scripts.build).toBe(`${include} && next build --turbopack`);
    expect(probeChecks(nested, true).filter((c) => !c.ok && !c.optional)).toEqual([]);
  });

  it("flag a Yarn Plug'n'Play install and a Next.js 14 config without the instrumentation hook in protect --check", () => {
    // A start script the installer cannot give the load-time hooks: nothing is written, and the check says how.
    const pnp = app({ '.pnp.cjs': '' }, { express: '4' }, { start: 'tsx server.ts' });
    expect(wireProbes(pnp, 'express').hint).toContain("Plug'n'Play");
    expect(probeChecks(pnp, false).map((c) => c.hint)).toEqual([expect.stringContaining('--import @patchstack/connect/probes/register')]);
    // A step an earlier version wrote changes nothing in the archives.
    writeFileSync(path.join(pnp, 'package.json'), JSON.stringify({ name: 'app', dependencies: { express: '4' }, scripts: { start: 'tsx server.ts', postinstall: 'patchstack-connect probes instrument --best-effort' } }));
    const failing = probeChecks(pnp, false).filter((c) => !c.ok && !c.optional);
    expect(failing.map((c) => c.label)).toEqual(['the build or install adds dormant probes']);
    expect(failing[0]!.hint).toContain("Plug'n'Play");
    const fourteen = app({ 'next.config.mjs': "import { withPatchstackProbes } from '@patchstack/connect/probes';\nexport default withPatchstackProbes({});\n" }, { next: '14.2.35' }, { build: 'next build' });
    expect(probeChecks(fourteen, true).map((c) => [c.label, c.ok])).toContainEqual(['Next.js runs instrumentation.ts from the first request', false]);
    writeFileSync(path.join(fourteen, 'next.config.mjs'), "import { withPatchstackProbes } from '@patchstack/connect/probes';\nexport default withPatchstackProbes({ experimental: { instrumentationHook: true } });\n");
    expect(probeChecks(fourteen, true).every((c) => c.ok || c.optional)).toBe(true);
  });

  it("start a Node server under Yarn Plug'n'Play with the load-time hooks, and take them out again", () => {
    const pnp = app({ '.pnp.cjs': '' }, { express: '4' }, { start: 'node --enable-source-maps server.js' });
    expect(wireProbes(pnp, 'express').changed).toEqual(['package.json']);
    const scripts = JSON.parse(text(pnp, 'package.json')).scripts;
    // No step that could not change the archives; the hooks instrument as Node reads them.
    expect(scripts).toEqual({ start: 'node --import @patchstack/connect/probes/register --enable-source-maps server.js' });
    expect(probeChecks(pnp, false).every((c) => c.ok || c.optional)).toBe(true);
    // Running it again changes nothing.
    expect(wireProbes(pnp, 'express').changed).toEqual([]);
    expect(unwireProbes(pnp).changed).toEqual(['package.json']);
    expect(JSON.parse(text(pnp, 'package.json')).scripts.start).toBe('node --enable-source-maps server.js');
    // A start script that chains commands, or a server that may run on an edge runtime, is told how.
    const chained = app({ '.pnp.cjs': '' }, { express: '4' }, { start: 'node migrate.js && node server.js' });
    expect(wireProbes(chained, 'express').hint).toContain('--import @patchstack/connect/probes/register');
    expect(JSON.parse(text(chained, 'package.json')).scripts).toEqual({ start: 'node migrate.js && node server.js' });
    const edge = app({ '.pnp.cjs': '', 'wrangler.toml': '' }, { hono: '4' }, { start: 'node server.js' });
    expect(wireProbes(edge, 'generic').hint).toContain("Plug'n'Play");
    // A workspace package under a Plug'n'Play root counts too.
    const root = app({ '.pnp.cjs': '', 'apps/api/package.json': JSON.stringify({ name: 'api', dependencies: { fastify: '5' }, scripts: { start: 'node index.js' } }) });
    wireProbes(path.join(root, 'apps/api'), 'fastify');
    expect(JSON.parse(text(root, 'apps/api/package.json')).scripts.start).toBe('node --import @patchstack/connect/probes/register index.js');
  });

  it('instrument a Deno project before its start task, and take the step out again', () => {
    const deno = (config: object, files: Record<string, string> = {}) => {
      const dir = app(files);
      rmSync(path.join(dir, 'package.json'));
      writeFileSync(path.join(dir, 'deno.json'), JSON.stringify(config, null, 2) + '\n');
      return dir;
    };
    // Pinned to the Connect version the app has installed, so a start never runs a newer release.
    const installed = (dir: string, version: string) => {
      mkdirSync(path.join(dir, 'node_modules', '@patchstack', 'connect'), { recursive: true });
      writeFileSync(path.join(dir, 'node_modules', '@patchstack', 'connect', 'package.json'), JSON.stringify({ name: '@patchstack/connect', version }));
    };
    const step = 'deno run -A npm:@patchstack/connect@9.8.7 probes instrument --best-effort';
    const dir = deno({ nodeModulesDir: 'auto', tasks: { start: 'deno run -A main.ts' } });
    installed(dir, '9.8.7');
    expect(wireProbes(dir, 'generic').changed).toEqual(['deno.json']);
    expect(JSON.parse(text(dir, 'deno.json')).tasks.start).toBe(`${step} && deno run -A main.ts`);
    expect(probeChecks(dir, false).filter((c) => !c.ok && !c.optional)).toEqual([]);
    expect(wireProbes(dir, 'generic').changed).toEqual([]);
    expect(unwireProbes(dir).changed).toEqual(['deno.json']);
    expect(text(dir, 'deno.json')).toBe(JSON.stringify({ nodeModulesDir: 'auto', tasks: { start: 'deno run -A main.ts' } }, null, 2) + '\n');
    // The object form of a task, and a package.json beside deno.json, which makes Deno 2 keep node_modules.
    const object = deno({ tasks: { start: { command: 'deno serve main.ts', description: 'serve' } } }, {});
    writeFileSync(path.join(object, 'package.json'), '{}');
    installed(object, '9.8.7');
    wireProbes(object, 'generic');
    expect(JSON.parse(text(object, 'deno.json')).tasks.start).toEqual({ command: `${step} && deno serve main.ts`, description: 'serve' });
    // No node_modules folder, or no start task: nothing changes, and the hint says how.
    const global = deno({ tasks: { start: 'deno run -A main.ts' } });
    expect(wireProbes(global, 'generic')).toEqual({ changed: [], hint: expect.stringContaining('nodeModulesDir') });
    const noStart = deno({ nodeModulesDir: 'auto' });
    expect(wireProbes(noStart, 'generic').hint).toContain('deno run -A npm:@patchstack/connect@<version> probes instrument --best-effort');
    // The unpinned step an earlier version wrote takes the pin, and comes out either way.
    const unpinned = deno({ nodeModulesDir: 'auto', tasks: { start: 'deno run -A npm:@patchstack/connect probes instrument --best-effort && deno run -A main.ts' } });
    installed(unpinned, '9.8.7');
    expect(wireProbes(unpinned, 'generic').changed).toEqual(['deno.json']);
    expect(JSON.parse(text(unpinned, 'deno.json')).tasks.start).toBe(`${step} && deno run -A main.ts`);
    expect(unwireProbes(unpinned).changed).toEqual(['deno.json']);
    expect(JSON.parse(text(unpinned, 'deno.json')).tasks.start).toBe('deno run -A main.ts');
    // Before the app installs Connect, the version running the installer is the pin.
    const fresh = deno({ nodeModulesDir: 'auto', tasks: { start: 'deno run -A main.ts' } });
    wireProbes(fresh, 'generic');
    const own = JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version;
    expect(JSON.parse(text(fresh, 'deno.json')).tasks.start).toBe(`deno run -A npm:@patchstack/connect@${own} probes instrument --best-effort && deno run -A main.ts`);
  });

  it('merge the hook into an existing register(), and take it out again', () => {
    const own = "import { setup } from './telemetry';\n\nexport async function register() {\n  await setup();\n}\n";
    const dir = app({ ...guard, 'instrumentation.ts': own, 'next.config.mjs': 'export default {};\n' }, { next: '16.0.0' });
    wireProbes(dir, 'nextjs');
    const merged = text(dir, 'instrumentation.ts');
    expect(merged.startsWith("import { setup } from './telemetry';\n\nexport async function register() {\n  // Patchstack dormant probes")).toBe(true);
    expect(merged.endsWith('  // End of Patchstack dormant probes.\n  await setup();\n}\n')).toBe(true);
    unwireProbes(dir);
    expect(text(dir, 'instrumentation.ts')).toBe(own);

    const sync = app({ ...guard, 'src/instrumentation.js': 'export function register() {\n  init();\n}\n' }, { next: '16.0.0' });
    expect(wireProbes(sync, 'nextjs').hint).toContain('is not beside patchstack.next.ts');
    const syncHere = app({ ...guard, 'instrumentation.js': 'export function register() {\n  init();\n}\n' }, { next: '16.0.0' });
    wireProbes(syncHere, 'nextjs');
    // A register() that is not async is made async, so Next.js awaits the seam before the first request,
    // and removal takes the `async` out again.
    expect(text(syncHere, 'instrumentation.js')).toMatch(/^export async function register\(\) \{\n  \/\/ Patchstack dormant probes \(added by patchstack-connect protect, which made register\(\) async\)\.\n  if [^\n]*\n    try \{\n/);
    unwireProbes(syncHere);
    expect(text(syncHere, 'instrumentation.js')).toBe('export function register() {\n  init();\n}\n');
    // A Promise return type allows async too.
    const promised = 'export function register(): Promise<void> {\n  return init();\n}\n';
    const promisedDir = app({ ...guard, 'instrumentation.ts': promised }, { next: '16.0.0' });
    wireProbes(promisedDir, 'nextjs');
    expect(text(promisedDir, 'instrumentation.ts')).toMatch(/^export async function register\(\): Promise<void> \{\n/);
    unwireProbes(promisedDir);
    expect(text(promisedDir, 'instrumentation.ts')).toBe(promised);
    // A return type async would break (`: void`, TS1064): the declaration stays, and the block runs in an
    // async arrow it starts.
    const typed = 'export function register(): void {\n  console.log("otel");\n}\n';
    const typedDir = app({ ...guard, 'instrumentation.ts': typed }, { next: '16.0.0' });
    wireProbes(typedDir, 'nextjs');
    expect(text(typedDir, 'instrumentation.ts')).toMatch(/^export function register\(\): void \{\n  \/\/ Patchstack dormant probes \(added by patchstack-connect protect\)\.\n[^]*\n    void \(async \(\) => \{\n/);
    unwireProbes(typedDir);
    expect(text(typedDir, 'instrumentation.ts')).toBe(typed);
    // A CRLF file gets CRLF lines, and comes back byte for byte.
    const crlfHook = 'export async function register() {\r\n  init();\r\n}\r\n';
    const crlfDir = app({ ...guard, 'instrumentation.ts': crlfHook }, { next: '16.0.0' });
    wireProbes(crlfDir, 'nextjs');
    expect(text(crlfDir, 'instrumentation.ts').replace(/\r\n/g, '')).not.toContain('\n');
    unwireProbes(crlfDir);
    expect(text(crlfDir, 'instrumentation.ts')).toBe(crlfHook);
    // A hook file this created goes, even after a checkout turned its line endings into CRLF.
    const created = app({ ...guard }, { next: '16.0.0' });
    wireProbes(created, 'nextjs');
    writeFileSync(path.join(created, 'instrumentation.ts'), text(created, 'instrumentation.ts').replace(/\n/g, '\r\n'));
    unwireProbes(created);
    expect(existsSync(path.join(created, 'instrumentation.ts'))).toBe(false);

    const arrow = 'export const register = async () => {};\n';
    const other = app({ ...guard, 'instrumentation.ts': arrow }, { next: '16.0.0' });
    expect(wireProbes(other, 'nextjs').hint).toContain('installNodeServerSeam()');
    expect(text(other, 'instrumentation.ts')).toBe(arrow);
    const none = app({ ...guard, 'instrumentation.ts': 'export const config = 1;\n' }, { next: '16.0.0' });
    wireProbes(none, 'nextjs');
    expect(text(none, 'instrumentation.ts')).toMatch(/^export const config = 1;\n\nexport async function register\(\) \{\n/);
  });

  it('keep CRLF line endings in package.json, refuse a CommonJS hook file, and warn before Next.js 15', () => {
    const crlf = app({}, { express: '5' });
    writeFileSync(path.join(crlf, 'package.json'), '{\r\n  "name": "app",\r\n  "scripts": {\r\n    "build": "tsc"\r\n  }\r\n}\r\n');
    wireProbes(crlf, 'express');
    expect(text(crlf, 'package.json')).toBe('{\r\n  "name": "app",\r\n  "scripts": {\r\n    "build": "patchstack-connect probes restore --best-effort && tsc && patchstack-connect probes instrument --include \\"*,profile:advisories,profile:express\\" --best-effort"\r\n  }\r\n}\r\n');

    const cjs = "module.exports = { other: 1 };\n";
    const dir = app({ ...guard, 'instrumentation.js': cjs, 'next.config.mjs': 'export default {};\n' }, { next: '16.0.0' });
    expect(wireProbes(dir, 'nextjs').hint).toContain('instrumentation.js is CommonJS');
    expect(text(dir, 'instrumentation.js')).toBe(cjs);

    const old = app({ ...guard, 'next.config.mjs': 'export default {};\n' }, { next: '14.2.0' });
    expect(wireProbes(old, 'nextjs').hint).toContain('instrumentationHook');
  });

  it('create the Node guard a new Next.js app does not have yet, beside its fallback rules', () => {
    const dir = app({ 'patchstack.rules.json': '{"firewall":[]}\n', 'tsconfig.json': '{}\n', 'next.config.mjs': 'export default {};\n' }, { next: '15.5.0' }, { build: 'next build' });
    const result = wireProbes(dir, 'nextjs');
    expect(result.changed).toEqual(expect.arrayContaining(['patchstack.next.ts', 'instrumentation.ts']));
    expect(text(dir, 'patchstack.next.ts')).toContain('export async function getPatchstackProtection');
    expect(text(dir, 'instrumentation.ts')).toContain('import("./patchstack.next")');
    // Without fallback rules there is nothing to build the guard on: said, and nothing written.
    const bare = app({ 'next.config.mjs': 'export default {};\n' }, { next: '15.5.0' });
    expect(wireProbes(bare, 'nextjs').hint).toContain('no patchstack.rules.json');
    expect(existsSync(path.join(bare, 'instrumentation.ts'))).toBe(false);
  });

  it('take out a reindented hook, and say what it could not take out', () => {
    const dir = app({ ...guard, 'next.config.mjs': 'export default {};\n' }, { next: '16.0.0' }, { build: 'next build' });
    wireProbes(dir, 'nextjs');
    writeFileSync(path.join(dir, 'instrumentation.ts'), text(dir, 'instrumentation.ts').replace(/^  /gm, '\t'));
    writeFileSync(path.join(dir, 'next.config.mjs'), "import { withPatchstackProbes } from '@patchstack/connect/probes';\nimport withX from 'x';\nexport default withX(withPatchstackProbes({}));\n");
    const result = unwireProbes(dir);
    expect(result.changed).toEqual(['package.json', 'instrumentation.ts']);
    expect(existsSync(path.join(dir, 'instrumentation.ts'))).toBe(false);
    expect(result.hint).toContain('next.config.mjs');
  });

  it('give a browser-only workspace package a build that reads the originals, and instruments again only what the others need', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-browser-member-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const member = (name: string, files: Record<string, string>, deps: Record<string, string>, build: string) => {
        const dir = path.join(root, 'apps', name);
        mkdirSync(dir, { recursive: true });
        for (const [file, body] of Object.entries(files)) {
          mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
          writeFileSync(path.join(dir, file), body);
        }
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, dependencies: deps, scripts: { build } }, null, 2) + '\n');
        return dir;
      };
      const api = member('api', {}, { express: '5' }, 'patchstack-connect probes restore --best-effort && node build.js && patchstack-connect probes instrument --best-effort');
      const site = member('site', { 'index.html': '<script type="module" src="/src/main.ts"></script>\n', 'src/main.ts': 'document.title = "x";\n' }, { vite: '5' }, 'vite build');
      const written = 'patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --siblings --best-effort';
      const result = wireProbes(site, 'generic');
      expect(result.changed).toEqual(['package.json', 'vite.config.mjs']);
      expect(result.hint).toContain('puts back the original files');
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe(written);
      // Vite, with no config of the package's, is given one that only reads the originals, in dev too.
      expect(text(site, 'vite.config.mjs')).toBe("import { patchstackProbeOriginals } from '@patchstack/connect/probes';\n\nexport default { plugins: [patchstackProbeOriginals()] };\n");
      // Again: nothing changes. The browser-only package is not one whose dependencies are instrumented.
      expect(wireProbes(site, 'generic').changed).toEqual([]);
      expect(instrumentingWorkspaceApps(root)).toEqual([api]);
      // A step an earlier run added there gives way to this one.
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { build: 'patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --include "*,profile:advisories" --best-effort' } }, null, 2) + '\n');
      expect(wireProbes(site, 'generic').changed).toEqual(['package.json']);
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe(written);
      // `--remove-probes` takes it out, with its restore and the config it wrote.
      expect(unwireProbes(site).changed).toEqual(['package.json', 'vite.config.mjs']);
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe('vite build');
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      // Once the package points at a server, the step becomes its own.
      wireProbes(site, 'generic');
      const pkg = JSON.parse(text(site, 'package.json'));
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ ...pkg, dependencies: { vite: '5', hono: '4' } }, null, 2) + '\n');
      expect(wireProbes(site, 'generic').changed).toEqual(['vite.config.mjs', 'package.json']);
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toMatch(/^patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument (?!--siblings)/);
      // The plugin that only reads originals would keep probes out of its server build: it goes.
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      expect(instrumentingWorkspaceApps(root)).toEqual([api, site]);
      // Outside a workspace, a browser-only app still gets no step.
      const alone = app({ 'index.html': '<script type="module" src="/src/main.ts"></script>\n', 'src/main.ts': 'document.title = "x";\n' }, { vite: '5' }, { build: 'vite build' });
      expect(wireProbes(alone, 'generic').changed).toEqual([]);
      expect(JSON.parse(text(alone, 'package.json')).scripts.build).toBe('vite build');
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('treat a package of a workspace only pnpm-workspace.yaml declares as sharing its node_modules', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-pnpm-member-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true }));
      writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
      const api = path.join(root, 'apps', 'api');
      const site = path.join(root, 'apps', 'site');
      mkdirSync(api, { recursive: true });
      mkdirSync(path.join(site, 'src'), { recursive: true });
      writeFileSync(path.join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { express: '5' }, scripts: { build: 'patchstack-connect probes restore --best-effort && node build.js && patchstack-connect probes instrument --best-effort' } }, null, 2) + '\n');
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'src/main.ts'), 'document.title = "x";\n');
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { build: 'vite build' } }, null, 2) + '\n');
      expect(wireProbes(site, 'generic').changed).toEqual(['package.json', 'vite.config.mjs']);
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe('patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --siblings --best-effort');
      expect(instrumentingWorkspaceApps(root)).toEqual([api]);
      // Removal from the root reaches both members the yaml lists.
      expect(unwireProbes(root).changed.sort()).toEqual(['apps/api/package.json', 'apps/site/package.json', 'apps/site/vite.config.mjs']);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("give a browser-only workspace package's own Vite config the plugin that reads the originals, and take it out again", () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-browser-vite-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const site = path.join(root, 'apps', 'site');
      mkdirSync(path.join(site, 'src'), { recursive: true });
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'src', 'main.ts'), 'document.title = "x";\n');
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { dev: 'vite', build: 'vite build' } }, null, 2) + '\n');
      const config = "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({\n  plugins: [react()],\n});\n";
      writeFileSync(path.join(site, 'vite.config.ts'), config);
      expect(wireProbes(site, 'generic').changed).toEqual(['package.json', 'vite.config.ts']);
      expect(text(site, 'vite.config.ts')).toBe(
        "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nimport { patchstackProbeOriginals } from '@patchstack/connect/probes';\n\nexport default defineConfig({\n  plugins: [react(), patchstackProbeOriginals()],\n});\n",
      );
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      // Again: nothing changes.
      expect(wireProbes(site, 'generic').changed).toEqual([]);
      // `--remove-probes` puts the config back as it was.
      expect(unwireProbes(site).changed).toEqual(['package.json', 'vite.config.ts']);
      expect(text(site, 'vite.config.ts')).toBe(config);
      // A config with Connect's full plugin already reads the originals in a browser build: left as it is.
      const full = "import { patchstackProbes } from '@patchstack/connect/probes';\n\nexport default { plugins: [patchstackProbes()] };\n";
      writeFileSync(path.join(site, 'vite.config.ts'), full);
      expect(wireProbes(site, 'generic').changed).toEqual(['package.json']);
      expect(text(site, 'vite.config.ts')).toBe(full);
      // A config named in the scripts is the app's to edit: a hint, and nothing written.
      rmSync(path.join(site, 'vite.config.ts'));
      unwireProbes(site);
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { build: 'vite build --config tools/vite.mjs' } }, null, 2) + '\n');
      const named = wireProbes(site, 'generic');
      expect(named.changed).toEqual(['package.json']);
      expect(named.hint).toContain('patchstackProbeOriginals()');
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('wire every Vite config the scripts use, a dev config and a build config apart, and take each out again', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-vite-configs-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const site = path.join(root, 'apps', 'site');
      mkdirSync(path.join(site, 'src'), { recursive: true });
      mkdirSync(path.join(site, 'tools'), { recursive: true });
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'src', 'main.ts'), 'document.title = "x";\n');
      const build = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
      const dev = "export default {\n  server: { port: 5000 },\n};\n";
      writeFileSync(path.join(site, 'vite.config.ts'), build);
      writeFileSync(path.join(site, 'tools', 'dev.mjs'), dev);
      // The dev server reads tools/dev.mjs; the build, beside it, the conventional vite.config.ts.
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { dev: 'npx vite --config tools/dev.mjs', build: 'vite build' } }, null, 2) + '\n');
      const wired = wireProbes(site, 'generic');
      expect(wired.changed).toEqual(['package.json', 'vite.config.ts', 'tools/dev.mjs']);
      expect(wired.manual).toBeUndefined();
      expect(text(site, 'vite.config.ts')).toContain('plugins: [patchstackProbeOriginals()]');
      expect(text(site, 'tools/dev.mjs')).toContain('patchstackProbeOriginals()');
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      expect(probeChecks(site, false).find((c) => c.label.startsWith('every Vite config'))).toBeUndefined();
      // Again: nothing changes.
      expect(wireProbes(site, 'generic').changed).toEqual([]);
      // `--remove-probes` takes it out of both.
      expect(unwireProbes(site).changed).toEqual(['package.json', 'vite.config.ts', 'tools/dev.mjs']);
      expect(text(site, 'vite.config.ts')).toBe(build);
      expect(text(site, 'tools/dev.mjs')).toBe(dev);
      // Every form of the flag: `--config=x` and `-c x`; a build that names its own config needs no
      // conventional one, so none is written.
      rmSync(path.join(site, 'vite.config.ts'));
      writeFileSync(path.join(site, 'tools', 'build.ts'), build);
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { dev: 'cross-env NODE_ENV=development pnpm exec vite -c tools/dev.mjs', build: 'vite build --config=tools/build.ts', test: 'vitest run' } }, null, 2) + '\n');
      expect(wireProbes(site, 'generic').changed).toEqual(['package.json', 'tools/dev.mjs', 'tools/build.ts']);
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      unwireProbes(site);
      expect(text(site, 'tools/build.ts')).toBe(build);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('read a vite command as Vite does: its project root, where the conventional config is looked up, and a --config relative to the script\'s folder', () => {
    const cases: Array<[Record<string, string>, { named: string[]; roots: string[]; unknown: string[]; folders?: string[] }]> = [
      [{ dev: 'vite web', build: 'vite build web' }, { named: [], roots: ['web'], unknown: [] }],
      // A literal `cd` before it: Vite runs in that folder, so its root and --config are that folder's.
      [{ dev: 'cd web; vite', build: 'cd web && vite build' }, { named: [], roots: ['web'], unknown: [] }],
      [{ build: 'cd ./a/b && npx vite build --config x.mjs', dev: 'cd a && cd b && vite ../c' }, { named: ['a/b/x.mjs'], roots: ['a/c'], unknown: [] }],
      [{ build: 'cd web/src && cd .. && vite build', dev: 'pushd web && vite && popd && vite' }, { named: [], roots: ['web', '.'], unknown: [] }],
      // Quoted operators are text, and a `cd` inside a group ends with it.
      [{ build: '(cd web && vite build) && vite build site', dev: 'echo "a && cd web" && vite' }, { named: [], roots: ['web', 'site', '.'], unknown: [] }],
      // A `cd` whose folder is not known here: every vite command after it is a step to do by hand.
      [{ build: 'cd $APP && vite build', dev: 'cd - && vite', preview: 'cd web || exit 1 && vite preview' }, { named: [], roots: [], unknown: [], folders: ['cd $APP', 'cd -', 'cd web'] }],
      [{ build: 'cd && vite build', dev: 'cd web & vite' }, { named: [], roots: [], unknown: [], folders: ['cd', 'cd web'] }],
      [{ dev: 'vite dev web', serve: 'vite serve ./web/', preview: 'vite preview web' }, { named: [], roots: ['web'], unknown: [] }],
      // A root and a config: the config is the script folder's, not the root's (Vite resolves it from the cwd).
      [{ dev: 'vite web --config tools/dev.mjs', build: 'pnpm exec vite build web' }, { named: ['tools/dev.mjs'], roots: ['web'], unknown: [] }],
      // A flag's value is never a root; a switch hands the next word back to the positionals.
      [{ dev: 'vite --port 5173 --host 0.0.0.0 web', build: 'vite build --outDir dist --watch web' }, { named: [], roots: ['web'], unknown: [] }],
      [{ dev: 'vite --open web', build: 'vite build --emptyOutDir=true -m production web' }, { named: [], roots: ['.', 'web'], unknown: [] }],
      [{ dev: 'vite --cors web', build: 'vite build -- web' }, { named: [], roots: ['web', '.'], unknown: [] }],
      // A root or config the shell expands is not known here.
      [{ build: 'vite build $APP_DIR', dev: 'vite --config "configs/*.ts"' }, { named: [], roots: [], unknown: ['$APP_DIR', 'configs/*.ts'] }],
      [{ dev: 'vite', build: 'vite build' }, { named: [], roots: ['.'], unknown: [] }],
      [{ test: 'vitest run' }, { named: [], roots: ['.'], unknown: [] }],
    ];
    for (const [scripts, expected] of cases) {
      const dir = app({}, { vite: '5' }, scripts);
      try {
        expect({ scripts, ...viteConfigsInUse(dir) }).toEqual({ scripts, folders: [], ...expected });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('wire the conventional config in each project root a vite command names, beside a named config, and take each out again', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-vite-roots-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const site = path.join(root, 'apps', 'site');
      mkdirSync(path.join(site, 'src'), { recursive: true });
      mkdirSync(path.join(site, 'web', 'src'), { recursive: true });
      mkdirSync(path.join(site, 'tools'), { recursive: true });
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'src', 'main.ts'), 'document.title = "x";\n');
      writeFileSync(path.join(site, 'web', 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'web', 'src', 'main.ts'), 'document.title = "x";\n');
      const build = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
      const dev = "export default {\n  server: { port: 5000 },\n};\n";
      writeFileSync(path.join(site, 'web', 'vite.config.ts'), build);
      writeFileSync(path.join(site, 'tools', 'dev.mjs'), dev);
      const pkg = (scripts: Record<string, string>) => writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts }, null, 2) + '\n');
      // `vite web` and `vite build web` read web/vite.config.ts; nothing is written beside package.json.
      pkg({ dev: 'vite web', build: 'vite build web' });
      const wired = wireProbes(site, 'generic');
      expect(wired.changed).toEqual(['package.json', 'web/vite.config.ts']);
      expect(wired.manual).toBeUndefined();
      expect(text(site, 'web/vite.config.ts')).toContain('plugins: [patchstackProbeOriginals()]');
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      expect(probeChecks(site, false).find((c) => c.label.startsWith('every Vite config'))).toBeUndefined();
      expect(wireProbes(site, 'generic').changed).toEqual([]);
      expect(unwireProbes(site).changed).toEqual(['package.json', 'web/vite.config.ts']);
      expect(text(site, 'web/vite.config.ts')).toBe(build);
      // A root and a config: the dev server reads tools/dev.mjs (the script folder's), the build web's config.
      pkg({ dev: 'vite web --port 5173 --config tools/dev.mjs', build: 'vite build --outDir dist web' });
      expect(wireProbes(site, 'generic').changed).toEqual(['package.json', 'web/vite.config.ts', 'tools/dev.mjs']);
      expect(unwireProbes(site).changed).toEqual(['package.json', 'web/vite.config.ts', 'tools/dev.mjs']);
      expect(text(site, 'tools/dev.mjs')).toBe(dev);
      // A root with no config of its own gets the one this writes, there; removal takes that out.
      rmSync(path.join(site, 'web', 'vite.config.ts'));
      pkg({ dev: 'vite web', build: 'vite build web' });
      expect(wireProbes(site, 'generic').changed).toEqual(['package.json', 'web/vite.config.mjs']);
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      expect(unwireProbes(site).changed).toEqual(['package.json', 'web/vite.config.mjs']);
      expect(existsSync(path.join(site, 'web', 'vite.config.mjs'))).toBe(false);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leave a vite command whose root the shell expands, or whose root is not there, as a step to do by hand', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-vite-unknown-root-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const site = path.join(root, 'apps', 'site');
      mkdirSync(path.join(site, 'src'), { recursive: true });
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'src', 'main.ts'), 'document.title = "x";\n');
      writeFileSync(path.join(site, 'vite.config.ts'), "export default { plugins: [] };\n");
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { dev: 'vite $APP_DIR', build: 'vite build', preview: 'vite preview missing' } }, null, 2) + '\n');
      const wired = wireProbes(site, 'generic');
      // The config it can know is wired; the other two are owed by hand, and nothing is written for them.
      expect(wired.changed).toEqual(['package.json', 'vite.config.ts']);
      expect(wired.manual).toEqual([
        expect.stringContaining('a script runs Vite in missing, which is not there'),
        expect.stringMatching(/a script runs Vite with `\$APP_DIR`, which the shell expands, so which config it reads is not known here; add `patchstackProbeOriginals\(\)`/),
      ]);
      expect(existsSync(path.join(site, 'missing'))).toBe(false);
      expect(probeChecks(site, false).find((c) => c.label.startsWith('every Vite config'))).toMatchObject({ ok: false, hint: expect.stringContaining('$APP_DIR') });
      unwireProbes(site);
      expect(text(site, 'vite.config.ts')).toBe("export default { plugins: [] };\n");
      // A server app's full plugin: the same roots, the same steps owed.
      const source = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
      const server = app({ 'web/vite.config.ts': source }, { vite: '5' }, { dev: 'vite dev web', build: 'vite build web', preview: 'vite preview $DIR' });
      try {
        const done = wireProbes(server, 'react-router');
        expect(done.changed).toEqual(expect.arrayContaining(['web/vite.config.ts']));
        expect(text(server, 'web/vite.config.ts')).toContain('patchstackProbes()');
        expect(done.manual).toEqual([expect.stringContaining('`$DIR`, which the shell expands')]);
        expect(unwireProbes(server).changed).toEqual(expect.arrayContaining(['web/vite.config.ts']));
        expect(text(server, 'web/vite.config.ts')).toBe(source);
      } finally {
        rmSync(server, { recursive: true, force: true });
      }
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leave a Vite config it cannot edit as a step still to do by hand, and say so in the checks and the installer result', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-vite-manual-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const site = path.join(root, 'apps', 'site');
      mkdirSync(path.join(site, 'src'), { recursive: true });
      mkdirSync(path.join(site, 'tools'), { recursive: true });
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'src', 'main.ts'), 'document.title = "x";\n');
      writeFileSync(path.join(site, 'vite.config.ts'), "export default { plugins: [] };\n");
      // A config built by a function this cannot edit.
      writeFileSync(path.join(site, 'tools', 'dev.mjs'), "import { make } from './make.mjs';\n\nexport default make();\n");
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { dev: 'vite --config tools/dev.mjs', build: 'vite build' } }, null, 2) + '\n');
      const wired = wireProbes(site, 'generic');
      expect(wired.changed).toEqual(['package.json', 'vite.config.ts']);
      expect(wired.manual).toEqual([expect.stringMatching(/tools\/dev\.mjs is not in a shape this can edit; add `patchstackProbeOriginals\(\)` .* to tools\/dev\.mjs's plugins/)]);
      expect(probeChecks(site, false).find((c) => c.label.startsWith('every Vite config'))).toMatchObject({ ok: false, hint: expect.stringContaining('tools/dev.mjs') });
      // The installer carries a config it could not edit as a step still owed, beside what it changed.
      const next = app({ 'next.config.mjs': "import { make } from './make.mjs';\n\nexport default make();\n", 'app/page.tsx': 'export default function Page() { return null; }\n' }, { next: '16.0.0' }, { build: 'next build' });
      const result = runProtect(next, { probes: true });
      expect('manual' in result ? result.manual : undefined).toEqual([expect.stringMatching(/next\.config\.mjs is not in a shape this can edit; wrap the Next\.js config/)]);
      rmSync(next, { recursive: true, force: true });
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("give a Vite server app's dev config Connect's plugin too, not only the conventional config", () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const source = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const dir = app({ 'vite.config.ts': source, 'tools/dev.ts': source }, { vite: '5' }, { dev: 'vite dev --config tools/dev.ts', build: 'vite build' });
    try {
      const wired = wireProbes(dir, 'react-router');
      expect(wired.changed).toEqual(expect.arrayContaining(['vite.config.ts', 'tools/dev.ts']));
      expect(text(dir, 'vite.config.ts')).toContain('patchstackProbes()');
      expect(text(dir, 'tools/dev.ts')).toContain('patchstackProbes()');
      expect(unwireProbes(dir).changed).toEqual(expect.arrayContaining(['vite.config.ts', 'tools/dev.ts']));
      expect(text(dir, 'vite.config.ts')).toBe(source);
      expect(text(dir, 'tools/dev.ts')).toBe(source);
      // A named config that is not there: left to the hand, and the build step goes after the build.
      const missing = app({ 'vite.config.ts': source }, { vite: '5' }, { dev: 'vite --config tools/missing.ts', build: 'vite build' });
      const partial = wireProbes(missing, 'react-router');
      expect(partial.manual).toEqual([expect.stringContaining('tools/missing.ts, which a script names, is not there')]);
      rmSync(missing, { recursive: true, force: true });
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('protect at a workspace root, or inside a browser-only package, wires that package to read the originals beside a server package, and --remove-probes takes it out', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-protect-members-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const api = path.join(root, 'apps', 'api');
      mkdirSync(api, { recursive: true });
      writeFileSync(path.join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { express: '5' }, scripts: { build: 'tsc', start: 'node server.js' } }, null, 2) + '\n');
      writeFileSync(path.join(api, 'server.js'), "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.get('/', (req, res) => res.send('ok'));\napp.listen(3000);\n");
      const site = path.join(root, 'apps', 'site');
      mkdirSync(path.join(site, 'src'), { recursive: true });
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'src', 'main.ts'), 'document.title = "x";\n');
      const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
      writeFileSync(path.join(site, 'vite.config.ts'), config);
      // Run through a package runner: still a client bundler's build.
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts: { dev: 'vite', build: 'pnpm exec vite build' } }, null, 2) + '\n');
      const siblings = 'patchstack-connect probes restore --best-effort && pnpm exec vite build && patchstack-connect probes instrument --siblings --best-effort';

      const result = runProtect(root, { probes: true });
      expect('changed' in result ? result.changed : []).toEqual(expect.arrayContaining(['apps/api/package.json', 'apps/site/package.json', 'apps/site/vite.config.ts']));
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe(siblings);
      expect(text(site, 'vite.config.ts')).toContain('plugins: [patchstackProbeOriginals()]');
      expect(JSON.parse(text(api, 'package.json')).scripts.build).toMatch(/probes instrument (?!--siblings)/);
      // Again: nothing more changes in the browser-only package.
      const again = runProtect(root, { probes: true });
      expect(('changed' in again ? again.changed : []).filter((file) => file.startsWith('apps/site/'))).toEqual([]);

      // --remove-probes at the root takes out the steps and the plugin.
      const removed = unwireProbes(root);
      expect(removed.changed).toEqual(expect.arrayContaining(['apps/site/package.json', 'apps/site/vite.config.ts', 'apps/api/package.json']));
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe('pnpm exec vite build');
      expect(text(site, 'vite.config.ts')).toBe(config);

      // Inside the browser-only package: a static site by its own classification, wired all the same.
      const inside = runProtect(site, { probes: true });
      expect(inside).toMatchObject({ status: 'not-applicable', changed: ['package.json', 'vite.config.ts'] });
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe(siblings);
      expect(unwireProbes(site).changed).toEqual(['package.json', 'vite.config.ts']);
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe('pnpm exec vite build');

      // With no server package beside it, it is a static site and nothing is added.
      rmSync(api, { recursive: true, force: true });
      const alone = runProtect(site, { probes: true });
      expect(alone.status).toBe('not-applicable');
      expect('changed' in alone ? alone.changed : undefined).toBeUndefined();
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe('pnpm exec vite build');
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("protect at a workspace root wires a browser-only package whose Vite root the shell expands, and lists its config as a step to do by hand", () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-protect-expanded-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const api = path.join(root, 'apps', 'api');
      mkdirSync(api, { recursive: true });
      writeFileSync(path.join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { express: '5' }, scripts: { build: 'tsc', start: 'node server.js' } }, null, 2) + '\n');
      writeFileSync(path.join(api, 'server.js'), "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('ok'));\napp.listen(3000);\n");
      const site = path.join(root, 'apps', 'site');
      mkdirSync(path.join(site, 'web', 'src'), { recursive: true });
      writeFileSync(path.join(site, 'web', 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'web', 'src', 'main.ts'), 'document.title = "x";\n');
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/web/src/main.ts"></script>\n');
      // The only Vite build reads a root the shell expands: still a client build, its config unknown here.
      const scripts = { dev: 'vite $APP_DIR', build: 'vite build $APP_DIR' };
      writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts }, null, 2) + '\n');

      const result = runProtect(root, { probes: true });
      expect(JSON.parse(text(site, 'package.json')).scripts.build).toBe('patchstack-connect probes restore --best-effort && vite build $APP_DIR && patchstack-connect probes instrument --siblings --best-effort');
      expect('changed' in result ? result.changed : []).toEqual(expect.arrayContaining(['apps/api/package.json', 'apps/site/package.json']));
      expect('manual' in result ? result.manual : undefined).toEqual([expect.stringMatching(/^apps\/site: .*`\$APP_DIR`, which the shell expands, so which config it reads is not known here; add `patchstackProbeOriginals\(\)`/)]);
      // Nothing is written for a root that is not known.
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      expect(existsSync(path.join(site, 'web', 'vite.config.mjs'))).toBe(false);

      expect(unwireProbes(root).changed).toEqual(expect.arrayContaining(['apps/site/package.json', 'apps/api/package.json']));
      expect(JSON.parse(text(site, 'package.json')).scripts).toEqual(scripts);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('follow a literal cd in a script chain: wire the config Vite reads in that folder, run the added step on the package, and take both out again', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-vite-cd-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const api = path.join(root, 'apps', 'api');
      mkdirSync(api, { recursive: true });
      writeFileSync(path.join(api, 'package.json'), JSON.stringify({ name: 'api', dependencies: { express: '5' }, scripts: { build: 'tsc', start: 'node server.js' } }, null, 2) + '\n');
      writeFileSync(path.join(api, 'server.js'), "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('ok'));\napp.listen(3000);\n");
      const site = path.join(root, 'apps', 'site');
      for (const dir of ['web/src', 'a/b/src', 'tools']) mkdirSync(path.join(site, dir), { recursive: true });
      writeFileSync(path.join(site, 'index.html'), '<script type="module" src="/web/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'web', 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
      writeFileSync(path.join(site, 'web', 'src', 'main.ts'), 'document.title = "x";\n');
      const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
      const dev = "export default {\n  server: { port: 5000 },\n};\n";
      writeFileSync(path.join(site, 'web', 'vite.config.ts'), config);
      writeFileSync(path.join(site, 'a', 'b', 'x.mjs'), dev);
      const pkg = (scripts: Record<string, string>) => writeFileSync(path.join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { vite: '5' }, scripts }, null, 2) + '\n');
      const build = (dir: string) => JSON.parse(text(dir, 'package.json')).scripts.build as string;

      // `cd web && vite build`: still a client build, so the package is browser-only; its config is web's,
      // nothing is written beside package.json, and the step after the build runs on the package (`..`).
      const scripts = { dev: 'cd web; vite', build: 'cd web && vite build', preview: 'cd ./a/b && npx vite preview --config x.mjs' };
      pkg(scripts);
      const result = runProtect(root, { probes: true });
      expect('changed' in result ? result.changed : []).toEqual(expect.arrayContaining(['apps/site/package.json', 'apps/site/web/vite.config.ts', 'apps/site/a/b/x.mjs']));
      expect('manual' in result ? result.manual : undefined).toBeUndefined();
      expect(build(site)).toBe('patchstack-connect probes restore --best-effort && cd web && vite build && patchstack-connect probes instrument --siblings --best-effort ..');
      expect(text(site, 'web/vite.config.ts')).toContain('plugins: [patchstackProbeOriginals()]');
      expect(text(site, 'a/b/x.mjs')).toContain('patchstackProbeOriginals()');
      expect(existsSync(path.join(site, 'vite.config.mjs'))).toBe(false);
      // Again: nothing more changes in the package.
      const again = runProtect(root, { probes: true });
      expect(('changed' in again ? again.changed : []).filter((file) => file.startsWith('apps/site/'))).toEqual([]);
      // Removal takes out the same set, and the files read as before.
      expect(unwireProbes(root).changed).toEqual(expect.arrayContaining(['apps/site/package.json', 'apps/site/web/vite.config.ts', 'apps/site/a/b/x.mjs']));
      expect(JSON.parse(text(site, 'package.json')).scripts).toEqual(scripts);
      expect(text(site, 'web/vite.config.ts')).toBe(config);
      expect(text(site, 'a/b/x.mjs')).toBe(dev);

      // Several cds, `cd ..` and pushd: a folder with no config gets the one this writes, there, and removal takes it out.
      const chained = { build: 'cd a && cd b && cd .. && cd b && vite build', dev: 'pushd web && vite && popd' };
      pkg(chained);
      expect(wireProbes(site, 'generic').changed).toEqual(['package.json', 'web/vite.config.ts', 'a/b/vite.config.mjs']);
      expect(build(site)).toBe('patchstack-connect probes restore --best-effort && cd a && cd b && cd .. && cd b && vite build && patchstack-connect probes instrument --siblings --best-effort ../..');
      expect(text(site, 'a/b/vite.config.mjs')).toContain('patchstackProbeOriginals()');
      expect(unwireProbes(site).changed).toEqual(expect.arrayContaining(['package.json', 'web/vite.config.ts', 'a/b/vite.config.mjs']));
      expect(existsSync(path.join(site, 'a', 'b', 'vite.config.mjs'))).toBe(false);
      expect(JSON.parse(text(site, 'package.json')).scripts).toEqual(chained);
      expect(text(site, 'web/vite.config.ts')).toBe(config);

      // A server app: patchstackProbes() in the config Vite reads after the cd, the instrument step on the package.
      const server = app({ 'web/vite.config.ts': config }, { vite: '5' }, { dev: 'cd web && vite dev', build: 'cd web && vite build' });
      try {
        const done = wireProbes(server, 'react-router');
        expect(done.changed).toEqual(expect.arrayContaining(['package.json', 'web/vite.config.ts']));
        expect(done.manual ?? []).toEqual([]);
        expect(text(server, 'web/vite.config.ts')).toContain('patchstackProbes()');
        // The plugin keeps the originals in the build, so the step goes first, in the package's own folder.
        expect(build(server)).toMatch(/^patchstack-connect probes instrument --include "[^"]+" --best-effort && cd web && vite build$/);
        expect(wireProbes(server, 'react-router').changed).toEqual([]);
        expect(unwireProbes(server).changed).toEqual(expect.arrayContaining(['package.json', 'web/vite.config.ts']));
        expect(text(server, 'web/vite.config.ts')).toBe(config);
        expect(build(server)).toBe('cd web && vite build');
      } finally {
        rmSync(server, { recursive: true, force: true });
      }

      // Without a build plugin the step runs after the build: from the folder the cd left, it names the package.
      const plain = app({ 'server/main.ts': 'export {};\n' }, { express: '5' }, { build: 'cd server && tsc', start: 'node server/main.js' });
      try {
        expect(wireProbes(plain, 'express').changed).toEqual(['package.json']);
        expect(build(plain)).toMatch(/^patchstack-connect probes restore --best-effort && cd server && tsc && patchstack-connect probes instrument --include "[^"]+" --best-effort \.\.$/);
        // A re-run leaves it, and removal takes it out whole.
        expect(wireProbes(plain, 'express').changed).toEqual([]);
        expect(unwireProbes(plain).changed).toEqual(['package.json']);
        expect(build(plain)).toBe('cd server && tsc');
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leave a vite command after a cd whose folder is not known here, or is missing or outside the package, as a step to do by hand', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    const dirs: string[] = [];
    const site = (scripts: Record<string, string>) => {
      const dir = app({ 'vite.config.ts': config, 'web/vite.config.ts': config, 'index.html': '<script type="module" src="/src/main.ts"></script>\n', 'src/main.ts': 'document.title = "x";\n' }, { vite: '5' }, scripts);
      dirs.push(dir);
      return dir;
    };
    try {
      // A variable, `cd -`, home, a cd joined by `||`, run apart with `&`: the folder Vite runs in is not known.
      const unsure = { build: 'cd $APP && vite build', dev: 'cd - && vite', preview: 'cd web || exit 1 && vite preview', serve: 'cd && vite', watch: 'cd web & vite' };
      for (const [name, script] of Object.entries(unsure)) {
        const dir = site({ [name]: script });
        const wired = wireProbes(dir, 'react-router');
        const cd = /^cd[^&|;]*?(?= *(?:&|\||;|$))/.exec(script)![0];
        const owed = [expect.stringContaining(`a script runs Vite after \`${cd}\`, so the folder it runs in, and which config it reads, is not known here; add \`patchstackProbes()\``)];
        // A build that ends in that folder owes the instrument step too: it cannot name the package from there.
        if (name === 'build') owed.push(expect.stringContaining(`the build script ends in a folder not known here (after \`${cd}\`)`));
        expect({ script, manual: wired.manual }).toEqual({ script, manual: owed });
        expect(text(dir, 'web/vite.config.ts')).toBe(config);
        unwireProbes(dir);
        expect(text(dir, 'vite.config.ts')).toBe(config);
      }
      // Beside a config it wired, the checks name the one owed after the cd.
      const beside = site({ dev: 'vite', build: 'cd $APP && vite build' });
      wireProbes(beside, 'react-router');
      expect(probeChecks(beside, false).find((c) => c.label.startsWith('every Vite config'))).toMatchObject({ ok: false, hint: expect.stringContaining('after `cd $APP`') });
      unwireProbes(beside);
      expect(text(beside, 'vite.config.ts')).toBe(config);
      // A cd inside a subshell ends with it: the vite after the group runs in the package's own folder.
      const grouped = site({ build: '(cd web) && vite build' });
      const done = wireProbes(grouped, 'react-router');
      expect(done.manual ?? []).toEqual([]);
      expect(text(grouped, 'vite.config.ts')).toContain('patchstackProbes()');
      expect(text(grouped, 'web/vite.config.ts')).toBe(config);
      unwireProbes(grouped);
      // A cd to a folder that is not there, or outside the package: nothing is written, and the step is owed.
      const missing = site({ build: 'cd nowhere && vite build' });
      expect(wireProbes(missing, 'react-router').manual).toEqual(expect.arrayContaining([expect.stringContaining('vite.config file in nowhere')]));
      expect(existsSync(path.join(missing, 'nowhere'))).toBe(false);
      const outside = site({ build: 'cd .. && vite build' });
      const away = wireProbes(outside, 'react-router');
      expect(away.manual).toEqual(expect.arrayContaining([expect.stringContaining('outside')]));
      expect(JSON.parse(text(outside, 'package.json')).scripts.build).toBe('cd .. && vite build');
      expect(existsSync(path.join(path.dirname(outside), 'vite.config.mjs'))).toBe(false);
    } finally {
      log.mockRestore();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removing a browser-only workspace package's step keeps the other packages' dependencies instrumented at the root", () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-siblings-'));
    try {
      const lib = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
      const file = (name: string) => path.join(root, 'node_modules', name, 'index.js');
      for (const name of ['api-lib', 'worker-lib', 'site-lib']) {
        mkdirSync(path.join(root, 'node_modules', name), { recursive: true });
        writeFileSync(path.join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
        writeFileSync(file(name), lib);
      }
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const build = 'patchstack-connect probes restore --best-effort && node build.js && patchstack-connect probes instrument --best-effort';
      const member = (name: string) => {
        const dir = path.join(root, 'apps', name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, dependencies: { [`${name}-lib`]: '1.0.0' }, scripts: { build } }, null, 2) + '\n');
        return dir;
      };
      const [api, worker, site] = ['api', 'worker', 'site'].map(member) as [string, string, string];
      expect(instrumentOnDisk(root, { appDir: [api, worker, site] })).toMatchObject({ instrumented: 3, failed: [] });
      // The site turns out to build for the browser only: its step goes, and what it needed is put back.
      expect(removeInstrumentStep(site)).toEqual(['package.json']);
      expect(JSON.parse(text(site, 'package.json')).scripts?.build ?? '').not.toContain('probes');
      expect(readFileSync(file('site-lib'), 'utf8')).toBe(lib);
      for (const name of ['api-lib', 'worker-lib']) expect(readFileSync(file(name), 'utf8'), name).toContain('__patchstack_probes');
      // Switched off where it runs: put back, and nothing instrumented again.
      const off = process.env.PATCHSTACK_PROBES;
      process.env.PATCHSTACK_PROBES = 'off';
      try {
        expect(removeInstrumentStep(worker)).toEqual(['package.json']);
      } finally {
        if (off === undefined) delete process.env.PATCHSTACK_PROBES;
        else process.env.PATCHSTACK_PROBES = off;
      }
      for (const name of ['api-lib', 'worker-lib']) expect(readFileSync(file(name), 'utf8')).toBe(lib);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Which `vite.config.*` the installer edits: Vite's own lookup order, and a manual step where there are several.
describe('protect --probes: the Vite config Vite reads', () => {
  const ORDER = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts'];
  const esm = 'export default { plugins: [] };\n';
  const cjs = 'module.exports = { plugins: [] };\n';
  const body = (file: string) => (file.endsWith('.cjs') ? cjs : esm);

  it("keep the order Vite's own lookup uses", () => {
    expect([...VITE_CONFIG_FILES]).toEqual(ORDER);
    // Read from the Vite this repo builds with, so a change upstream shows up here.
    const chunks = path.join(path.dirname(require.resolve('vite/package.json')), 'dist', 'node', 'chunks');
    const source = readdirSync(chunks).map((f) => readFileSync(path.join(chunks, f), 'utf8')).find((s) => s.includes('const DEFAULT_CONFIG_FILES = ['));
    const list = source?.match(/const DEFAULT_CONFIG_FILES = \[([^\]]*)\]/)?.[1];
    expect(list).toBeDefined();
    expect([...list!.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(ORDER);
  });

  it('wire a single conventional config of any extension Vite reads', () => {
    for (const file of ORDER) {
      const dir = app({ [file]: body(file) });
      const result = wireProbes(dir, 'react-router');
      expect(result.changed, file).toContain(file);
      expect(text(dir, file), file).toContain('patchstackProbes()');
      expect(text(dir, file), file).toContain(file.endsWith('.cjs') ? "require('@patchstack/connect/probes')" : "from '@patchstack/connect/probes'");
      expect(conventionalViteConfigs(dir)).toEqual([file]);
    }
  });

  it('leave every pair of conventional configs alone, and name both in Vite order as a manual step', () => {
    for (let i = 0; i < ORDER.length; i++) {
      for (let j = i + 1; j < ORDER.length; j++) {
        const [first, second] = [ORDER[i]!, ORDER[j]!];
        // Written later-first, so the order found is Vite's, not the file system's.
        const dir = app({ [second]: body(second), [first]: body(first) });
        expect(conventionalViteConfigs(dir), `${first} + ${second}`).toEqual([first, second]);
        const result = wireProbes(dir, 'react-router');
        expect(result.changed, `${first} + ${second}`).not.toContain(first);
        expect(result.changed, `${first} + ${second}`).not.toContain(second);
        expect(result.hint, `${first} + ${second}`).toContain(`more than one Vite config (${first}, ${second}), of which Vite reads ${first}`);
        expect(result.hint).toContain('patchstackProbes()');
        expect(text(dir, first)).toBe(body(first));
        expect(text(dir, second)).toBe(body(second));
      }
    }
  });

  it('say nothing more where the config Vite reads first already carries the plugin', () => {
    const wired = "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n";
    const dir = app({ 'vite.config.js': wired, 'vite.config.ts': esm });
    const result = wireProbes(dir, 'react-router');
    expect(result.changed).not.toContain('vite.config.js');
    expect(result.hint ?? '').not.toContain('more than one Vite config');
    // The one Vite does not read is still a manual step until it is the only one.
    const late = app({ 'vite.config.js': esm, 'vite.config.ts': wired });
    expect(wireProbes(late, 'react-router').hint).toContain('more than one Vite config (vite.config.js, vite.config.ts)');
  });

  it('look a cd chain\'s folder up with the same order, and leave several there to the hand', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const scripts = { dev: 'cd web && vite dev', build: 'cd web && vite build' };
    try {
      for (const file of ['vite.config.mts', 'vite.config.cts', 'vite.config.cjs']) {
        const dir = app({ [`web/${file}`]: body(file) }, { vite: '5' }, scripts);
        expect(conventionalViteConfigs(dir, 'web'), file).toEqual([`web/${file}`]);
        const result = wireProbes(dir, 'react-router');
        expect(result.changed, file).toContain(`web/${file}`);
        expect(result.manual ?? [], file).toEqual([]);
        expect(text(dir, `web/${file}`)).toContain('patchstackProbes()');
        rmSync(dir, { recursive: true, force: true });
      }
      const dir = app({ 'web/vite.config.ts': esm, 'web/vite.config.js': esm }, { vite: '5' }, scripts);
      expect(conventionalViteConfigs(dir, 'web')).toEqual(['web/vite.config.js', 'web/vite.config.ts']);
      const result = wireProbes(dir, 'react-router');
      expect(result.changed).not.toContain('web/vite.config.js');
      expect(result.changed).not.toContain('web/vite.config.ts');
      expect(result.manual).toEqual([expect.stringContaining('more than one Vite config in web (web/vite.config.js, web/vite.config.ts), of which Vite reads web/vite.config.js')]);
      expect(text(dir, 'web/vite.config.js')).toBe(esm);
      expect(text(dir, 'web/vite.config.ts')).toBe(esm);
      // Removal through the chain takes the plugin out of each one there that carries it.
      const wired = "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n";
      writeFileSync(path.join(dir, 'web', 'vite.config.js'), wired);
      writeFileSync(path.join(dir, 'web', 'vite.config.ts'), wired);
      expect(wireProbes(dir, 'react-router').manual ?? []).toEqual([]);
      expect(unwireProbes(dir).changed).toEqual(expect.arrayContaining(['web/vite.config.js', 'web/vite.config.ts']));
      expect(text(dir, 'web/vite.config.js')).toBe(esm);
      expect(text(dir, 'web/vite.config.ts')).toBe(esm);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      log.mockRestore();
    }
  });

  it('take the file --config names, as Vite does, whatever conventional configs sit beside it', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const dir = app({ 'vite.config.js': esm, 'vite.config.ts': esm, 'tools/build.ts': esm }, { vite: '5' }, { dev: 'vite --config tools/build.ts', build: 'vite build -c tools/build.ts' });
      const result = wireProbes(dir, 'react-router');
      expect(result.changed).toContain('tools/build.ts');
      expect(result.manual ?? []).toEqual([]);
      expect(result.hint ?? '').not.toContain('more than one Vite config');
      expect(text(dir, 'vite.config.js')).toBe(esm);
      expect(text(dir, 'vite.config.ts')).toBe(esm);
      // A command without it still reads the conventional ones, which are then left to the hand.
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { vite: '5' }, scripts: { dev: 'vite', build: 'vite build -c tools/build.ts' } }, null, 2) + '\n');
      expect(wireProbes(dir, 'react-router').manual).toEqual([expect.stringContaining('more than one Vite config (vite.config.js, vite.config.ts)')]);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      log.mockRestore();
    }
  });

  it('take the plugin out of every conventional config that carries it', () => {
    const wired = "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n";
    const dir = app({ 'vite.config.ts': wired, 'vite.config.js': wired, 'vite.config.mts': esm });
    const result = unwireProbes(dir);
    expect(result.changed.sort()).toEqual(['vite.config.js', 'vite.config.ts']);
    expect(result.hint).toBeNull();
    expect(text(dir, 'vite.config.js')).toBe('export default { plugins: [] };\n');
    expect(text(dir, 'vite.config.ts')).toBe('export default { plugins: [] };\n');
    expect(text(dir, 'vite.config.mts')).toBe(esm);
  });
});
