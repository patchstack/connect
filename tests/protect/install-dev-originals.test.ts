import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { probeChecks, unwireProbes, wireProbes } from '../../src/protect/install/probes.js';

// A package whose server runs from node_modules and whose Vite dev server serves a client from the same
// node_modules: after a build, the step leaves the dependencies instrumented, so the dev server is given
// the plugin that sends the browser the originals.
function app(files: Record<string, string>, deps: Record<string, string>, scripts: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ps-probes-dev-originals-'));
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), body);
  }
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { '@patchstack/connect': '1', ...deps }, scripts }, null, 2) + '\n');
  return dir;
}
const text = (dir: string, file: string) => readFileSync(path.join(dir, file), 'utf8');

describe('a Vite dev server beside a server in one package', () => {
  it('gets the plugin that reads the originals, once, and loses it on removal', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nexport default defineConfig({ plugins: [react()] });\n";
    const dir = app(
      { 'vite.config.mjs': config, 'server.js': "const express = require('express');\nexpress().listen(3000);\n", 'index.html': '<script type="module" src="/src/main.jsx"></script>\n', 'src/main.jsx': 'export {};\n' },
      { express: '4', react: '19', vite: '7' },
      { dev: 'vite', build: 'vite build', start: 'node server.js' },
    );
    try {
      const wired = wireProbes(dir, 'express');
      expect(wired.changed).toEqual(expect.arrayContaining(['vite.config.mjs', 'package.json']));
      expect(text(dir, 'vite.config.mjs')).toContain('plugins: [react(), patchstackProbeOriginals()]');
      expect(JSON.parse(text(dir, 'package.json')).scripts.build).toMatch(/vite build && patchstack-connect probes instrument/);
      // The build script adds the probes, not the plugin, which only reads the originals.
      const carries = probeChecks(dir, false).find((check) => check.label.startsWith('node_modules carries'));
      expect(carries?.said).toMatch(/the build script runs `probes instrument`/);
      expect(carries?.hint).not.toMatch(/plugin/);
      // Again: nothing changes.
      expect(wireProbes(dir, 'express').changed).toEqual([]);
      expect(unwireProbes(dir).changed).toEqual(expect.arrayContaining(['vite.config.mjs']));
      expect(text(dir, 'vite.config.mjs')).toBe(config);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gets the build plugin where the same config builds the server too, and --check fails the plugin that reads the originals there', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nexport default defineConfig({ plugins: [react()], ssr: { noExternal: true } });\n";
    const dir = app(
      { 'vite.config.ts': config, 'src/server/entry.ts': "import express from 'express';\nexpress().listen(3000);\n", 'index.html': '<script type="module" src="/src/main.tsx"></script>\n', 'src/main.tsx': 'export {};\n' },
      { express: '5', react: '19', vite: '6' },
      { dev: 'vite', build: 'vite build && vite build --ssr src/server/entry.ts' },
    );
    try {
      wireProbes(dir, 'express');
      expect(text(dir, 'vite.config.ts')).toContain('plugins: [react(), patchstackProbes()]');
      expect(text(dir, 'vite.config.ts')).not.toContain('patchstackProbeOriginals');
      expect(probeChecks(dir, false).find((check) => check.label === 'the Vite build of the server adds probes')).toBeUndefined();
      // The plugin an earlier protect put there: --check fails it, and protect swaps it for the build plugin.
      writeFileSync(path.join(dir, 'vite.config.ts'), config.replace('plugins: [react()]', 'plugins: [react(), patchstackProbeOriginals()]').replace("from 'vite';\n", "from 'vite';\nimport { patchstackProbeOriginals } from '@patchstack/connect/probes';\n"));
      expect(probeChecks(dir, false).find((check) => check.label === 'the Vite build of the server adds probes')).toMatchObject({ ok: false, deploy: true });
      wireProbes(dir, 'express');
      expect(text(dir, 'vite.config.ts')).toContain('patchstackProbes()');
      expect(text(dir, 'vite.config.ts')).not.toContain('patchstackProbeOriginals()');
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is no step of its own for Astro: the build plugin in its vite key sends the browser the originals', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'astro/config';\nimport node from '@astrojs/node';\nexport default defineConfig({ output: 'server', vite: { plugins: [patchstackProbeOriginals()] }, adapter: node({ mode: 'standalone' }) });\n";
    const dir = app({ 'astro.config.mjs': config, 'src/pages/index.astro': '<h1>x</h1>\n' }, { astro: '5', '@astrojs/node': '9' }, { dev: 'astro dev', build: 'astro build', start: 'node dist/server/entry.mjs' });
    try {
      const wired = wireProbes(dir, 'astro');
      expect(wired.manual ?? []).toEqual([]);
      // The plugin that only reads the originals gives way to the one that adds the probes.
      expect(text(dir, 'astro.config.mjs')).toContain('vite: { plugins: [patchstackProbes()] }');
      expect(text(dir, 'astro.config.mjs')).not.toContain('patchstackProbeOriginals');
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
