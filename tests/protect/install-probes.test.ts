import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProtect } from '../../src/protect/install/index.js';
import { wireProbes } from '../../src/protect/install/probes.js';

// `protect --probes`: dormant probes added to the app's build config, only when asked for.
function app(files: Record<string, string>, deps: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-probes-install-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: deps }));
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
    expect(wireProbes(dir, 'tanstack-start')).toEqual({ changed: ['vite.config.ts'], hint: null });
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
    expect(text(cjs, 'next.config.js')).toBe("/** @type {import('next').NextConfig} */\nconst { withPatchstackProbes } = require('@patchstack/connect/probes');\nmodule.exports = withPatchstackProbes({ reactStrictMode: true });\n");
  });

  it('leave a Next.js config function or wrapper call alone, and keep use strict first', () => {
    const fn = "module.exports = (phase, { defaultConfig }) => ({ ...defaultConfig, reactStrictMode: true });\n";
    const dir = app({ 'next.config.js': fn });
    const result = wireProbes(dir, 'nextjs');
    expect(result.changed).toEqual([]);
    expect(result.hint).toContain('withPatchstackProbes');
    expect(text(dir, 'next.config.js')).toBe(fn);
    const call = app({ 'next.config.mjs': "import withX from 'x';\nexport default withX({});\n" });
    expect(wireProbes(call, 'nextjs').changed).toEqual([]);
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
    const result = wireProbes(dir, 'sveltekit');
    expect(result.changed).toEqual([]);
    expect(result.hint).toContain('patchstackProbes()');
    expect(text(dir, 'vite.config.ts')).toBe(source);
    expect(wireProbes(dir, 'express').hint).toContain('probes instrument');
  });

  it('change no build config unless asked', () => {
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
});
