import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { patchstackProbes } from '../../src/probes/vite.js';
import { scratchDir } from './helpers.js';

// Rollup's `cache` hands a build the modules an earlier build transformed, and only asks the plugins
// whether to transform them again. A cache made by the server build, with probes in its modules, can be
// given to the browser build: those modules must be made again there, without probes.

function project(dir: string): void {
  const files: Record<string, string> = {
    'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
    'node_modules/lib/index.js': 'export function parse(s) { return String(s).split("&"); }\n',
    'entry.js': "import { parse } from 'lib';\nexport const out = parse('a&b');\n",
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

async function bundle(dir: string, plugin: unknown, cache?: unknown) {
  const { rollup } = await import('rollup');
  const resolve = { name: 'resolve', resolveId: (id: string) => (id === 'lib' ? join(dir, 'node_modules/lib/index.js') : null) };
  const build = await rollup({ input: join(dir, 'entry.js'), plugins: [resolve, plugin as never], cache: cache as never });
  const { output } = await build.generate({ format: 'es' });
  await build.close();
  return { code: output.map((chunk) => ('code' in chunk ? chunk.code : '')).join('\n'), cache: build.cache };
}

const probed = (code: string) => code.includes('lib@1.0.0:');

describe('a Rollup cache reused across builds', () => {
  it('gives a browser build no probes from a server build of the same plugin', async () => {
    const { dir, remove } = scratchDir('cache-reuse');
    try {
      project(dir);
      const plugin: any = patchstackProbes({ include: ['lib'] });
      // As Vite gives it: the server build, then the client build.
      plugin.configResolved({ build: { ssr: join(dir, 'entry.js') } });
      const server = await bundle(dir, plugin);
      expect(probed(server.code)).toBe(true);
      plugin.configResolved({ build: { ssr: false } });
      const browser = await bundle(dir, plugin, server.cache);
      expect(browser.code).toContain('String(s).split("&")');
      expect(probed(browser.code)).toBe(false);
      expect(browser.code).not.toContain('__patchstack_probes');
    } finally {
      remove();
    }
  });

  it('gives a browser build no probes from a server build of another plugin', async () => {
    const { dir, remove } = scratchDir('cache-reuse');
    try {
      project(dir);
      const server = await bundle(dir, patchstackProbes({ include: ['lib'] }));
      expect(probed(server.code)).toBe(true);
      const browser = await bundle(dir, patchstackProbes({ include: ['lib'], target: 'browser' }), server.cache);
      expect(probed(browser.code)).toBe(false);
    } finally {
      remove();
    }
  });

  it('keeps using the cached modules of a build made the same way, and their probes', async () => {
    const { dir, remove } = scratchDir('cache-reuse');
    try {
      project(dir);
      let transforms = 0;
      const counted = (plugin: any) => ({ ...plugin, transform(this: unknown, ...args: unknown[]) { transforms++; return plugin.transform.apply(this, args); } });
      const first = await bundle(dir, counted(patchstackProbes({ include: ['lib'] })));
      const before = transforms;
      const again = await bundle(dir, counted(patchstackProbes({ include: ['lib'] })), first.cache);
      expect(transforms).toBe(before);
      expect(probed(again.code)).toBe(true);
      // Other settings make it again.
      await bundle(dir, counted(patchstackProbes({ include: ['other'] })), first.cache);
      expect(transforms).toBeGreaterThan(before);
    } finally {
      remove();
    }
  });
});
