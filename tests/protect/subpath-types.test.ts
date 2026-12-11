import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

it.each([ts.ModuleResolutionKind.Node10, ts.ModuleResolutionKind.Bundler])(
  'resolves the protection subpath and root types with moduleResolution %s', resolution => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-next-types-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'node_modules', '@patchstack'), { recursive: true });
    symlinkSync(fileURLToPath(new URL('../../', import.meta.url)), join(dir, 'node_modules', '@patchstack', 'connect'), 'junction');
    for (const [specifier, declaration] of [
      ['@patchstack/connect/protect', 'protect.d.ts'],
      ['@patchstack/connect', 'index.d.ts'],
    ]) {
      const found = ts.resolveModuleName(specifier!, join(dir, 'consumer.ts'), {
        module: ts.ModuleKind.ESNext, moduleResolution: resolution,
      }, ts.sys).resolvedModule;
      expect(found?.resolvedFileName.replace(/\\/g, '/')).toMatch(new RegExp(`/dist/${declaration!.replaceAll('.', '\\.')}$`));
    }
  },
);


it('typechecks admission guards through both package exports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ps-body-types-'));
  dirs.push(dir);
  const root = fileURLToPath(new URL('../../', import.meta.url));
  mkdirSync(join(dir, 'node_modules', '@patchstack'), { recursive: true });
  symlinkSync(root, join(dir, 'node_modules', '@patchstack', 'connect'), 'junction');
  symlinkSync(join(root, 'node_modules', 'graphql'), join(dir, 'node_modules', 'graphql'), 'junction');
  const source = `
    import { Readable } from 'node:stream';
    import { parse } from 'graphql';
    import { createGraphQLBudget, readBoundedBody, readBoundedJsonBody } from '@patchstack/connect/protect';

    const limits = { maxBytes: 100, maxDepth: 2, maxTokens: 16 };
    export function fromFetch(request: Request) {
      return readBoundedJsonBody(request.body, limits);
    }
    export function fromNode(request: Readable) {
      return readBoundedJsonBody(Readable.toWeb(request), limits);
    }
    export function rawBody(request: Request) {
      return readBoundedBody(request.body, { maxBytes: 16, timeoutMs: 50 });
    }
    const inspect = createGraphQLBudget({ maxCost: 4, maxDepth: 2, maxOperations: 1 });
    export const verdict = inspect([{ document: parse('{ title }') }]);
    // @ts-expect-error The guard expects wire bytes.
    export const fromStrings = (body: ReadableStream<string>) => readBoundedJsonBody(body, limits);
  `;
  const consumers = ['consumer.mts', 'consumer.cts'].map(name => join(dir, name));
  for (const consumer of consumers) writeFileSync(consumer, source);
  const program = ts.createProgram(consumers, {
    module: ts.ModuleKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    types: ['node'],
    typeRoots: [join(root, 'node_modules', '@types')],
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
});
