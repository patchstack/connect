// Synthetic Next.js applications exercise the installed tarball, never a live account or rule service.
// Run: node scripts/next-consumer.mjs --next 14|15|16 [--bundler webpack|turbopack] [--tarball FILE]
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const value = name => process.argv[process.argv.indexOf(name) + 1];
const versions = {
  14: { next: '14.2.35', react: '18.3.1', types: '18.3.31' },
  15: { next: '15.5.27', react: '19.3.0', types: '19.3.0' },
  16: { next: '16.3.8', react: '19.3.0', types: '19.3.0' },
};
const major = process.argv.includes('--next') ? value('--next') : '15';
assert.ok(Object.hasOwn(versions, major), '--next must be 14, 15 or 16');
const version = versions[major];
const bundler = process.argv.includes('--bundler') ? value('--bundler') : major === '16' ? 'turbopack' : 'webpack';
assert.ok(bundler === 'webpack' || (major === '16' && bundler === 'turbopack'), 'Turbopack coverage requires Next 16');
const scratch = mkdtempSync(path.join(tmpdir(), 'ps-next-consumer-'));
const app = path.join(scratch, 'app');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PATCHSTACK_')));
const activationSecret = 'synthetic-fixture-activation-1234';
const fixtureBuildId = 'a'.repeat(64);
Object.assign(env, { NEXT_TELEMETRY_DISABLED: '1', NODE_ENV: 'production' });
const read = file => readFileSync(path.join(app, file), 'utf8');
const put = (file, source) => {
  mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
  writeFileSync(path.join(app, file), source);
};
function run(command, args, cwd = app, includeStderr = false) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 240_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error || result.status !== 0) {
    // Fixture paths are ephemeral and are not part of the public test report.
    const output = `${result.error?.message ?? ''}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`.replaceAll(scratch, '<fixture>').replaceAll(root, '<repository>');
    throw new Error(`${path.basename(command)} ${args.join(' ')} failed:\n${output}`.replaceAll(scratch, '<fixture>'));
  }
  return result.stdout + (includeStderr ? result.stderr : '');
}
// What the application's own outbound calls reach. It answers with the method and body it was sent, so a
// probe can tell that a call arrived whole. `/moved` redirects with the body kept, `/held` never answers,
// and `/away` redirects to another origin, which answers with the Authorization header it was sent.
const elsewhere = createServer((request, response) => response.end(`authorization: ${request.headers.authorization ?? 'none'}`));
elsewhere.listen(0, '127.0.0.1');
await once(elsewhere, 'listening');
const upstream = createServer((request, response) => {
  if (request.url.startsWith('/held')) return;
  if (request.url.startsWith('/moved')) return response.writeHead(307, { location: '/echo' }).end();
  if (request.url.startsWith('/away')) return response.writeHead(302, { location: `http://127.0.0.1:${elsewhere.address().port}/land` }).end();
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => response.end(`${request.method} ${Buffer.concat(chunks)}`));
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
env.SYNTHETIC_UPSTREAM = `http://127.0.0.1:${upstream.address().port}`;
let server;
let serverOutput = '';
async function stop() {
  if (!server || server.exitCode !== null) return;
  const exited = once(server, 'exit');
  server.kill('SIGTERM');
  const timer = setTimeout(() => server.kill('SIGKILL'), 5000);
  try { await exited; } finally { clearTimeout(timer); server = undefined; }
}
async function serve(check) {
  serverOutput = '';
  server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', data => { serverOutput += data; });
  server.stderr.on('data', data => { serverOutput += data; });
  try {
    let base;
    for (let i = 0; i < 300; i++) {
      assert.equal(server.exitCode, null, 'Next server exited before readiness');
      const address = serverOutput.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (address) {
        base = address[0];
        try { if ((await fetch(base, { signal: AbortSignal.timeout(1000) })).ok) break; } catch { /* starting */ }
      }
      base = undefined;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(base, 'Next server did not become ready');
    await check(base);
  } finally { await stop(); }
}
function build() {
  console.log(`Building Next ${version.next} (${bundler})`);
  const output = run(process.execPath, ['node_modules/next/dist/bin/next', 'build', ...(major === '16' && bundler === 'webpack' ? ['--webpack'] : [])], app, true);
  assert.doesNotMatch(output, /Failed to compile/);
  for (const warning of output.split('\n\n')) {
    if (!warning.includes('@patchstack/connect')) continue;
    assert.doesNotMatch(warning, /not supported in the Edge Runtime/);
    // The guard loads node:http, node:https and node:diagnostics_channel by a name held in a variable.
    assert.doesNotMatch(warning, /Critical dependency/);
  }
}
const middleware = `import { NextResponse, type NextRequest } from 'next/server';
export function middleware(request: NextRequest) {
  if (request.nextUrl.pathname === '/tenant') return NextResponse.rewrite(new URL('/tenant-home', request.url));
  if (request.nextUrl.pathname.startsWith('/members') && !request.cookies.has('session')) {
    return NextResponse.redirect(new URL('/login', request.url));
  }
  const headers = new Headers(request.headers);
  headers.set('x-app-auth', 'preserved');
  const response = NextResponse.next({ request: { headers } });
  response.cookies.set('session', 'renewed', { httpOnly: true, sameSite: 'lax' });
  response.cookies.delete('expired');
  return response;
}
export const config = { matcher: ['/members/:path*', '/tenant', '/api/cookies'] };
`;
const rules = { _patchstack:{build_id:fixtureBuildId}, firewall: [
  { id: 'synthetic-request', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: 'synthetic-deny' } }] },
  { id: 'synthetic-response', phase: 'response', action: 'redact', rule_v2: [{ parameter: 'response.body', match: { type: 'regex', value: '/synthetic-private-value/' } }] },
], whitelists: [], whitelist_keys: {} };

// Each case is one outbound call made inside a route handler, through whatever `fetch` the server has at
// that point: the framework's own, and the outbound guard over it once the app is protected.
const outboundRoute = `import http from 'node:http';
export const dynamic = 'force-dynamic';
const sent = '{"a":1}';
let self = '';
// A call back into this server over node:http, by the loopback name, as a framework's own proxy makes it.
const selfCall = () => new Promise<Response>((resolve, reject) => {
  const port = new URL(self).port;
  http.get({ host: 'localhost', port, path: '/api/cookies', headers: { 'x-call': call } }, (res) => {
    let body = '';
    res.on('data', (chunk) => (body += chunk));
    res.on('end', () => resolve(new Response(res.statusCode + ' ' + body)));
  }).on('error', reject);
});
// Each probe names its call, so no two share an address and none is answered from the framework's cache.
let call = '';
const to = (path: string) => process.env.SYNTHETIC_UPSTREAM + path + '?call=' + call;
const cases: Record<string, () => Promise<Response>> = {
  text: () => fetch(to('/echo'), { method: 'POST', body: sent }),
  bytes: () => fetch(to('/echo'), { method: 'PUT', body: new TextEncoder().encode(sent) }),
  request: () => fetch(new Request(to('/echo'), { method: 'POST', body: sent })),
  stream: () => fetch(to('/echo'), { method: 'POST', duplex: 'half', body: new Blob([sent]).stream() } as RequestInit),
  signal: () => fetch(to('/echo'), { method: 'POST', body: sent, signal: AbortSignal.timeout(3000) }),
  uncached: () => fetch(to('/echo'), { method: 'POST', body: sent, cache: 'no-store' }),
  moved: () => fetch(to('/moved'), { method: 'POST', body: sent }),
  unfollowed: () => fetch(new Request(to('/echo'), { method: 'POST', body: sent, redirect: 'manual' })),
  held: () => fetch(to('/held'), { method: 'POST', body: sent, signal: AbortSignal.timeout(300) }),
  credentials: () => fetch(to('/away'), { headers: { authorization: 'Bearer synthetic' } }),
  self: selfCall,
  // The upstream over node:http: another server on loopback, which the guard refuses while it enforces.
  httpUpstream: () => new Promise<Response>((resolve, reject) => {
    http.get(to('/echo'), (res) => { res.resume(); res.on('end', () => resolve(new Response(String(res.statusCode)))); }).on('error', reject);
  }),
  selfFetch: () => fetch(new URL('/api/cookies?call=' + call, self.replace('127.0.0.1', 'localhost')), { cache: 'no-store' }),
};
export async function GET(request: Request) {
  const asked = new URL(request.url).searchParams;
  self = new URL(request.url).origin;
  call = asked.get('call') as string;
  try {
    const response = await cases[asked.get('case') as string]();
    return Response.json({ answer: await response.text() });
  } catch (error) {
    return Response.json({ error: (error as Error).name + ': ' + (error as Error).message });
  }
}`;
let outboundCalls = 0;
async function outbound(base, name) {
  const response = await fetch(`${base}/api/outbound?case=${name}&call=${++outboundCalls}`, { signal: AbortSignal.timeout(5000) }).catch(error => {
    throw new Error(`outbound "${name}" call did not settle: ${error.message}`);
  });
  return response.json();
}
async function outboundProbes(base) {
  for (const name of ['text', 'request', 'stream', 'signal', 'uncached', 'moved', 'unfollowed']) {
    assert.deepEqual(await outbound(base, name), { answer: 'POST {"a":1}' }, `outbound "${name}" call`);
  }
  assert.deepEqual(await outbound(base, 'bytes'), { answer: 'PUT {"a":1}' });
  // The caller's own time limit ends a call the far side never answers.
  assert.match((await outbound(base, 'held')).error, /^(TimeoutError|AbortError)/);
  // A redirect to another origin arrives without the credentials the first request carried.
  assert.deepEqual(await outbound(base, 'credentials'), { answer: 'authorization: none' });
}
// The application calling its own server, over node:http and fetch, by the loopback name: never refused.
async function selfCalls(base) {
  assert.deepEqual(await outbound(base, 'self'), { answer: '200 {"forwarded":"preserved"}' });
  assert.deepEqual(await outbound(base, 'selfFetch'), { answer: '{"forwarded":"preserved"}' });
}
// The upstream is a loopback address, which the guard refuses while it enforces. So the same calls are made
// again with the guard only observing: it still stands between the handler and the framework's fetch, and
// its report of each call is what shows that it did.
async function outboundUnderGuard() {
  env.PATCHSTACK_MODE = 'dry-run';
  try {
    await serve(async base => {
      await outboundProbes(base);
      assert.match(serverOutput, /DETECT \(dry-run\) phase=egress/);
    });
  } finally { delete env.PATCHSTACK_MODE; }
  console.log(`PASS Next ${version.next}: outbound calls with bodies arrive whole and settle under the outbound guard`);
}

async function probes(base, protectedApp) {
  const request = (url, init = {}) => fetch(base + url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  assert.equal((await request('/')).status, 200);
  const redirect = await request('/members');
  assert.equal(redirect.status, 307);
  assert.equal(new URL(redirect.headers.get('location'), base).pathname, '/login');
  assert.equal((await request('/members', { headers: { cookie: 'session=valid' } })).status, 200);
  assert.match(await (await request('/tenant')).text(), /Tenant fixture/);
  const cookies = await request('/api/cookies');
  assert.deepEqual(await cookies.json(), { forwarded: 'preserved' });
  assert.equal(cookies.headers.getSetCookie().length, 2);
  assert.ok(cookies.headers.getSetCookie().some(cookie => /session=renewed;.*HttpOnly/i.test(cookie)));
  assert.ok(cookies.headers.getSetCookie().some(cookie => cookie.startsWith('expired=;')));
  const json = await request('/api/contact', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hello' }) });
  assert.equal(json.status, 201);
  assert.deepEqual(await json.json(), { message: 'hello' });
  const leak = await request('/api/contact');
  const leakBody = await leak.text();
  assert.equal(leakBody.includes('synthetic-private-value'), !protectedApp);
  assert.equal(leak.headers.get('x-handler'), 'contact');
  assert.equal(leak.headers.getSetCookie().length, 2);
  const raw = ' { "message": "café", "n": 1 }\r\n';
  const digest = createHash('sha256').update(raw).digest('hex');
  const webhook = await request('/api/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': digest }, body: raw });
  assert.equal(webhook.status, 200);
  assert.equal(await webhook.text(), raw);
  const form = new FormData();
  form.set('message', 'hello');
  form.set('file', new Blob([new Uint8Array([0, 255, 13, 10, 65])]), 'example.bin');
  const upload = await request('/api/upload', { method: 'POST', body: form });
  assert.equal(upload.status, 200);
  assert.deepEqual(await upload.json(), { message: 'hello', name: 'example.bin', bytes: [0, 255, 13, 10, 65] });
  const events = await request('/api/events');
  const reader = events.body.getReader();
  try {
    const chunk = await reader.read();
    assert.equal(new TextDecoder().decode(chunk.value), 'data: synthetic-private-value\n\n');
  } finally { await reader.cancel(); }
  const head = await request('/api/contact', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const options = await request('/api/contact', { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.match(options.headers.get('allow'), /POST/);
  if (protectedApp) {
    const challenge = `${Date.now()}.${randomBytes(24).toString('hex')}`;
    const signature = createHmac('sha256',activationSecret).update(`patchstack-activation-request-v1\nOPTIONS\n/api/contact\n${challenge}`).digest('hex');
    const activation = await request('/api/contact',{method:'OPTIONS',headers:{'x-patchstack-activation':`${challenge}.${signature}`}});
    assert.equal(activation.status,200);
    const body = await activation.text();
    assert.equal(activation.headers.get('x-patchstack-activation'),createHmac('sha256',activationSecret).update(`patchstack-activation-response-v1\n${body}`).digest('hex'));
    assert.equal(JSON.parse(body).buildId,fixtureBuildId);
    assert.equal(JSON.parse(body).challenge,challenge);
    const invalid = await request('/api/contact',{method:'OPTIONS',headers:{'x-patchstack-activation':`${challenge}.${'0'.repeat(64)}`}});
    assert.equal(invalid.status,204,'invalid activation keeps normal OPTIONS routing');
  }
  assert.equal((await request('/api/error')).status, 500);
  const deny = await request('/api/contact', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"message":"synthetic-deny"}' });
  assert.equal(deny.status, protectedApp ? 403 : 201);
  // A page has no edited route handler: this assertion isolates the middleware guard.
  if (protectedApp) assert.equal((await request('/', { method: 'POST', body: 'synthetic-deny' })).status, 403);
  if (protectedApp) {
    assert.match((await outbound(base, 'text')).error, /Patchstack blocked an outbound request/);
    // The node:http guard is loaded inside the server bundle, not only the fetch one.
    assert.match((await outbound(base, 'httpUpstream')).error, /Patchstack blocked an outbound request/);
  } else {
    await outboundProbes(base);
    assert.deepEqual(await outbound(base, 'httpUpstream'), { answer: '200' });
  }
  await selfCalls(base);
  await charsetChecks(base, protectedApp);
  // Next's own proxy of the /tenant rewrite to its port reached the server.
  assert.doesNotMatch(serverOutput, /Failed to proxy/);
  console.log(`PASS Next ${version.next}: ${protectedApp ? 'protected' : 'baseline'} auth, rewrites, cookies, JSON, signed bytes, uploads, SSE, methods, errors and outbound calls`);
}

// A Pages Router API route parses a body in the charset it declares, here at its own path and at a public
// path a rewrite sends to it. Unguarded, the route gets the marker; guarded, the request is blocked, or
// refused with 415 when the guard does not read the charset. An App Router route reads UTF-8.
async function charsetChecks(base, protectedApp) {
  const send = (url, type, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': type }, body, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const wide = text => Buffer.from(text, 'utf16le');
  for (const url of ['/api/charset', '/inbound']) {
    const marked = await send(url, 'application/json; charset=utf-16le', wide('{"message":"synthetic-deny"}'));
    assert.equal(marked.status, protectedApp ? 403 : 200, `UTF-16LE JSON to ${url}`);
    if (!protectedApp) assert.match(await marked.text(), /synthetic-deny/);
    const unread = await send(url, 'text/plain; charset=utf-7', '+AHM-ynthetic-deny');
    assert.equal(unread.status, protectedApp ? 415 : 200, `UTF-7 text to ${url}`);
    if (!protectedApp) assert.match(await unread.text(), /synthetic-deny/);
    const fine = await send(url, 'application/json; charset=utf-16le', wide('{"message":"hello"}'));
    assert.equal(fine.status, 200);
    assert.match(await fine.text(), /hello/);
  }
  const appRouter = await send('/api/contact', 'application/json; charset=iso-8859-1', '{"message":"hello"}');
  assert.equal(appRouter.status, 201);
}

try {
  mkdirSync(app);
  const tarball = process.argv.includes('--tarball') ? path.resolve(value('--tarball')) : (() => {
    run('npm', ['run', 'build'], root);
    const packed = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', scratch], root));
    return path.join(scratch, packed[0].filename);
  })();
  put('package.json', JSON.stringify({ private: true, type: 'module', dependencies: {
    '@patchstack/connect': `file:${tarball}`, next: version.next, react: version.react, 'react-dom': version.react,
  }, devDependencies: { typescript: '5.9.3', '@types/react': version.types, '@types/node': '22.18.6' } }));
  // Single build worker keeps the fixture inexpensive in shared CI runners.
  put('next.config.mjs', "export default { experimental: { cpus: 1 }, async rewrites() { return [{ source: '/inbound', destination: '/api/charset' }]; } };");
  put('src/middleware.ts', middleware);
  put('src/app/layout.tsx', `export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`);
  put('src/app/page.tsx', `export default function Page() { return <main>Public fixture</main>; }`);
  put('src/app/members/page.tsx', `export default function Page() { return <main>Members fixture</main>; }`);
  put('src/app/tenant-home/page.tsx', `export default function Page() { return <main>Tenant fixture</main>; }`);
  put('src/app/api/contact/route.ts', `export const dynamic = 'force-dynamic';
    export async function POST(request: Request) { return Response.json(await request.json(), { status: 201 }); }
    export async function GET() { return new Response('synthetic-private-value', { headers: [['content-type', 'text/plain'], ['x-handler', 'contact'], ['set-cookie', 'first=1; HttpOnly'], ['set-cookie', 'second=2; Secure']] }); }`);
  put('src/app/api/webhook/route.ts', `import { createHash } from 'node:crypto';
    export async function POST(request: Request) {
      const bytes = Buffer.from(await request.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== request.headers.get('x-signature')) return new Response('bad signature', { status: 400 });
      return new Response(bytes, { headers: { 'content-type': 'text/plain' } });
    }`);
  put('src/app/api/upload/route.ts', `export async function POST(request: Request) {
    const form = await request.formData(); const file = form.get('file') as File;
    return Response.json({ message: form.get('message'), name: file.name, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) });
  }`);
  put('src/app/api/cookies/route.ts', `export async function GET(request: Request) { return Response.json({ forwarded: request.headers.get('x-app-auth') }); }`);
  put('src/app/api/events/route.ts', `export const dynamic = 'force-dynamic';
    export async function GET(request: Request) {
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: synthetic-private-value\\n\\n'));
      } }), { headers: { 'content-type': 'text/event-stream' } });
    }`);
  put('src/app/api/error/route.ts', `export const dynamic = 'force-dynamic';
    export async function GET() { throw new Error('synthetic application failure'); return new Response('unreachable'); }`);
  put('src/app/api/outbound/route.ts', outboundRoute);
  put('src/pages/api/charset.ts', `export default function handler(req: any, res: any) {
    res.status(200).send(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? null));
  }`);
  console.log(`Installing synthetic fixture: Next ${version.next}, React ${version.react}`);
  run('npm', ['install', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.equal(JSON.parse(read('node_modules/next/package.json')).version, version.next);
  const cli = ['node_modules/@patchstack/connect/dist/cli.js'];
  build();
  await serve(base => probes(base, false));
  run(process.execPath, [...cli, 'protect']);
  // No site identity is configured in this fixture, so its rules stay bundled. Disable all telemetry;
  // the synthetic key exercises only the local activation challenge, never an account or API.
  Object.assign(env,{PATCHSTACK_API_KEY:activationSecret,PATCHSTACK_TELEMETRY:'off'});
  put('src/patchstack.rules.json', JSON.stringify(rules));
  const composed = read('src/middleware.ts');
  const contact = read('src/app/api/contact/route.ts');
  assert.match(composed, /patchstack-next-composed/);
  assert.match(contact, /screenPatchstackResponse/);
  run(process.execPath, [...cli, 'protect']);
  assert.equal(read('src/middleware.ts'), composed);
  assert.equal(read('src/app/api/contact/route.ts'), contact);
  assert.match(run(process.execPath, [...cli, 'protect', '--check']), /guard is wired/);
  build();
  await serve(base => probes(base, true));
  await outboundUnderGuard();

  if (major === '16') {
    // A real proxy build must preserve routing and screen requests without competing middleware.
    rmSync(path.join(app, 'src/middleware.ts'));
    const proxy = middleware.replace('function middleware(', 'function proxy(');
    put('src/proxy.ts', proxy);
    assert.match(run(process.execPath, [...cli, 'protect']), /composed src\/proxy.ts/);
    const composedProxy = read('src/proxy.ts');
    assert.match(composedProxy, /patchstack-next-composed/);
    assert.equal(existsSync(path.join(app, 'src/middleware.ts')), false);
    run(process.execPath, [...cli, 'protect']);
    assert.equal(read('src/proxy.ts'), composedProxy);
    assert.match(run(process.execPath, [...cli, 'protect', '--check']), /guard is wired/);
    build();
    await serve(base => probes(base, true));
    console.log('PASS Next proxy: preserved routing, request screening, and no competing middleware');

    // A fresh Next 16 app gets a proxy too. No application routing is invented by this scaffold.
    rmSync(path.join(app, 'src/proxy.ts'));
    run(process.execPath, [...cli, 'protect']);
    assert.equal(existsSync(path.join(app, 'src/middleware.ts')), false);
    assert.match(read('src/proxy.ts'), /export async function proxy/);
    assert.match(run(process.execPath, [...cli, 'protect', '--check']), /guard is wired/);
    build();
    await serve(async base => {
      assert.equal((await fetch(base)).status, 200);
      assert.equal((await fetch(base, { method:'POST', body:'synthetic-deny' })).status, 403);
    });
    console.log('PASS new Next proxy: default scaffold builds and screens requests');
  }
} catch (error) {
  console.error(String(error.stack ?? error).replaceAll(scratch, '<fixture>').replaceAll(root, '<repository>'));
  if (serverOutput) console.error(serverOutput.replaceAll(scratch, '<fixture>').replaceAll(root, '<repository>'));
  process.exitCode = 1;
} finally {
  await stop();
  upstream.closeAllConnections();
  upstream.close();
  elsewhere.closeAllConnections();
  elsewhere.close();
  rmSync(scratch, { recursive: true, force: true });
}
