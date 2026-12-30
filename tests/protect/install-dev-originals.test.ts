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
      const carries = probeChecks(dir, false).find((check) => check.label === 'node_modules carries probes now');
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

  it('is a step to do by hand for Astro, whose Vite plugins sit under its vite key', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const config = "import { defineConfig } from 'astro/config';\nimport node from '@astrojs/node';\nexport default defineConfig({ output: 'server', adapter: node({ mode: 'standalone' }) });\n";
    const dir = app({ 'astro.config.mjs': config, 'src/pages/index.astro': '<h1>x</h1>\n' }, { astro: '5', '@astrojs/node': '9' }, { dev: 'astro dev', build: 'astro build', start: 'node dist/server/entry.mjs' });
    try {
      const wired = wireProbes(dir, 'astro');
      expect(wired.manual).toEqual([expect.stringMatching(/patchstackProbeOriginals\(\).*vite\.plugins.*astro\.config\.mjs/)]);
      expect(text(dir, 'astro.config.mjs')).toBe(config);
      // Once it is there, the step is no longer listed.
      writeFileSync(path.join(dir, 'astro.config.mjs'), config.replace("output: 'server',", "output: 'server', vite: { plugins: [patchstackProbeOriginals()] },"));
      expect(wireProbes(dir, 'astro').manual ?? []).toEqual([]);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
