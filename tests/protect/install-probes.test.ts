import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProtect } from '../../src/protect/install/index.js';
import { probeChecks, unwireProbes, wireProbes } from '../../src/protect/install/probes.js';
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
    expect(JSON.parse(text(built, 'package.json')).scripts).toEqual({ build: 'tsc -p . && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort', start: 'node dist/server.js' });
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
    expect(JSON.parse(text(hooked, 'package.json')).scripts.postinstall).toBe('prisma generate && patchstack-connect probes instrument --include "*,profile:advisories" --best-effort');
    unwireProbes(hooked);
    expect(JSON.parse(text(hooked, 'package.json')).scripts.postinstall).toBe('prisma generate');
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
    ]);
    wireProbes(bare, 'express');
    expect(probeChecks(bare, true).every((c) => c.ok && c.group === 'probes')).toBe(true);
    const vite = app({ 'vite.config.ts': "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n" }, { vite: '6' });
    expect(probeChecks(vite, false).every((c) => c.ok)).toBe(true);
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
    expect(JSON.parse(text(earlier, 'package.json')).scripts.build).toBe('tsc && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort');
    expect(wireProbes(earlier, 'express').changed).toEqual([]);
    // This version's own step follows the app: an edge deploy target added later narrows it.
    writeFileSync(path.join(earlier, 'wrangler.toml'), 'name = "app"\n');
    expect(wireProbes(earlier, 'express').changed).toEqual(['package.json']);
    expect(JSON.parse(text(earlier, 'package.json')).scripts.build).toBe('tsc && patchstack-connect probes instrument --include "profile:advisories,profile:express" --best-effort');
    // A legacy upper-case package name from a Next.js config is still the installer's own step to remove.
    const next = app({ 'next.config.mjs': "export default { serverExternalPackages: ['JSONStream'] };\n" }, { next: '16.0.0' }, { build: 'next build' });
    wireProbes(next, 'nextjs');
    expect(JSON.parse(text(next, 'package.json')).scripts.build).toContain(',JSONStream" --best-effort && next build');
    unwireProbes(next);
    expect(JSON.parse(text(next, 'package.json')).scripts.build).toBe('next build');
    for (const own of ['tsc && patchstack-connect probes instrument --include "qs,lodash"', 'tsc && patchstack-connect probes instrument --include "profile:advisories,profile:express,lodash" --best-effort']) {
      const edited = app({}, { express: '4' }, { build: own });
      expect(wireProbes(edited, 'express').changed).toEqual([]);
      expect(JSON.parse(text(edited, 'package.json')).scripts.build).toBe(own);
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
    expect(text(syncHere, 'instrumentation.js')).toMatch(/^export async function register\(\) \{\n  \/\/ Patchstack/);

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
    expect(text(crlf, 'package.json')).toBe('{\r\n  "name": "app",\r\n  "scripts": {\r\n    "build": "tsc && patchstack-connect probes instrument --include \\"*,profile:advisories,profile:express\\" --best-effort"\r\n  }\r\n}\r\n');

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
});
