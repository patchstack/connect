// Build the EDGE variant of the protect runtime: dist/protect.edge.js
//
// Why a separate artifact rather than one universal bundle: making the Node imports dynamic
// (`await import('node:fs')`) keeps the module *loadable* off Node, but bundlers FOLLOW dynamic
// imports, so an edge bundler (Next edge middleware, Cloudflare Workers, Deno, Supabase Functions)
// still tries to resolve `node:fs`/`node:path` and fails the build. The only way to be bundle-clean is
// for those modules to be absent from the graph entirely.
//
// So this build replaces every Node-only module with a stub that REJECTS on import. The runtime already
// treats a failed `await import('node:fs')` as "no filesystem on this runtime" and falls back to the
// memory / pluggable (`ruleCache`) tiers, so behaviour is preserved — the disk cache and the manifest
// re-post simply aren't available, which is correct on edge.
//
// We call esbuild directly instead of adding a tsup entry because tsup externalises Node builtins
// before a plugin can intercept them (and drops the `node:` prefix while doing so).
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const NODE_ONLY = /^(node:)?(async_hooks|fs|fs\/promises|path|os|dns|net|crypto|http|https|child_process|worker_threads|module|url|zlib)$/;
// `refresh-manifest` pulls in the lockfile scanner (node:fs/promises) — Node-only by nature.
// `egress-node-kit` (and so `egress-node`) patches node:http, node:https and node:net, and `egress-undici`
// reads undici's diagnostics channels, which only Node's fetch and the `undici` package publish; the egress
// guard loads each in a try/catch and goes without it where the import fails.
const NODE_ONLY_LOCAL = /(refresh-manifest|egress-node-kit|egress-undici)(\.js)?$/;
// `node-servers` screens Node HTTP servers (WebSocket upgrades, the Vite plugin). It is imported
// statically, so it is not stubbed to throw on import: the edge build takes `node-servers.edge.js`,
// which has the same exports and throws only when one of them is used.
const NODE_SERVERS = /^\.\/node-servers(\.js)?$/;
const NODE_SERVERS_EDGE = fileURLToPath(new URL('../src/protect/node-servers.edge.js', import.meta.url));
// The probe runtime's Node HTTP server seam, likewise: the edge build takes `server-seam.edge.js`.
const SERVER_SEAM = /^\.\/(?:probes\/)?server-seam(\.js)?$/;
const SERVER_SEAM_EDGE = fileURLToPath(new URL('../src/protect/probes/server-seam.edge.js', import.meta.url));
// Requests a hosted function gives a compiled Next.js entry itself: Node only, likewise.
const ENTRY_REQUESTS = /^\.\/entry-requests(\.js)?$/;
const ENTRY_REQUESTS_EDGE = fileURLToPath(new URL('../src/protect/probes/entry-requests.edge.js', import.meta.url));
// The startup reader of generated Node guards reads the rule cache from disk: the edge build takes
// `startup.edge.js`, which applies nothing.
const STARTUP = /^\.\/rules\/startup(\.js)?$/;
const STARTUP_EDGE = fileURLToPath(new URL('../src/protect/rules/startup.edge.js', import.meta.url));
const PROBE_CANARY_EDGE = fileURLToPath(new URL('../src/protect/probe-canary.edge.js', import.meta.url));
// The module every Node-only import resolves to: it has no exports.
const NODE_ONLY_EDGE = fileURLToPath(new URL('../src/protect/node-only.edge.js', import.meta.url));

const stubNodeOnly = {
  name: 'ps-stub-node-only',
  setup(build) {
    // Each import site checks that what it needs is there and falls back as for a failed import.
    const toStub = () => ({ path: NODE_ONLY_EDGE });
    build.onResolve({ filter: NODE_ONLY }, toStub);
    build.onResolve({ filter: NODE_ONLY_LOCAL }, toStub);
    build.onResolve({ filter: NODE_SERVERS }, () => ({ path: NODE_SERVERS_EDGE }));
    build.onResolve({ filter: SERVER_SEAM }, () => ({ path: SERVER_SEAM_EDGE }));
    build.onResolve({ filter: ENTRY_REQUESTS }, () => ({ path: ENTRY_REQUESTS_EDGE }));
    build.onResolve({ filter: STARTUP }, () => ({ path: STARTUP_EDGE }));
    // The probe self-test runs on Node only; the edge build carries no canary.
    build.onResolve({ filter: /^@patchstack\/connect\/probe-canary$/ }, () => ({ path: PROBE_CANARY_EDGE }));
  },
};

const result = await esbuild.build({
  entryPoints: { 'protect.edge': 'src/protect/runtime.js' },
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  platform: 'browser', // WinterCG: no Node globals assumed
  target: 'es2022',
  // Edge has no working directory or filesystem platform, even when the host exposes a process
  // facade. Keep these calls out of the artifact as well as failing safely in the universal source.
  define: {
    'process.cwd': 'undefined',
    'process.platform': 'undefined',
    // The probe runtime arrives with its dynamic import only: there is no file to require beside it.
    __PATCHSTACK_PROBES_LOAD__: JSON.stringify('edge'),
    // The package version the rules request names; `tsup.config.ts` defines the same constant.
    __PATCHSTACK_CONNECT_VERSION__: JSON.stringify(
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
    ),
  },
  sourcemap: true,
  // The map resolves a stack frame to file and line without carrying the source text, which is published
  // in this repository anyway. `tsup.config.ts` sets the same thing for the other three artifacts, and
  // `tests/source-maps.test.ts` checks every one of them — the setting living in two places is the reason
  // that test exists.
  sourcesContent: false,
  // The dormant-probe runtime is imported dynamically, only where it is used (see
  // `src/protect/probes/load.js`), and goes into a chunk of its own beside the artifact; code it shares with
  // the guard goes into another, and the Node-only stub, imported dynamically too, into a third. Edge
  // bundlers follow all of them.
  splitting: true,
  chunkNames: 'protect-edge-chunk-[hash]',
  plugins: [stubNodeOnly],
  logLevel: 'warning',
});

if (result.errors.length) {
  console.error('[patchstack] edge build failed');
  process.exit(1);
}
console.log('built dist/protect.edge.js and its chunks (edge-safe: no Node modules in the graph)');
