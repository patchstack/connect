// Build `dist/probes-start.cjs`, what instrumented code loads to run its probe rules where no guard does
// (`src/protect/probes/self-start.js`).
//
// One CommonJS file with nothing left to import: `probes instrument` and the build plugins copy it beside the
// code they instrument, where Connect may not ship and a file tracer follows no import of it. Minified, as
// each copy goes into a deployment.
import * as esbuild from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

await esbuild.build({
  entryPoints: { 'probes-start': 'src/protect/probes/self-start.js' },
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  minify: true,
  // A block is logged by its error class.
  keepNames: true,
  define: {
    // No file beside this one to load the probe runtime from: it is inline.
    __PATCHSTACK_PROBES_LOAD__: JSON.stringify('require'),
    __PATCHSTACK_CONNECT_VERSION__: JSON.stringify(version),
  },
  sourcemap: true,
  sourcesContent: false,
  plugins: [{
    name: 'ps-starter',
    setup(build) {
      build.onResolve({ filter: /^@patchstack\/connect\/probe-canary$/ }, (args) => (args.importer.endsWith('probe-canary.installed.cjs') ? { external: true } : { path: fileURLToPath(new URL('../src/protect/probe-canary.installed.cjs', import.meta.url)) }));
      // Only a guard's own hooks need it, and the starter installs none.
      build.onResolve({ filter: /probes-guard-hint\.cjs$/ }, () => ({ path: fileURLToPath(new URL('../src/protect/node-only.edge.js', import.meta.url)) }));
    },
  }],
  logLevel: 'warning',
});
console.log('built dist/probes-start.cjs');
