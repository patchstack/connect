import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { patchstackProbesNuxt } from '../../src/probes/nitro.js';
import { scratchDir } from './helpers.js';

// Nuxt's Vite build for the browser takes the originals of the files `probes instrument` changed on disk,
// in a workspace root's node_modules too, with probes on or off.

const ORIGINAL = 'export function parse(s) { return String(s).split("&"); }\n';

function write(files: Record<string, string>, dir: string): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** The plugins the module adds to the Vite config Nuxt extends for one build. */
function nuxtVitePlugins(env: { isClient?: boolean; isServer?: boolean }): unknown[] {
  const hooks: Record<string, Array<(...args: any[]) => unknown>> = {};
  patchstackProbesNuxt()({}, { hook: (name: string, fn: (...args: any[]) => unknown) => (hooks[name] ??= []).push(fn) });
  const config: { plugins?: unknown[] } = {};
  for (const fn of hooks['vite:extendConfig'] ?? []) fn(config, env);
  return config.plugins ?? [];
}

afterEach(() => {
  delete process.env.PATCHSTACK_PROBES;
});

describe("Nuxt's client build", () => {
  it('gets the Vite plugin, and the server build does not', () => {
    expect(nuxtVitePlugins({ isClient: true }).map((p: any) => p.name)).toEqual(['patchstack:probes']);
    expect(nuxtVitePlugins({ isServer: true })).toEqual([]);
    process.env.PATCHSTACK_PROBES = 'off';
    expect(nuxtVitePlugins({ isClient: true })).toHaveLength(1);
  });

  for (const off of [false, true]) {
    it(`bundles the originals from a hoisted workspace root${off ? ', with PATCHSTACK_PROBES off' : ''}`, async () => {
      const { dir: root, remove } = scratchDir('nuxt-client');
      try {
        write({
          'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }),
          'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
          'node_modules/lib/index.js': ORIGINAL,
          'apps/web/package.json': JSON.stringify({ name: 'web', private: true, dependencies: { lib: '1.0.0' } }),
          'apps/web/entry.mjs': "import { parse } from 'lib';\ndocument.title = parse(location.search).join(',');\n",
        }, root);
        const app = join(root, 'apps', 'web');
        expect(instrumentOnDisk(root, { appDir: app }).instrumented).toBe(1);
        if (off) process.env.PATCHSTACK_PROBES = 'off';
        const plugins = nuxtVitePlugins({ isClient: true });
        const { build } = await import('vite');
        // As Nuxt's client build runs Vite: the browser environment, no SSR.
        const out = await build({
          root: app, configFile: false, logLevel: 'silent', plugins: plugins as never,
          build: { write: false, minify: false, rollupOptions: { input: join(app, 'entry.mjs') } },
        });
        const outputs = (Array.isArray(out) ? out : [out]) as Array<{ output: Array<{ type: string; code?: string }> }>;
        const bundle = outputs.flatMap((o) => o.output).filter((c) => c.type === 'chunk').map((c) => c.code).join('\n');
        expect(bundle).not.toContain('__patchstack_probes');
        expect(bundle).toContain('String(s).split("&")');
        expect(readFileSync(join(root, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
      } finally {
        remove();
      }
    }, 60_000);
  }
});
