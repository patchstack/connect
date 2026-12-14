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
    import { createGraphQLBudget, createResolvedRouteGuard, readBoundedBody, readBoundedJsonBody, type ResolvedRouteAccess } from '@patchstack/connect/protect';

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
    export async function verifySignature(request: Request, key: CryptoKey, signature: ArrayBuffer) {
      return crypto.subtle.verify('HMAC', key, signature, await readBoundedBody(request.body, { maxBytes: 16 }));
    }
    export const exactBytes: (request: Request) => Promise<Uint8Array<ArrayBuffer>> = request =>
      readBoundedBody(request.body, { maxBytes: 16 });
    const inspect = createGraphQLBudget({ maxCost: 4, maxDepth: 2, maxOperations: 1 });
    export const verdict = inspect([{ document: parse('{ title }') }]);
    const protectRoute = createResolvedRouteGuard({
      authorize: ({ routeId, args: [request] }: ResolvedRouteAccess<[Request]>) =>
        routeId === 'document.read' && request.method === 'GET',
      onDenied: () => new Response(null, { status: 403 }),
    });
    const readDocument = protectRoute('document.read', function (this: { prefix: string }, request: Request, id: number) {
      return new Response(this.prefix + request.method + id);
    });
    export function guarded(request: Request): Promise<Response> {
      return readDocument.call({ prefix: 'document: ' }, request, 1);
    }
    // @ts-expect-error The wrapped handler still requires its document ID.
    export const missingId = (request: Request) => readDocument.call({ prefix: '' }, request);
    // @ts-expect-error Authorization requires a Request as the first argument.
    export const invalidPolicyInput = protectRoute('document.read', (_id: number) => new Response());
    const protectWithContext = createResolvedRouteGuard({
      authorize: ({ args: [request] }: { args: readonly [Request] }) => request.method === 'POST',
      onDenied: ({ args: [, tenant] }: ResolvedRouteAccess<[Request, string]>) => new Response(tenant, { status: 403 }),
    });
    export const tenantRoute = protectWithContext('tenant.create', (_request, tenant: string, id: number) =>
      new Response(tenant + id));
    // @ts-expect-error The selected handler has to provide the denial callback's argument prefix.
    export const missingTenant = protectWithContext('tenant.create', (_request: Request, id: number) => new Response(String(id)));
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
