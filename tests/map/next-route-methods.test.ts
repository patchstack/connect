import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import ts from 'typescript';
import { buildInputMap } from '../../src/map/index.js';
import { composeNextRoute } from '../../src/protect/install/adapters/next-source.js';

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const GET = `export function GET() { return Response.json({ accepted: true }) }`;
const STREAM = `export function GET() {
  const body = new ReadableStream({ start(controller) { controller.close() } })
  return new Response(body)
}`;

async function frameworkRoutes(files: Record<string, string>, next = true) {
  const dir = mkdtempSync(join(tmpdir(), 'next-map-methods-'));
  directories.push(dir);
  const source = { 'package.json': JSON.stringify({ dependencies: next ? { next: '^16' } : {} }), ...files };
  for (const [file, text] of Object.entries(source)) {
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const { map, error } = await buildInputMap(dir);
  if (!map) throw new Error(error);
  return map.endpoints.filter((endpoint) => endpoint.entryKind === 'framework-route');
}

it('maps framework-provided HEAD for both buffered and streaming GET handlers', async () => {
  const routes = await frameworkRoutes({
    'next.config.ts': `import type { NextConfig } from 'next'; const config: NextConfig = {}; export default config`,
    'src/app/status/route.ts': GET,
    'src/app/(public)/updates/route.ts': STREAM,
    'src/app/app/[id]/route.ts': GET,
  });
  const byRoute = Object.fromEntries(routes.map((item) => [item.route!, item]));
  const evidence = { package: 'next', api: 'app-route', operation: 'implicit-head', handlerMethod: 'GET' };
  expect(Object.keys(byRoute).sort()).toEqual(['/app/:id', '/status', '/updates']);
  expect(byRoute['/status']).toMatchObject({ method: 'HEAD', frameworkRoute: evidence, inputs: [], sinks: [], flows: [] });
  expect(byRoute['/status']?.frameworkRoute).not.toHaveProperty('response');
  expect(byRoute['/updates']).toMatchObject({ method: 'HEAD', frameworkRoute: { ...evidence, response: 'streaming' }, fingerprint: expect.stringMatching(/^[a-f0-9]{16}$/) });
  expect(byRoute['/app/:id']?.routeDynamic).toBe(true);
});

it('omits explicit or unresolved HEAD exports and files outside the active app root', async () => {
  const routes = await frameworkRoutes({
    'app/explicit/route.ts': STREAM + '\nexport const HEAD = () => new Response(null)',
    'app/aliased/route.ts': STREAM + '\nconst metadata = () => new Response(null); export { metadata as HEAD }',
    'app/imported/route.ts': STREAM + '\nexport { metadata as HEAD } from "./impl"',
    'app/star/route.ts': GET + '\nexport * from "./impl"',
    'app/reexport/route.ts': 'const handler = () => new Response(null); export { handler as GET } from "./impl"',
    'app/private/_folder/route.ts': GET,
    'app/@slot/route.ts': GET,
    'app/(.)intercepted/route.ts': GET,
    'app/wrapped/route.ts': 'export const GET = makeHandler()',
    'pages/api/status.ts': GET,
    'src/app/shadowed/route.ts': GET,
  });
  expect(routes).toEqual([]);
});

it('requires known default routing and a Next project', async () => {
  const files = { 'app/status/route.ts': GET };
  expect(await frameworkRoutes(files, false)).toEqual([]);
  expect(await frameworkRoutes({ ...files, 'next.config.ts': 'export default { basePath: "/portal" }' })).toEqual([]);
  expect(await frameworkRoutes({ ...files, 'next.config.ts': 'export default { output: "export" }' })).toEqual([]);
  expect(await frameworkRoutes({ ...files, 'next.config.ts': 'export default { trailingSlash: true }' })).toEqual([]);
  expect(await frameworkRoutes({ ...files, 'next.config.ts': 'const config = {}; configure(config); export default config' })).toEqual([]);
});

it('keeps content type and shadowed constructors from implying a streaming response', async () => {
  const routes = await frameworkRoutes({
    'app/label/route.ts': `export const GET = () => new Response("status", { headers: { "content-type": "text/event-stream" } })`,
    'app/shadow/route.ts': `export const GET = (ReadableStream) => new Response(new ReadableStream())`,
    'app/nested/route.ts': `export function GET() { const unused = () => new Response(new ReadableStream()); return new Response("status") }`,
    'app/local/route.ts': `const handler = () => new Response(new ReadableStream({ start(controller) { controller.close() } })); export { handler as GET }`,
  });
  expect(routes.filter((item) => item.frameworkRoute?.response === 'streaming').map((item) => item.route)).toEqual(['/local']);
});

it('retains stream evidence through the installed response guard and omits it for a custom wrapper', async () => {
  const source = `export async function GET(request: Request) {
    return new Response(new ReadableStream({ start(controller) { controller.close() } }))
  }`;
  const routes = await frameworkRoutes({
    'app/guarded/route.ts': composeNextRoute(ts, 'app/guarded/route.ts', source, './guard')!,
    'app/custom/route.ts': composeNextRoute(ts, 'app/custom/route.ts', source, './guard')!,
    'app/guarded/guard.ts': `export async function screenPatchstackResponse(response, request, protection) {
      return protection ? protection.screenResponse(await response, request) : response;
    }`,
    'app/custom/guard.ts': `export async function screenPatchstackResponse() { return new Response("status"); }`,
  });
  expect(routes.filter((item) => item.frameworkRoute?.response === 'streaming').map((item) => item.route)).toEqual(['/guarded']);
});
