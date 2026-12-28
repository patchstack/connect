import { describe, it, expect } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { patchstackProbes } from '../../src/probes/vite.js';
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

async function devServer(root: string, prebundle: boolean) {
  const { createServer } = await import('vite');
  return createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    cacheDir: join(root, '.vite'),
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: prebundle ? { include: ['lib'], noDiscovery: true } : { exclude: ['lib'], noDiscovery: true },
    plugins: [patchstackProbes()],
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
});
