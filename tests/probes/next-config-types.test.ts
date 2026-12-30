import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import ts from 'typescript';

// A typed Next.js config (`const nextConfig: NextConfig`, the create-next-app template) goes through
// `withPatchstackProbes` under `strict`. The stand-in has Next.js's shapes: a `webpack` function whose
// context holds more than the wrapper reads, or null, and option interfaces with no index signature.
describe('withPatchstackProbes on a typed Next.js config', () => {
  it('compiles under strict, with a webpack function of its own and with none', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const file = join(root, 'tests', 'probes', '__next-config-consumer.ts');
    const source = `
      import { withPatchstackProbes } from '../../src/probes/webpack.js';
      interface WebpackConfigContext {
        dir: string; dev: boolean; isServer: boolean; buildId: string; config: Record<string, unknown>;
        defaultLoaders: { babel: unknown }; totalPages: number; webpack: unknown; nextRuntime?: 'nodejs' | 'edge';
      }
      type NextJsWebpackConfig = (config: any, context: WebpackConfigContext) => any;
      interface TurbopackRuleConfigItem { loaders: Array<string | { loader: string; options?: object }>; as?: string }
      interface TurbopackOptions { rules?: Record<string, TurbopackRuleConfigItem | TurbopackRuleConfigItem[]>; resolveAlias?: Record<string, string> }
      interface CompilerOptions { runAfterProductionCompile?: (context: { distDir: string; projectDir: string }) => Promise<void> }
      interface NextConfig {
        webpack?: NextJsWebpackConfig | null; turbopack?: TurbopackOptions; compiler?: CompilerOptions;
        env?: Record<string, string | undefined>; reactStrictMode?: boolean;
      }
      const plain: NextConfig = { reactStrictMode: true };
      const own: NextConfig = { webpack: (config, context) => (context.dev ? config : config) };
      const none: NextConfig = { webpack: null };
      export const a: NextConfig = withPatchstackProbes(plain);
      export const b: NextConfig = withPatchstackProbes(own);
      export const c: NextConfig = withPatchstackProbes(none);
      export const d = withPatchstackProbes(async () => plain);
    `;
    const options: ts.CompilerOptions = {
      strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, types: ['node'], esModuleInterop: true,
      resolveJsonModule: true, typeRoots: [join(root, 'node_modules', '@types')],
    };
    const host = ts.createCompilerHost(options);
    const read = host.readFile.bind(host);
    host.readFile = (name) => (name === file ? source : read(name));
    const exists = host.fileExists.bind(host);
    host.fileExists = (name) => name === file || exists(name);
    const getSource = host.getSourceFile.bind(host);
    host.getSourceFile = (name, language, ...rest) =>
      name === file ? ts.createSourceFile(name, source, language) : getSource(name, language, ...rest);
    const program = ts.createProgram([file], options, host);
    const problems = ts.getPreEmitDiagnostics(program, program.getSourceFile(file))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(problems).toEqual([]);
  }, 60_000);
});
