import { readFileSync, rmSync } from 'node:fs';
import { defineConfig } from 'tsup';

/**
 * The output folder is emptied here, once, before any entry builds, and no entry sets `clean`. The entries
 * build at the same time, and `clean` on an entry with `dts` also deletes every declaration in the folder
 * when that entry's declaration build starts: after a faster entry may have written its own, which then
 * ships without its types.
 */
rmSync(new URL('./dist/', import.meta.url), { recursive: true, force: true });

/**
 * The package version, baked into the runtime so the rules request can name it without reading a manifest
 * at run time. `scripts/build-edge.mjs` and `vitest.config.ts` define the same constant.
 */
const define = {
  // How `src/protect/probes/load.js` may load the probe runtime without waiting: not at all, except in the
  // protect builds below, which set their own.
  __PATCHSTACK_PROBES_LOAD__: JSON.stringify('none'),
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

/** The probe self-test's canary, copied to `dist/probe-canary.cjs` by `scripts/copy-protect-templates.mjs`. */
const PROBE_CANARY = '@patchstack/connect/probe-canary';

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    clean: false,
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
    define,
    format: ['esm', 'cjs'],
    dts: true,
    clean: false,
    shims: true,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node22',
    external: ['typescript'],
  },
  {
    // The webpack loader the probes plugin installs, as CommonJS so every webpack version can load it.
    entry: { 'probes-webpack-loader': 'src/probes/webpack-loader.ts' },
    define,
    format: ['cjs'],
    clean: false,
    shims: true,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node22',
    external: ['typescript'],
  },
  {
    // `node --import @patchstack/connect/probes/register`: the load-time path on its own.
    entry: { 'probes-register': 'src/probes/register.ts' },
    define,
    format: ['esm'],
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node22',
    external: ['typescript'],
  },
  {
    // `probes-guard.cjs`: the load-time hooks a generated Node guard installs through `startGuardProbeRules`,
    // which requires this file from beside the protect build (`src/protect/rules/startup.js`).
    entry: { 'probes-guard': 'src/probes/guard-entry.ts' },
    format: ['cjs'],
    define,
    clean: false,
    shims: true,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node22',
    external: ['typescript'],
  },
  {
    // `probes-guard-hint.cjs`: what file tracers follow from the ES module protect build to `probes-guard.cjs`.
    entry: { 'probes-guard-hint': 'src/probes/guard-hint.ts' },
    format: ['cjs'],
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node22',
  },
  {
    // `node --import @patchstack/connect/probes/next`: the load-time path with the Next.js profile and
    // the Next.js server's request seam.
    entry: { 'probes-next': 'src/probes/next.ts' },
    define,
    format: ['esm'],
    clean: false,
    sourcemap: true,
    esbuildOptions: noEmbeddedSources,
    target: 'node22',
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
    target: 'node22',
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
    target: 'node22',
    external: ['typescript'],
  },
  {
    // Vendored runtime protection engine (node-waf + createProtection + Supabase guard),
    // exported as @patchstack/connect/protect. The scaffolded app guard imports this.
    //
    // The dormant-probe runtime is its own entry, `protect-probes.js`, which `src/protect/probes/load.js`
    // imports only when it is used; the code both entries share is split into `protect-chunk-*.js`. The
    // name is fixed because on Node the guard can also require it from beside itself, when probe rules have
    // to apply before the import could land (see `load.js`).
    entry: { protect: 'src/protect/runtime.js', 'protect-probes': 'src/protect/probes/full.js' },
    format: ['esm'],
    clean: false,
    sourcemap: true,
    splitting: true,
    // The probe self-test's canary stays a file of its own, so it is instrumented like a dependency's; the
    // hooks' hint is its own file so a bundler of this build stops there.
    external: [PROBE_CANARY, './probes-guard-hint.cjs'],
    esbuildOptions: (options: { sourcesContent?: boolean; chunkNames?: string }) => {
      noEmbeddedSources(options);
      options.chunkNames = 'protect-chunk-[hash]';
    },
    define: { ...define, __PATCHSTACK_PROBES_LOAD__: JSON.stringify('node') },
    target: 'node22',
  },
  {
    // The same, as CommonJS. CommonJS has no chunks: the probe runtime stays inline, evaluated only when
    // `load.js` requires it.
    entry: { protect: 'src/protect/runtime.js' },
    format: ['cjs'],
    clean: false,
    sourcemap: true,
    external: [PROBE_CANARY, './probes-guard-hint.cjs'],
    esbuildOptions: noEmbeddedSources,
    define: { ...define, __PATCHSTACK_PROBES_LOAD__: JSON.stringify('require') },
    target: 'node22',
  },
]);
