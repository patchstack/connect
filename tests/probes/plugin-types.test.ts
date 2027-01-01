import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import ts from 'typescript';

// A build config in TypeScript is type-checked with the app (`tsc -b && vite build`), so each plugin has to
// fit its bundler's own plugin type under `strict`, whatever the bundler's version.
const CONFIGS: Record<string, string> = {
  'a Vite config': `
    import { defineConfig, type Plugin } from 'vite';
    import { patchstackProbes, patchstackProbeOriginals } from '../../src/probes/vite.js';
    export const plugin: Plugin = patchstackProbes();
    export const originals: Plugin = patchstackProbeOriginals();
    export default defineConfig({ plugins: [patchstackProbes()], worker: { plugins: () => [patchstackProbeOriginals()] } });`,
  'an esbuild plugin': `
    import type { Plugin } from 'esbuild';
    import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
    export const plugin: Plugin = patchstackProbesEsbuild();`,
  'a webpack config': `
    import type { Configuration } from 'webpack';
    import { PatchstackProbesWebpackPlugin } from '../../src/probes/webpack.js';
    export const config: Configuration = { plugins: [new PatchstackProbesWebpackPlugin()] };`,
  // Vite 5 to 7 take a hook that returns less than Vite 8 allows, so nothing of the hooks may be declared.
  'a plugin type whose hooks return nothing': `
    import { patchstackProbes } from '../../src/probes/vite.js';
    interface Plugin { name: string; enforce?: 'pre' | 'post'; config?: () => void; transform?: () => void }
    export const plugin: Plugin = patchstackProbes();`,
};

describe('the build plugins in a typed config', () => {
  it.each(Object.entries(CONFIGS))('fit %s under strict', (_name, source) => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const file = join(root, 'tests', 'probes', '__plugin-consumer.ts');
    const options: ts.CompilerOptions = {
      strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, types: ['node'], esModuleInterop: true,
      resolveJsonModule: true, typeRoots: [join(root, 'node_modules', '@types')],
    };
    const host = ts.createCompilerHost(options);
    const exists = host.fileExists.bind(host);
    host.fileExists = (name) => name === file || exists(name);
    const getSource = host.getSourceFile.bind(host);
    host.getSourceFile = (name, language, ...rest) =>
      name === file ? ts.createSourceFile(name, source, language) : getSource(name, language, ...rest);
    const program = ts.createProgram([file], options, host);
    expect(ts.getPreEmitDiagnostics(program, program.getSourceFile(file)).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
  }, 60_000);
});
