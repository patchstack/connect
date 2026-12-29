import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { unwireProbes, wireProbes } from '../../src/protect/install/probes.js';

// SvelteKit's adapter-node, React Router and Astro's Node adapter document a deploy that copies the build
// and makes a production install beside it (`npm ci --omit dev`): no build runs there, and their guards
// install no load-time hooks. `protect` gives them the install step as well as the build step.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(files: Record<string, string>, dependencies: Record<string, string>, scripts: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-install-too-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { '@patchstack/connect': '*', ...dependencies }, scripts }, null, 2));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const scripts = (dir: string) => (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;

describe('the install step beside the build step', () => {
  it.each([
    ['sveltekit', { 'vite.config.ts': "import { sveltekit } from '@sveltejs/kit/vite';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [sveltekit()] });\n", 'svelte.config.js': "import adapter from '@sveltejs/adapter-node';\nexport default { kit: { adapter: adapter() } };\n" }, { '@sveltejs/kit': '3', '@sveltejs/adapter-node': '6', vite: '8' }, { build: 'vite build', start: 'node build' }],
    ['react-router', { 'vite.config.ts': "import { reactRouter } from '@react-router/dev/vite';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [reactRouter()] });\n" }, { 'react-router': '7', '@react-router/node': '7', '@react-router/serve': '7' }, { build: 'react-router build', start: 'react-router-serve ./build/server/index.js' }],
    ['astro', { 'astro.config.mjs': "import node from '@astrojs/node';\nexport default { output: 'server', adapter: node({ mode: 'standalone' }) };\n" }, { astro: '5', '@astrojs/node': '9' }, { build: 'astro build', start: 'node ./dist/server/entry.mjs' }],
  ] as const)('%s gets probes instrument on postinstall too, once, and loses it on removal', (stack, files, dependencies, original) => {
    const dir = app(files, dependencies, { ...original, postinstall: 'node scripts/setup.js' });
    wireProbes(dir, stack);
    const wired = scripts(dir);
    expect(wired.build).toMatch(/patchstack-connect probes instrument --include "[^"]+" --best-effort/);
    expect(wired.postinstall).toMatch(/^node scripts\/setup\.js && \(patchstack-connect probes instrument --include "[^"]+" --best-effort \|\| echo "patchstack-connect not installed: dependencies not instrumented"\)$/);
    // The same include in both steps.
    expect(/--include "([^"]+)"/.exec(wired.postinstall!)?.[1]).toBe(/--include "([^"]+)"/.exec(wired.build!)?.[1]);
    wireProbes(dir, stack);
    expect(scripts(dir)).toEqual(wired);
    unwireProbes(dir);
    expect(scripts(dir)).toEqual({ ...original, postinstall: 'node scripts/setup.js' });
  });

  it('is the whole postinstall where there was none', () => {
    const astro = app({ 'astro.config.mjs': "import node from '@astrojs/node';\nexport default { output: 'server', adapter: node({ mode: 'standalone' }) };\n" }, { astro: '5', '@astrojs/node': '9' }, { build: 'astro build' });
    wireProbes(astro, 'astro');
    expect(scripts(astro).postinstall).toMatch(/^patchstack-connect probes instrument --include "[^"]+" --best-effort \|\| echo "patchstack-connect not installed: dependencies not instrumented"$/);
    unwireProbes(astro);
    expect(scripts(astro)).toEqual({ build: 'astro build' });
  });
});
