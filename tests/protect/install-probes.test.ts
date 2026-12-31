import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NO_COMPILER, setCompilerLoader } from '../../src/probes/transform.js';
import { runProtect } from '../../src/protect/install/index.js';
import { VITE_CONFIG_FILES, conventionalViteConfigs, instrumentingWorkspaceApps, probeChecks, recordProbesOptOut, probeSetupLines, removeInstrumentStep, unwireProbes, wireProbes } from '../../src/protect/install/probes.js';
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
  it('fail the deploy check for an Angular app whose build makes a server', () => {
    const angular = JSON.stringify({ projects: { shop: { architect: { build: { options: { browser: 'src/main.ts', outputMode: 'server', ssr: { entry: 'src/server.ts' } } } } } } });
    const dir = app({ 'angular.json': angular }, { express: '5', '@angular/ssr': '22' }, { build: 'ng build && patchstack-connect probes instrument --best-effort', 'serve:ssr:shop': 'node dist/shop/server/server.mjs' });
    try {
      expect(probeChecks(dir, true).find((c) => c.label === "Angular's server build carries probes")).toMatchObject({ ok: false, deploy: true });
      writeFileSync(path.join(dir, 'angular.json'), angular.replace('"server"', '"static"'));
      expect(probeChecks(dir, true).some((c) => c.label === "Angular's server build carries probes")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wire a Qwik City Express app: the guard in its .tsx entry, the build plugin in the config its server build extends', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const base = "import { defineConfig, type UserConfig } from 'vite';\nimport { qwikVite } from '@builder.io/qwik/optimizer';\nimport { qwikCity } from '@builder.io/qwik-city/vite';\n\nexport default defineConfig(({ command, mode }): UserConfig => {\n  return {\n    plugins: [qwikCity(), qwikVite()],\n  };\n});\n";
    const dir = app(
      {
        'vite.config.ts': base,
        'adapters/express/vite.config.ts': "import { nodeServerAdapter } from '@builder.io/qwik-city/adapters/node-server/vite';\nimport { extendConfig } from '@builder.io/qwik-city/vite';\nimport baseConfig from '../../vite.config';\n\nexport default extendConfig(baseConfig, () => ({ build: { ssr: true }, plugins: [nodeServerAdapter({ name: 'express' })] }));\n",
        'src/entry.express.tsx': "import { createQwikCity } from '@builder.io/qwik-city/middleware/node';\nimport express from 'express';\nconst { router, notFound } = createQwikCity({});\nconst app = express();\napp.use(router);\napp.use(notFound);\napp.listen(3000);\n",
        'tsconfig.json': '{}\n',
      },
      { express: '4', '@builder.io/qwik': '1', '@builder.io/qwik-city': '1', vite: '7' },
      { build: 'qwik build', 'build.server': 'vite build -c adapters/express/vite.config.ts', serve: 'node server/entry.express' },
    );
    try {
      expect(runProtect(dir, { probes: true })).toMatchObject({ status: 'wired', adapter: 'express' });
      expect(text(dir, 'src/entry.express.tsx')).toContain('app.use(patchstackMiddleware);');
      expect(text(dir, 'vite.config.ts')).toContain('plugins: [qwikCity(), qwikVite(), patchstackProbes()]');
      expect(text(dir, 'vite.config.ts')).not.toContain('patchstackProbeOriginals');
      expect(text(dir, 'adapters/express/vite.config.ts')).not.toContain('patchstack');
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
    // A function body that ends in its one `return {...}` is edited too; one that returns more than once stays
    // a step to do by hand.
    const block = app({ 'vite.config.ts': "import { defineConfig } from 'vite';\nexport default defineConfig(async () => {\n  const port = 8080;\n  return { server: { port }, plugins: [] };\n});\n" });
    expect(wireProbes(block, 'tanstack-start').changed).toContain('vite.config.ts');
    expect(text(block, 'vite.config.ts')).toContain('plugins: [patchstackProbes()]');
    const branches = app({ 'vite.config.ts': "import { defineConfig } from 'vite';\nexport default defineConfig(({ mode }) => {\n  if (mode === 'test') return { plugins: [] };\n  return { plugins: [] };\n});\n" });
    expect(wireProbes(branches, 'tanstack-start').hint).toMatch(/not in a shape this can edit/);
  });

  it('add the Vite plugin to an Astro config\'s vite key, which runs its server bundle through Vite, and take it out again', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const shapes = [
        // No `vite` key: one is added.
        ["export default defineConfig({ adapter: node({ mode: 'standalone' }) });\n", "export default defineConfig({ vite: { plugins: [patchstackProbes()] }, adapter: node({ mode: 'standalone' }) });\n"],
        // A `vite` key with plugins of its own.
        ["export default defineConfig({ vite: { plugins: [tailwind()] }, adapter: node({ mode: 'standalone' }) });\n", "export default defineConfig({ vite: { plugins: [tailwind(), patchstackProbes()] }, adapter: node({ mode: 'standalone' }) });\n"],
        // A `vite` key without plugins.
        ["export default defineConfig({ vite: { ssr: { noExternal: ['x'] } } });\n", "export default defineConfig({ vite: { plugins: [patchstackProbes()], ssr: { noExternal: ['x'] } } });\n"],
        // The config exported through a constant.
        ["const config = defineConfig({ adapter: node({ mode: 'standalone' }) });\nexport default config;\n", "const config = defineConfig({ vite: { plugins: [patchstackProbes()] }, adapter: node({ mode: 'standalone' }) });\nexport default config;\n"],
      ];
      const head = "import { defineConfig } from 'astro/config';\nimport node from '@astrojs/node';\n";
      for (const [before, after] of shapes) {
        const dir = app({ 'astro.config.mjs': head + before }, { astro: '5', '@astrojs/node': '9' }, { build: 'astro build', start: 'node dist/server/entry.mjs' });
        try {
          expect(wireProbes(dir, 'astro').manual ?? []).toEqual([]);
          expect(text(dir, 'astro.config.mjs')).toBe(`${head}import { patchstackProbes } from '@patchstack/connect/probes';\n${after}`);
          expect(wireProbes(dir, 'astro').changed).not.toContain('astro.config.mjs');
          expect(probeChecks(dir, false).map((check) => check.label)).toContain('probes: added by the Vite build plugin in astro.config.mjs to the server bundle; the dependencies it leaves external by the `build` script (skipped by platform build commands of their own on Vercel, Netlify, Railway, Render and the like)');
          expect(unwireProbes(dir).changed).toContain('astro.config.mjs');
          expect(text(dir, 'astro.config.mjs')).toBe(head + before);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      log.mockRestore();
    }
  });

  it('edit a Vite or Nuxt config exported through a constant (`const config = defineConfig({...}); export default config`)', () => {
    const vite = "import { defineConfig } from 'vite'\nimport { tanstackStart } from '@tanstack/react-start/plugin/vite'\n\nconst config = defineConfig({\n  plugins: [\n    tanstackStart(),\n  ],\n})\n\nexport default config\n";
    const dir = app({ 'vite.config.ts': vite });
    expect(wireProbes(dir, 'tanstack-start').changed).toContain('vite.config.ts');
    expect(text(dir, 'vite.config.ts')).toContain('    tanstackStart(), patchstackProbes(),\n');
    unwireProbes(dir);
    expect(text(dir, 'vite.config.ts')).toBe(vite);
    const nuxt = 'const config = defineNuxtConfig({ modules: [] });\nexport default config;\n';
    const other = app({ 'nuxt.config.ts': nuxt });
    wireProbes(other, 'nuxt');
    expect(text(other, 'nuxt.config.ts')).toContain('defineNuxtConfig({ modules: [patchstackProbesNuxt()] })');
    unwireProbes(other);
    expect(text(other, 'nuxt.config.ts')).toBe(nuxt);
    // A name that is not one top-level constant stays a step to do by hand.
    const loose = app({ 'vite.config.ts': 'let config = { plugins: [] };\nexport default config;\n' });
    expect(wireProbes(loose, 'tanstack-start').hint).toMatch(/not in a shape this can edit/);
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

  it('leave next out of the step where OpenNext rewrites its server files, say so in --check, and keep it on removal', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = app({ 'next.config.ts': 'export default {};\n', 'app/page.tsx': 'export default function Page() { return null; }\n' },
      { next: '16.0.0', '@opennextjs/cloudflare': '1.21.2' }, { build: 'next build', preview: 'opennextjs-cloudflare build && opennextjs-cloudflare preview' });
    try {
      wireProbes(dir, 'nextjs');
      const build = JSON.parse(text(dir, 'package.json')).scripts.build;
      expect(build).toMatch(/patchstack-connect probes instrument --include "[^"]*profile:nextjs[^"]*" --exclude next --best-effort && next build/);
      // Again: the step stays as it is.
      expect(wireProbes(dir, 'nextjs').changed).not.toContain('package.json');
      const note = probeChecks(dir, false).find((check) => check.label === 'Next.js itself carries no probes on OpenNext');
      expect(note).toMatchObject({ ok: true, info: true });
      expect(note?.hint).toContain('probe rules on Next.js itself do not apply');
      // Without OpenNext, next keeps its probes and there is no note.
      const plain = app({ 'next.config.ts': 'export default {};\n', 'app/page.tsx': 'export default function Page() { return null; }\n' }, { next: '16.0.0' }, { build: 'next build' });
      wireProbes(plain, 'nextjs');
      expect(JSON.parse(text(plain, 'package.json')).scripts.build).not.toContain('--exclude');
      expect(probeChecks(plain, false).some((check) => check.label.includes('OpenNext'))).toBe(false);
      // The step this wrote is the step removal takes out.
      unwireProbes(dir);
      expect(JSON.parse(text(dir, 'package.json')).scripts.build).toBe('next build');
    } finally {
      log.mockRestore();
    }
  });

  it('fail --check on OpenNext while the step still instruments next, and find OpenNext from its config in a workspace app', () => {
    const files = { 'next.config.ts': 'export default {};\n', 'app/page.tsx': 'export default function Page() { return null; }\n' };
    // A step an earlier installer wrote, naming packages, is kept as it is: --check says next is still in it.
    const named = app(files, { next: '16.0.0', '@opennextjs/cloudflare': '1.21.2' },
      { build: 'patchstack-connect probes instrument --include "profile:advisories,next,lodash" --best-effort && next build' });
    const check = probeChecks(named, false).find((c) => c.label === 'the probe step leaves next out on OpenNext');
    expect(check).toMatchObject({ ok: false });
    expect(check?.hint).toContain('--exclude next');
    // The dependency at the workspace root: the app's open-next.config.ts still gets next left out.
    const member = app({ ...files, 'open-next.config.ts': 'export default {};\n' }, { next: '16.0.0' }, { build: 'next build' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      wireProbes(member, 'nextjs');
    } finally {
      log.mockRestore();
    }
    expect(JSON.parse(text(member, 'package.json')).scripts.build).toContain('--exclude next');
  });

  it('say on OpenNext that probe rules block in route handlers and only report in pages and server actions', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const files = { 'next.config.ts': 'export default {};\n', 'app/page.tsx': 'export default function Page() { return null; }\n' };
    const dir = app(files, { next: '16.0.0', '@opennextjs/cloudflare': '1.21.2' }, { build: 'next build' });
    const plain = app(files, { next: '16.0.0' }, { build: 'next build' });
    try {
      wireProbes(dir, 'nextjs');
      expect(log.mock.calls.flat().join('\n')).toContain('in pages and server actions, which OpenNext runs after the proxy has handed the request on, a match is reported');
      const line = probeChecks(dir, false).find((check) => check.label === 'on OpenNext, probe rules block in route handlers only');
      expect(line).toMatchObject({ ok: true, info: true });
      wireProbes(plain, 'nextjs');
      expect(probeChecks(plain, false).some((check) => check.label.includes('OpenNext'))).toBe(false);
    } finally {
      log.mockRestore();
    }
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
      const wired = wireProbes(spa, 'generic');
      expect(wired.changed).toEqual(['package.json', 'vite.config.mjs']);
      // Connect cannot be loaded from it here: it gets Connect as a dev dependency, and a config that reads
      // the originals.
      expect(wired.manual).toEqual([expect.stringContaining('commit the lockfile, so web can load @patchstack/connect')]);
      expect(JSON.parse(text(spa, 'package.json')).devDependencies).toHaveProperty(['@patchstack/connect']);
      expect(text(spa, 'vite.config.mjs')).toContain('patchstackProbeOriginals()');
      // Its own step goes, and what it instrumented at the root is put back.
      expect(JSON.parse(text(spa, 'package.json')).scripts.build).toBe('vite build');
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

  it('name in protect --check how the probes get into production, one line per project', () => {
    const mechanism = (dir: string) => probeChecks(dir, false).filter((c) => c.label.startsWith('probes: ')).map((c) => [c.label, c.ok]);
    const vitePlugin = "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n";
    // An Express server whose guard installs the load-time hooks: no script needs to run.
    const express = app({ 'patchstack/guard.cjs': 'const { startGuardProbeRules } = require("@patchstack/connect/protect");\nstartGuardProbeRules(psOptions());\n' }, { express: '4' }, { start: 'node server.js' });
    wireProbes(express, 'express');
    expect(mechanism(express)).toEqual([[expect.stringMatching(/^probes: added at load time by the guard import \(patchstack\/guard\.cjs\) to the dependencies loaded after it, where the step did not run; on disk by the `postinstall` script where it runs$/), true]]);
    // The guard alone, with no step and no record: probes are not set up, and the hooks stay out.
    const GUARD = { 'patchstack/guard.cjs': 'startGuardProbeRules(psOptions());\n' };
    const guardOnly = app(GUARD, { express: '4' }, { start: 'node server.js' });
    expect(mechanism(guardOnly)).toEqual([]);
    // `"probes": { "enabled": true }` sets them up without the step.
    writeFileSync(path.join(guardOnly, '.patchstackrc.json'), JSON.stringify({ siteUuid: 'x', probes: { include: ['a'], enabled: true } }));
    expect(mechanism(guardOnly)).toEqual([['probes: added at load time by the guard import (patchstack/guard.cjs) to the dependencies loaded after it, where the step did not run', true]]);
    expect(probeChecks(guardOnly, false).filter((c) => !c.ok && !c.optional)).toEqual([]);
    // `--no-probes` or `--remove-probes` recorded the opt-out: the guard's hooks are no mechanism, and other settings stay.
    expect(recordProbesOptOut(guardOnly, true)).toBe(true);
    expect(recordProbesOptOut(guardOnly, true)).toBe(false);
    expect(JSON.parse(text(guardOnly, '.patchstackrc.json'))).toEqual({ siteUuid: 'x', probes: { include: ['a'], enabled: false } });
    expect(mechanism(guardOnly)).toEqual([]);
    expect(recordProbesOptOut(guardOnly, false)).toBe(true);
    expect(JSON.parse(text(guardOnly, '.patchstackrc.json'))).toEqual({ siteUuid: 'x', probes: { include: ['a'] } });
    // An ES module entry: its static imports load before the guard, so a deploy that skips the step stays a ✗.
    const POSTINSTALL = { start: 'node server.js', postinstall: 'patchstack-connect probes instrument --best-effort' };
    const vercel = { 'vercel.json': '{"installCommand":"npm ci --ignore-scripts"}' };
    const esm = app({ 'patchstack/guard.js': GUARD['patchstack/guard.cjs'], ...vercel }, { express: '4' }, POSTINSTALL);
    const pkg = JSON.parse(text(esm, 'package.json'));
    writeFileSync(path.join(esm, 'package.json'), JSON.stringify({ ...pkg, type: 'module' }));
    expect(mechanism(esm)[0][0]).toMatch(/^probes: added at load time by the guard import \(patchstack\/guard\.js\) where the step did not run, to the dependencies loaded after it; the ES module entry's static imports load before it, and get them only from the `postinstall` script/);
    expect(probeChecks(esm, false).find((c) => c.label.startsWith('the deploy runs'))).toMatchObject({ ok: false, deploy: true });
    // The same app with a CommonJS guard: the hooks cover it, and the skipped step is a note.
    const cjs = app({ ...GUARD, ...vercel }, { express: '4' }, POSTINSTALL);
    expect(probeChecks(cjs, false).find((c) => c.label.startsWith('the deploy runs'))).toMatchObject({ ok: false, optional: true });
    // A guard written by hand, without the call: the script alone, with what skips it.
    const older = app({ 'patchstack/guard.cjs': 'require("@patchstack/connect/protect");\n' }, { express: '4' }, { start: 'node server.js' });
    wireProbes(older, 'express');
    expect(mechanism(older)[0][0]).toMatch(/^probes: added only by the `postinstall` script \(skipped by `--ignore-scripts`, .*platform install commands of their own\)$/);
    // A Vite server build: the plugin, and the script for the dependencies it leaves external.
    const vite = app({ 'vite.config.ts': vitePlugin }, { vite: '6' }, { build: 'patchstack-connect probes instrument --best-effort && vite build' });
    expect(mechanism(vite)[0][0]).toMatch(/^probes: added by the Vite build plugin in vite\.config\.ts to the server bundle; the dependencies it leaves external by the `build` script \(skipped by platform build commands of their own on Vercel, Netlify, Railway, Render and the like\)$/);
    const nuxt = app({ 'nuxt.config.ts': "import { patchstackProbesNuxt } from '@patchstack/connect/probes';\nexport default { modules: [patchstackProbesNuxt()] };\n" }, { nuxt: '3' });
    expect(mechanism(nuxt)[0][0]).toMatch(/^probes: added by the Nuxt module in nuxt\.config/);
    // Nothing set up: no mechanism line.
    expect(mechanism(app({}, { express: '4' }, { start: 'node server.js' }))).toEqual([]);
  });

  it('say in protect --check whether the build adds probes and whether node_modules carries them', () => {
    const bare = app({}, { express: '4' }, { start: 'node server.js' });
    // A project with no probe step and no opt-out recorded: nothing shows its deploy carries probes, so the
    // line fails `--strict` (a `!`, optional otherwise), and says how to add them or record the opt-out.
    const notSetUp = probeChecks(bare, false);
    expect(notSetUp.map((c) => [c.label, c.ok, c.info, c.optional, c.deploy])).toEqual([['dormant probes are optional and not set up', false, undefined, true, true]]);
    expect(notSetUp[0].hint).toMatch(/npx @patchstack\/connect protect.*--no-probes/);
    // With the opt-out recorded (`protect --no-probes`), it is information, and nothing fails.
    writeFileSync(path.join(bare, '.patchstackrc.json'), JSON.stringify({ probes: { enabled: false } }));
    expect(probeChecks(bare, false).map((c) => [c.label, c.ok, c.info])).toEqual([['dormant probes are optional and not set up', true, true]]);
    rmSync(path.join(bare, '.patchstackrc.json'));
    // Set up on disk only: what the install still has to do is said.
    expect(probeChecks(bare, true).map((c) => [c.label, c.ok])).toEqual([
      ['the build or install adds dormant probes', false],
      ['node_modules carries probes now', true],
      // No guard is wired, and no starter written, as an earlier version left it.
      ['no source file imports the guard, and the probes in node_modules do not start themselves yet', false],
      ['a TypeScript compiler the probe transform can use', true],
    ]);
    wireProbes(bare, 'express');
    expect(probeChecks(bare, true).filter((c) => !c.ok || c.group !== 'probes').map((c) => c.label)).toEqual(['no source file imports the guard, and the probes in node_modules do not start themselves yet']);
    const vite = app({ 'vite.config.ts': "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n" }, { vite: '6' });
    // A build plugin in the config adds probes at the next build: before one has run, nothing carries them.
    const before = probeChecks(vite, false).find((c) => c.label.startsWith('node_modules carries'))!;
    // The line says what is missing, not what would be there: `! node_modules carries no probes yet`.
    expect([before.label, before.ok, before.optional]).toEqual(['node_modules carries no probes yet', false, true]);
    expect(before.hint).toMatch(/^the next build adds them/);
    // Once a build with the plugin has written its probe map beside the output, they are there.
    mkdirSync(path.join(vite, 'dist', 'server'), { recursive: true });
    writeFileSync(path.join(vite, 'dist', 'server', 'patchstack-probes.json'), '{}');
    expect(probeChecks(vite, false).every((c) => c.ok)).toBe(true);
    // A Next.js build under Turbopack leaves it in .next/server/chunks.
    const next = app({ 'next.config.mjs': "import { withPatchstackProbes } from '@patchstack/connect/probes';\nexport default withPatchstackProbes({});\n" }, { next: '15.0.0' });
    expect(probeChecks(next, false).find((c) => c.label.startsWith('node_modules carries'))!.ok).toBe(false);
    mkdirSync(path.join(next, '.next', 'server', 'chunks'), { recursive: true });
    writeFileSync(path.join(next, '.next', 'server', 'chunks', 'patchstack-probes.json'), '{}');
    expect(probeChecks(next, false).find((c) => c.label.startsWith('node_modules carries'))).toMatchObject({ label: 'node_modules carries probes now', ok: true });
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
    // Not set up, with no opt-out recorded: said, with how to add them or record the opt-out.
    expect(probeSetupLines(app({}, { express: '4' }, { start: 'node server.js' }), false)).toEqual([
      'dormant probes: not set up: no build or install step adds them. Run `npx @patchstack/connect protect` again, or `npx @patchstack/connect protect --no-probes` if this app goes without them.',
    ]);
    // A postinstall step: the next install adds them.
    const postinstall = app({}, { express: '4' }, { postinstall: 'patchstack-connect probes instrument' });
    expect(probeSetupLines(postinstall, false)).toEqual([
      `dormant probes: set up. They are added to your dependencies on the next install (postinstall runs \`probes instrument\`). ${instrumentNow}`,
    ]);
    // Yarn 1 skips postinstall on an install that changes nothing.
    writeFileSync(path.join(postinstall, 'yarn.lock'), '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n');
    expect(probeSetupLines(postinstall, false)[0]).toMatch(/Yarn 1 runs postinstall only on an install that changes something, so run `npx @patchstack\/connect probes instrument` now/);
    expect(probeChecks(postinstall, false).find((check) => check.label.startsWith('node_modules carries'))?.hint).toMatch(/^Yarn 1 runs postinstall only on an install that changes something/);
    // A step after the build: the next build adds them.
    const build = app({}, { express: '4' }, { build: 'tsc && patchstack-connect probes instrument' });
    expect(probeSetupLines(build, false)).toEqual([
      `dormant probes: set up. They are added to your dependencies on the next build (the build script runs \`probes instrument\`). ${instrumentNow}`,
    ]);
    // A step in another lifecycle script the package manager runs.
    const own = app({}, { express: '4' }, { prepare: 'patchstack-connect probes instrument' });
    expect(probeSetupLines(own, false)[0]).toBe(`dormant probes: set up. They are added to your dependencies when the \`prepare\` script runs. ${instrumentNow}`);
    // A step in a script only run by hand sets nothing up.
    expect(probeSetupLines(app({}, { express: '4' }, { 'deps:probes': 'patchstack-connect probes instrument' }), false)).toEqual([
      expect.stringContaining('dormant probes: not set up'),
    ]);
    // A build plugin: the next build adds them.
    const vite = app({ 'vite.config.ts': "import { patchstackProbes } from '@patchstack/connect/probes';\nexport default { plugins: [patchstackProbes()] };\n" }, { vite: '6' });
    expect(probeSetupLines(vite, false)).toEqual(['dormant probes: set up. The next build adds them (the Connect build plugin in the build config).']);
    // In node_modules now, and added again by the step: ready.
    expect(probeSetupLines(postinstall, true)).toEqual(['dormant probes: ready. Your dependencies carry them now.']);
    // In node_modules now, but nothing adds them again.
    const byHand = app({}, { express: '4' }, { start: 'node server.js' });
    expect(probeSetupLines(byHand, true)).toEqual([
      'dormant probes: node_modules carries them now, but nothing in the build or install adds them again after the next install. Run `npx @patchstack/connect protect` again, or add `npx @patchstack/connect probes instrument` after install, or after the build with `npx @patchstack/connect probes restore` before it.',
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
    expect(hook).toContain('const guard = (await import("./patchstack.next")).getPatchstackProtection().catch(() => {});');
    // Only a hosted function, which a request starts, waits for the first rules.
    expect(hook).toContain('if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) await guard;');
    expect(hook).toContain('} catch (error) {');
    expect(wireProbes(dir, 'nextjs').changed).toEqual([]);
    // The block an earlier version wrote, which waited nowhere, becomes this one.
    const earlier = hook.replace('const guard = (await', 'void (await').replace(/\n *\/\/ A function starts[^\n]*\n[^\n]*await guard;/, '');
    expect(earlier).not.toContain('await guard');
    writeFileSync(path.join(dir, 'instrumentation.ts'), earlier);
    expect(wireProbes(dir, 'nextjs').changed).toEqual(['instrumentation.ts']);
    expect(text(dir, 'instrumentation.ts')).toBe(hook);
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
    // Once installed, the step runs the installed CLI, not a published copy of the same version; the pinned step moves to it.
    mkdirSync(path.join(fresh, 'node_modules', '@patchstack', 'connect', 'dist'), { recursive: true });
    writeFileSync(path.join(fresh, 'node_modules', '@patchstack', 'connect', 'dist', 'cli.js'), '');
    expect(wireProbes(fresh, 'generic').changed).toEqual(['deno.json']);
    expect(JSON.parse(text(fresh, 'deno.json')).tasks.start).toBe('deno run -A ./node_modules/@patchstack/connect/dist/cli.js probes instrument --best-effort && deno run -A main.ts');
    expect(wireProbes(fresh, 'generic').changed).toEqual([]);
    expect(unwireProbes(fresh).changed).toEqual(['deno.json']);
    expect(JSON.parse(text(fresh, 'deno.json')).tasks.start).toBe('deno run -A main.ts');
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

  it('leave a vite command that names its own config or project root as a step to do by hand', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const command of ['vite --config tools/dev.mjs', 'vite build -c tools/build.ts', 'vite build --config=tools/build.ts', 'vite web', 'pnpm exec vite build web', 'cd web && vite build']) {
        const dir = app({ 'vite.config.ts': esm }, { vite: '5' }, { dev: 'vite', build: command });
        const result = wireProbes(dir, 'react-router');
        expect(result.changed, command).not.toContain('vite.config.ts');
        expect(result.manual, command).toEqual([expect.stringContaining(`a script runs \`${command}\`, which names its own config or project root`)]);
        expect(result.manual![0]).toContain('patchstackProbes()');
        expect(text(dir, 'vite.config.ts')).toBe(esm);
        rmSync(dir, { recursive: true, force: true });
      }
      // A flag's value is not a root: the conventional config is wired.
      const dir = app({ 'vite.config.ts': esm }, { vite: '5' }, { dev: 'vite --port 5173', build: 'vite build --mode production' });
      const result = wireProbes(dir, 'react-router');
      expect(result.changed).toContain('vite.config.ts');
      expect(result.manual ?? []).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
      // A `--config` naming the file Vite reads anyway is the conventional config: it is wired.
      for (const command of ['vite build --config vite.config.ts', 'vite build -c ./vite.config.ts', 'vite build --config=vite.config.ts']) {
        const named = app({ 'vite.config.ts': esm }, { vite: '5' }, { dev: 'vite --config vite.config.ts --host 0.0.0.0', build: command });
        const wired = wireProbes(named, 'react-router');
        expect(wired.changed, command).toContain('vite.config.ts');
        expect(wired.manual ?? [], command).toEqual([]);
        rmSync(named, { recursive: true, force: true });
      }
    } finally {
      log.mockRestore();
    }
  });

  it('add the esbuild plugin last to the one build for Node in a build file the build script runs, once', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const build = [
      'import { build as esbuild } from "esbuild";',
      'import pino from "esbuild-plugin-pino";',
      '',
      'await esbuild({',
      '  entryPoints: ["src/index.ts"], platform: "node", bundle: true, format: "esm", outdir: "dist",',
      '  plugins: [',
      '    pino({ transports: ["pino-pretty"] })',
      '  ],',
      '});',
      '',
    ].join('\n');
    const dir = app({ 'build.mjs': build, 'src/index.ts': 'import express from "express";\nexpress().listen(3000);\n' }, { express: '5', esbuild: '0.25' }, { build: 'node ./build.mjs', start: 'node dist/index.mjs' });
    try {
      const wired = wireProbes(dir, 'express');
      expect(wired.changed).toContain('build.mjs');
      expect(text(dir, 'build.mjs')).toContain("import pino from \"esbuild-plugin-pino\";\nimport { patchstackProbesEsbuild } from '@patchstack/connect/probes';\n");
      expect(text(dir, 'build.mjs')).toContain('pino({ transports: ["pino-pretty"] }), patchstackProbesEsbuild()\n  ],');
      expect(wireProbes(dir, 'express').changed).not.toContain('build.mjs');
      // Removal takes out exactly what was added, so the build runs once Connect is uninstalled.
      expect(unwireProbes(dir).changed).toContain('build.mjs');
      expect(text(dir, 'build.mjs')).toBe(build);
      // No `plugins` yet, in a CommonJS build file: both added.
      writeFileSync(path.join(dir, 'build.cjs'), 'const esbuild = require("esbuild");\nesbuild.build({ bundle: true, platform: "node", entryPoints: ["src/index.ts"], outfile: "dist/index.cjs" });\n');
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { express: '5' }, scripts: { build: 'node build.cjs' } }));
      wireProbes(dir, 'express');
      expect(text(dir, 'build.cjs')).toBe("const { patchstackProbesEsbuild } = require('@patchstack/connect/probes');\nconst esbuild = require(\"esbuild\");\nesbuild.build({ plugins: [patchstackProbesEsbuild()], bundle: true, platform: \"node\", entryPoints: [\"src/index.ts\"], outfile: \"dist/index.cjs\" });\n");
      const cjs = 'const esbuild = require("esbuild");\nesbuild.build({ bundle: true, platform: "node", entryPoints: ["src/index.ts"], outfile: "dist/index.cjs" });\n';
      unwireProbes(dir);
      expect(text(dir, 'build.cjs')).toBe(cjs);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leave a build file with more than one build for Node to the hand, with the lines to add', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const build = 'import * as esbuild from "esbuild";\nfor (const entry of ["a", "b"]) await esbuild.build({ bundle: true, platform: "node", entryPoints: [entry] });\nawait esbuild.build({ bundle: true, platform: "node", entryPoints: ["c"] });\n';
    const dir = app({ 'scripts/build.mjs': build }, { express: '5' }, { build: 'node scripts/build.mjs' });
    try {
      const wired = wireProbes(dir, 'express');
      expect(text(dir, 'scripts/build.mjs')).toBe(build);
      expect(wired.manual).toEqual(expect.arrayContaining([expect.stringContaining("scripts/build.mjs bundles the server with esbuild, and it has more than one build for Node; add `import { patchstackProbesEsbuild } from '@patchstack/connect/probes';`")]));
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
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
