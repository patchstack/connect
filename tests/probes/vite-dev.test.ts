import { describe, it, expect } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { patchstackProbeOriginals, patchstackProbes } from '../../src/probes/vite.js';
import { wireProbes } from '../../src/protect/install/probes.js';
import { scratchDir } from './helpers.js';

// Under `vite dev`, what the browser loads takes the originals of the dependencies `probes instrument`
// changed on disk, whether Vite prebundles them or serves them as they are; the server side keeps probes.

const ORIGINAL = 'export function parse(s) { return String(s).split("&"); }\n';

function project(root: string): void {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'web', private: true, type: 'module', dependencies: { lib: '1.0.0' } }),
    'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
    'node_modules/lib/index.js': ORIGINAL,
    'entry.mjs': "import { parse } from 'lib';\nexport const parts = parse('a&b');\n",
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  expect(instrumentOnDisk(root, {}).instrumented).toBe(1);
  expect(readFileSync(join(root, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
}

async function devServer(root: string, prebundle: boolean, plugin: () => unknown = patchstackProbes) {
  const { createServer } = await import('vite');
  return createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    cacheDir: join(root, '.vite'),
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: prebundle ? { include: ['lib'], noDiscovery: true } : { exclude: ['lib'], noDiscovery: true },
    plugins: [plugin() as never],
  });
}

/** The URL the browser's copy of `entry.mjs` imports lib from, and what it gets there. */
async function browserLib(server: Awaited<ReturnType<typeof devServer>>): Promise<{ url: string; code: string }> {
  const entry = await server.environments.client.transformRequest('/entry.mjs');
  const url = /from\s+["']([^"']*lib[^"']*)["']/.exec(entry!.code)?.[1];
  expect(url, entry!.code).toBeTruthy();
  const lib = await server.environments.client.transformRequest(url!);
  return { url: url!, code: lib!.code };
}

describe('the Vite plugin under vite dev', () => {
  it('gives the browser the originals, prebundled or served as they are, and leaves the server side its probes', async () => {
    for (const prebundle of [true, false]) {
      const scratch = scratchDir(`vite-dev-${prebundle ? 'prebundle' : 'plain'}`);
      const root = scratch.dir;
      project(root);
      const server = await devServer(root, prebundle);
      try {
        const { url, code } = await browserLib(server);
        expect(url).toMatch(prebundle ? /\.vite\/deps\// : /node_modules\/lib\//);
        expect(code).toContain('split("&")');
        expect(code, `browser, ${prebundle ? 'prebundled' : 'served as it is'}`).not.toContain('__patchstack_probes');
        const ssr = await server.environments.ssr.transformRequest(join(root, 'node_modules', 'lib', 'index.js'));
        expect(ssr!.code).toContain('__patchstack_probes');
      } finally {
        await server.close();
        scratch.remove();
      }
    }
  }, 60_000);

  it("gives a browser-only workspace package's browser the originals after a sibling's server build instrumented them", async () => {
    for (const prebundle of [true, false]) {
      const scratch = scratchDir(`vite-dev-member-${prebundle ? 'prebundle' : 'plain'}`);
      const root = scratch.dir;
      const log = console.log;
      console.log = () => {};
      try {
        const files: Record<string, string> = {
          'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }),
          // Hoisted: both packages read the root's node_modules.
          'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
          'node_modules/lib/index.js': ORIGINAL,
          'apps/api/package.json': JSON.stringify({ name: 'api', dependencies: { express: '5', lib: '1.0.0' }, scripts: { build: 'patchstack-connect probes restore --best-effort && node build.js && patchstack-connect probes instrument --best-effort' } }),
          'apps/site/package.json': JSON.stringify({ name: 'site', type: 'module', dependencies: { vite: '8', lib: '1.0.0' }, scripts: { dev: 'vite', build: 'vite build' } }),
          'apps/site/index.html': '<script type="module" src="/entry.mjs"></script>\n',
          'apps/site/entry.mjs': "import { parse } from 'lib';\ndocument.title = parse('a&b').join();\n",
        };
        for (const [name, text] of Object.entries(files)) {
          mkdirSync(dirname(join(root, name)), { recursive: true });
          writeFileSync(join(root, name), text);
        }
        const site = join(root, 'apps', 'site');
        // The installer gives the browser-only package the plugin that only reads originals.
        expect(wireProbes(site, 'generic').changed).toContain('vite.config.mjs');
        expect(readFileSync(join(site, 'vite.config.mjs'), 'utf8')).toContain('plugins: [patchstackProbeOriginals()]');
        // The server package's build instruments what they share.
        expect(instrumentOnDisk(root, { appDir: [join(root, 'apps', 'api')], include: ['lib'] }).instrumented).toBe(1);
        const server = await devServer(site, prebundle, patchstackProbeOriginals);
        try {
          const { url, code } = await browserLib(server);
          expect(url).toMatch(prebundle ? /\.vite\/deps\// : /node_modules\/lib\//);
          expect(code).toContain('split("&")');
          expect(code, `browser, ${prebundle ? 'prebundled' : 'served as it is'}`).not.toContain('__patchstack_probes');
        } finally {
          await server.close();
        }
        // What the server package needs stays instrumented on disk.
        expect(readFileSync(join(root, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
      } finally {
        console.log = log;
        scratch.remove();
      }
    }
  }, 60_000);
});
