import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NO_COMPILER, setCompilerLoader } from '../../src/probes/transform.js';
import { runProtect } from '../../src/protect/install/index.js';
import { VITE_CONFIG_FILES, conventionalViteConfigs, probeChecks, probeSetupLines, unwireProbes, wireProbes } from '../../src/protect/install/probes.js';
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

  it('edit a config an arrow returns, with plugins filtered, and take the plugin out again', () => {
    const source = "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig(({ mode }) => ({\n  server: { port: 8080 },\n  plugins: [react(), mode === 'development' && tagger()].filter(Boolean),\n}));\n";
    const dir = app({ 'vite.config.ts': source });
    expect(wireProbes(dir, 'tanstack-start').changed).toContain('vite.config.ts');
    expect(text(dir, 'vite.config.ts')).toContain("plugins: [react(), mode === 'development' && tagger(), patchstackProbes()].filter(Boolean),");
    expect(wireProbes(dir, 'tanstack-start').changed).toEqual([]);
    unwireProbes(dir);
    expect(text(dir, 'vite.config.ts')).toBe(source);
    // An arrow with a body of statements stays a step to do by hand.
    const block = app({ 'vite.config.ts': "import { defineConfig } from 'vite';\nexport default defineConfig(() => {\n  return { plugins: [] };\n});\n" });
    expect(wireProbes(block, 'tanstack-start').hint).toMatch(/not in a shape this can edit/);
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

  it('say after protect where dormant probes stand, in the words of each case', () => {
    const instrumentNow = 'Run `npx @patchstack/connect probes instrument` to add them now.';
    // Not set up: nothing to say.
    expect(probeSetupLines(app({}, { express: '4' }, { start: 'node server.js' }), false)).toEqual([]);
    // A postinstall step: the next install adds them.
    const postinstall = app({}, { express: '4' }, { postinstall: 'patchstack-connect probes instrument' });
    expect(probeSetupLines(postinstall, false)).toEqual([
      `dormant probes: set up. They are added to your dependencies on the next install (postinstall runs \`probes instrument\`). ${instrumentNow}`,
    ]);
    // Yarn 1 skips postinstall on an install that changes nothing.
    writeFileSync(path.join(postinstall, 'yarn.lock'), '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n');
    expect(probeSetupLines(postinstall, false)[0]).toMatch(/Yarn 1 runs postinstall only on an install that changes something, so run `npx @patchstack\/connect probes instrument` now/);
    expect(probeChecks(postinstall, false).find((check) => check.label === 'node_modules carries probes now')?.hint).toMatch(/^Yarn 1 runs postinstall only on an install that changes something/);
    // A step after the build: the next build adds them.
    const build = app({}, { express: '4' }, { build: 'tsc && patchstack-connect probes instrument' });
    expect(probeSetupLines(build, false)).toEqual([
      `dormant probes: set up. They are added to your dependencies on the next build (the build script runs \`probes instrument\`). ${instrumentNow}`,
    ]);
    // A step in another lifecycle script the package manager runs.
    const own = app({}, { express: '4' }, { prepare: 'patchstack-connect probes instrument' });
    expect(probeSetupLines(own, false)[0]).toBe(`dormant probes: set up. They are added to your dependencies when the \`prepare\` script runs. ${instrumentNow}`);
    // A step in a script only run by hand sets nothing up.
    expect(probeSetupLines(app({}, { express: '4' }, { 'deps:probes': 'patchstack-connect probes instrument' }), false)).toEqual([]);
    // A build plugin: the next build adds them.
    const vite = app({ 'vite.config.ts': "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n" }, { vite: '6' });
    expect(probeSetupLines(vite, false)).toEqual(['dormant probes: set up. The next build adds them (the Connect build plugin in the build config).']);
    // In node_modules now, and added again by the step: ready.
    expect(probeSetupLines(postinstall, true)).toEqual(['dormant probes: ready. Your dependencies carry them now.']);
    // In node_modules now, but nothing adds them again.
    const byHand = app({}, { express: '4' }, { start: 'node server.js' });
    expect(probeSetupLines(byHand, true)).toEqual([
      'dormant probes: node_modules carries them now, but nothing in the build or install adds them again after the next install. Run `npx @patchstack/connect protect` again, or add `npx @patchstack/connect probes instrument` after install and after any build.',
    ]);
    // No line puts a check's name after "not yet".
    for (const dir of [postinstall, build, own, vite, byHand]) for (const line of probeSetupLines(dir, false)) expect(line).not.toMatch(/not yet/);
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

  it('give a Next.js app with Pages Router routes every production dependency, which those routes load from disk', () => {
    for (const pages of ['pages/api/merge.ts', 'src/pages/index.tsx']) {
      const dir = app({ ...guard, 'next.config.mjs': 'export default {};\n', [pages]: 'export default function Page() { return null; }\n' }, { next: '16.0.0' }, { build: 'next build' });
      wireProbes(dir, 'nextjs');
      expect(JSON.parse(text(dir, 'package.json')).scripts.build, pages).toBe('patchstack-connect probes instrument --include "*,profile:advisories,profile:nextjs,profile:next-externals" --best-effort && next build');
    }
    // An edge deploy target keeps to the advisory packages and the framework's profile.
    const edge = app({ ...guard, 'next.config.mjs': 'export default {};\n', 'pages/index.tsx': 'export default function Page() { return null; }\n', 'wrangler.toml': 'name = "app"\n' }, { next: '16.0.0' }, { build: 'next build' });
    wireProbes(edge, 'nextjs');
    expect(JSON.parse(text(edge, 'package.json')).scripts.build).not.toContain('"*,');
  });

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

  it("flag a Yarn Plug'n'Play install and a Next.js 14 config without the instrumentation hook in protect --check", () => {
    const pnp = app({ '.pnp.cjs': '' }, { express: '4' }, { start: 'node server.js' });
    wireProbes(pnp, 'express');
    const failing = probeChecks(pnp, false).filter((c) => !c.ok && !c.optional);
    expect(failing.map((c) => c.label)).toEqual(['the build or install adds dormant probes']);
    expect(failing[0]!.hint).toContain("Plug'n'Play");
    const fourteen = app({ 'next.config.mjs': "import { withPatchstackProbes } from '@patchstack/connect/probes';\nexport default withPatchstackProbes({});\n" }, { next: '14.2.35' }, { build: 'next build' });
    expect(probeChecks(fourteen, true).map((c) => [c.label, c.ok])).toContainEqual(['Next.js runs instrumentation.ts from the first request', false]);
    writeFileSync(path.join(fourteen, 'next.config.mjs'), "import { withPatchstackProbes } from '@patchstack/connect/probes';\nexport default withPatchstackProbes({ experimental: { instrumentationHook: true } });\n");
    expect(probeChecks(fourteen, true).every((c) => c.ok || c.optional)).toBe(true);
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
