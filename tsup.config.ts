import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

/**
 * The package version, baked into the runtime so the rules request can name it without reading a manifest
 * at run time. `scripts/build-edge.mjs` and `vitest.config.ts` define the same constant.
 */
const define = {
  __PATCHSTACK_CONNECT_VERSION__: JSON.stringify(
    (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version,
  ),
};

/**
 * Maps are published; the source text inside them is not.
 *
 * A `.map` without `sourcesContent` still resolves a stack frame to the original file and line, which is
 * what a support conversation needs. Embedding the source text as well roughly doubles the published
 * package for something already public: this repository is open, and the version a consumer is running is
 * recorded accurately, so the file and line resolve against the matching tag.
 *
 * `scripts/build-edge.mjs` builds the edge bundle with its own esbuild call and has to set this too.
 * `tests/source-maps.test.ts` asserts it over every published artifact rather than trusting either.
 */
const noEmbeddedSources = (options: { sourcesContent?: boolean }): void => {
  options.sourcesContent = false;
};

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    clean: true,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    define,
    target: 'node22',
  },
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    define,
    target: 'node22',
    banner: { js: '#!/usr/bin/env node' },
    // One file: the CLI runs from wherever it is copied, so a dynamically imported command stays inline.
    splitting: false,
    // `map` parses the target app's source with a TypeScript compiler resolved at RUNTIME (the app's
    // own `typescript`, or Connect's CLI dependency). Keep it external to the bundles: the runtime
    // guard does not import the compiler.
    external: ['typescript'],
  },
  {
    entry: { register: 'src/register.ts' },
    format: ['esm'],
    dts: true,
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    define,
    target: 'node22',
    external: ['@patchstack/connect/protect'],
  },
  {
    // Dormant probes, build and load time (`@patchstack/connect/probes`). Node-only: it parses dependency
    // source with Connect's TypeScript dependency, which stays external. `shims` gives the CommonJS build an
    // `import.meta.url`, which it uses to find the compiler and the webpack loader beside it.
    entry: { probes: 'src/probes/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    clean: false,
    shims: true,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node20',
    external: ['typescript'],
  },
  {
    // The webpack loader the probes plugin installs, as CommonJS so every webpack version can load it.
    entry: { 'probes-webpack-loader': 'src/probes/webpack-loader.ts' },
    format: ['cjs'],
    clean: false,
    shims: true,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node20',
    external: ['typescript'],
  },
  {
    // `node --import @patchstack/connect/probes/register`: the load-time path on its own.
    entry: { 'probes-register': 'src/probes/register.ts' },
    format: ['esm'],
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node20',
    external: ['typescript'],
  },
  {
    // `node --import @patchstack/connect/probes/next`: the load-time path with the Next.js profile and
    // the Next.js server's request seam.
    entry: { 'probes-next': 'src/probes/next.ts' },
    format: ['esm'],
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node20',
    external: ['typescript'],
  },
  {
    // `@patchstack/connect/probes/next-server`: the Next.js server's request seam alone, to install from
    // `instrumentation.ts` where no preload can be set.
    entry: { 'probes-next-server': 'src/probes/next-server.ts' },
    format: ['esm'],
    dts: true,
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node20',
  },
  {
    // `@patchstack/connect/probes/nitro-runtime`: the Nitro runtime plugin `patchstackProbesNitro()` adds,
    // bundled into the server output on every preset, edge included.
    entry: { 'probes-nitro-runtime': 'src/probes/nitro-runtime.ts' },
    format: ['esm'],
    dts: true,
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'es2022',
  },
  {
    // The off-thread loader the load-time path registers before Node 24, for ES modules.
    entry: { 'probes-loader': 'src/probes/loader.ts' },
    format: ['esm'],
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node20',
    external: ['typescript'],
  },
  {
    // Vendored runtime protection engine (node-waf + createProtection + Supabase guard),
    // exported as @patchstack/connect/protect. The scaffolded app guard imports this.
    entry: { protect: 'src/protect/runtime.js' },
    format: ['esm', 'cjs'],
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    define,
    target: 'node22',
  },
]);
