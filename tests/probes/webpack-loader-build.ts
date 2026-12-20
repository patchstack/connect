// The webpack loader as webpack loads it, a CommonJS file, built from source for the tests.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from './helpers.js';

let loaderPath: Promise<string> | null = null;

/** The webpack loader as webpack loads it: a CommonJS file. */
export function webpackLoader(): Promise<string> {
  loaderPath ??= (async () => {
    const esbuild = await import('esbuild');
    const outfile = join(repoRoot, 'node_modules', '.cache', 'patchstack-probes-tests', 'webpack-loader.cjs');
    mkdirSync(join(outfile, '..'), { recursive: true });
    await esbuild.build({
      entryPoints: [join(repoRoot, 'src', 'probes', 'webpack-loader.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile,
      external: ['typescript'],
      define: { 'import.meta.url': '__ps_import_meta_url' },
      banner: { js: "const __ps_import_meta_url = require('node:url').pathToFileURL(__filename).href;" },
      logLevel: 'silent',
    });
    return outfile;
  })();
  return loaderPath;
}
