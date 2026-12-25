import { afterEach, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
      // The installer writes imports of these into an app (Next.js's instrumentation.ts, Nitro's plugins).
      ['@patchstack/connect/probes/next-server', 'probes-next-server.d.ts'],
      ['@patchstack/connect/probes/nitro-runtime', 'probes-nitro-runtime.d.ts'],
    ]) {
      // The resolution's own trace goes into the failure message, with whether the declaration was there.
      const trace: string[] = [];
      const found = ts.resolveModuleName(specifier!, join(dir, 'consumer.ts'), {
        module: ts.ModuleKind.ESNext, moduleResolution: resolution, traceResolution: true,
      }, { ...ts.sys, trace: (line: string) => trace.push(line) }).resolvedModule;
      const expected = fileURLToPath(new URL(`../../dist/${declaration}`, import.meta.url));
      expect(found?.resolvedFileName.replace(/\\/g, '/'), `${specifier}: ${expected} ${existsSync(expected) ? 'exists' : 'is missing'}\n${trace.join('\n')}`)
        .toMatch(new RegExp(`/dist/${declaration!.replaceAll('.', '\\.')}$`));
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

it('typechecks the redirect policy and output projection through both package exports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ps-output-types-'));
  dirs.push(dir);
  const root = fileURLToPath(new URL('../../', import.meta.url));
  mkdirSync(join(dir, 'node_modules', '@patchstack'), { recursive: true });
  symlinkSync(root, join(dir, 'node_modules', '@patchstack', 'connect'), 'junction');
  const source = `
    import {
      createOutputProjection, createRedirectPolicy, createResolvedRouteGuard, OutputProjectionError,
      type OutputFieldContext, type RedirectDecision, type ResolvedRouteAccess,
    } from '@patchstack/connect/protect';

    const policy = createRedirectPolicy({
      publicOrigins: ['https://app.example'],
      routes: { 'auth.openid': { externalOrigins: ['https://idp.example'] } },
      fallback: '/login',
    });
    export const decision: RedirectDecision = policy.check(new URL('https://x').searchParams.get('next'), { routeId: 'auth.openid' });
    export const location: string = decision.location;
    export const kind = decision.allowed ? decision.kind : decision.reason;
    // @ts-expect-error Only a denial carries a reason.
    export const reason = decision.reason;
    export const response: Response = policy.redirect('/next', { status: 303, base: new URL('https://app.example/a'), headers: [['x', 'y']] });
    // @ts-expect-error A redirect needs a redirect status.
    policy.redirect('/next', { status: 200 });
    // @ts-expect-error Public origins are required.
    createRedirectPolicy({ fallback: '/' });

    const project = createOutputProjection({
      fields: {
        id: true,
        tags: { items: true },
        owner: { fields: { name: true, email: { allow: ({ recipient, source }: OutputFieldContext<{ id: string }>) =>
          recipient?.id === (source as { id?: string }).id } } },
        audit: { roles: ['admin'], items: { fields: { at: true } } },
      },
    }, { maxNodes: 1_000, bigint: 'string' });
    const result = project({}, { recipient: { id: 'u1', roles: ['admin'] } });
    export const email: string | number | boolean | null | undefined = result?.owner?.email;
    export const tag: string | number | boolean | null | undefined = result?.tags?.[0];
    export const at = result?.audit?.[0]?.at;
    // @ts-expect-error Undeclared fields are not part of the projected type.
    export const secret = result?.secret;
    // @ts-expect-error A projected field may be absent.
    export const required: string | number | boolean | null = result!.owner!.name;
    // @ts-expect-error A field is either an object or an array.
    createOutputProjection({ fields: { a: { fields: {}, items: true } } });
    // @ts-expect-error A field specification is true or an object.
    createOutputProjection({ fields: { a: 1 } });
    // @ts-expect-error BigInt values are omitted or emitted as strings.
    createOutputProjection(true, { bigint: 'number' });
    export const failure = (error: unknown) => error instanceof OutputProjectionError ? error.reason : undefined;

    const verified = new WeakMap<Request, { id: string; roles: string[] }>();
    const protectRoute = createResolvedRouteGuard({
      authorize: ({ args: [request] }: ResolvedRouteAccess<[Request]>) => verified.has(request),
      onDenied: () => new Response(null, { status: 403 }),
    });
    export const readDocument = protectRoute('documents.read', async (request: Request) =>
      Response.json(project(await request.json(), { recipient: verified.get(request) })));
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

it('declares the protection types without errors, with library checking on', () => {
  // The consumer tests above skip library checking; a consumer that does not reads every declaration in
  // protect.d.ts, so a name exported twice or a module with no types fails its build.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const file = join(root, 'src', 'protect', 'protect.d.ts');
  const program = ts.createProgram([file], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    types: ['node'],
    typeRoots: [join(root, 'node_modules', '@types')],
    strict: true,
    noEmit: true,
  });
  const source = program.getSourceFile(file)!;
  const diagnostics = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)];
  expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
});
