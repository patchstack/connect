import { describe, it, expect, beforeAll, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

// A REAL edge build test. The source-level "no static node import" check (edge-safe.test.ts) is
// necessary but NOT sufficient: bundlers FOLLOW dynamic imports, so `await import('node:fs')` still
// fails to resolve in an edge build. Only bundling the shipped artifact the way Next edge middleware /
// Cloudflare Workers / Deno do proves it. This test does exactly that with esbuild
// (platform: 'browser', nothing external) and then RUNS the bundle to prove behaviour survives.

const root = fileURLToPath(new URL('../../', import.meta.url));
const EDGE = root + 'dist/protect.edge.js';

async function bundlesForEdge(entry: string): Promise<{ ok: boolean; errors: string[] }> {
  const esbuild = await import('esbuild');
  try {
    await esbuild.build({ entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'browser', logLevel: 'silent' });
    return { ok: true, errors: [] };
  } catch (e: any) {
    return { ok: false, errors: (e.errors ?? []).map((x: any) => x.text) };
  }
}

describe('edge bundle', () => {
  beforeAll(() => {
    if (!existsSync(EDGE)) {
      // CI runs tests before the build; build just this artifact so the assertions are real.
      execFileSync(process.execPath, ['scripts/build-edge.mjs'], { cwd: root, stdio: 'ignore' });
    }
  }, 120_000);

  it('bundles for an edge runtime with no Node builtins available', async () => {
    const { ok, errors } = await bundlesForEdge(EDGE);
    expect(errors).toEqual([]);
    expect(ok).toBe(true);
  }, 60_000);

  it('contains no Node builtin import at all (static or dynamic), in the artifact or its chunks', () => {
    const chunks = readdirSync(root + 'dist').filter((f) => /^protect-edge-chunk-[^.]+\.js$/.test(f));
    // The probe runtime is in a chunk of its own, imported only when it is used.
    expect(chunks.length).toBeGreaterThan(0);
    const src = [EDGE, ...chunks.map((f) => root + 'dist/' + f)].map((f) => readFileSync(f, 'utf8')).join('\n');
    const refs = src.match(/(?:^|[\s(])(?:import|require)\s*\(?\s*["'](?:node:)?(?:fs|fs\/promises|path|os|dns|net|crypto|child_process|worker_threads|module|zlib)["']/gm);
    expect(refs ?? []).toEqual([]);
    expect(src).not.toMatch(/process\.(?:cwd|platform)\b/);
  });

  it('leaves the egress guard\'s Node surfaces out of the edge build', () => {
    // Defined only by `egress-node.js`, which patches node:http, node:https and node:net: the edge build
    // stubs it, in the artifact and in every chunk.
    const MARK = 'function patchHttpModule(';
    const files = ['protect.edge.js', ...readdirSync(root + 'dist').filter((f) => /^protect-edge-chunk-[^.]+\.js$/.test(f))];
    for (const file of files) expect(readFileSync(root + 'dist/' + file, 'utf8')).not.toContain(MARK);
  });

  it('reads globals Next.js does not list for its Edge Runtime off globalThis, not as free identifiers', () => {
    // Next.js builds edge code with a check that warns, in the consumer's build output, on any free
    // reference to a global its Edge Runtime does not list, guarded or not. A property read off
    // `globalThis` is feature detection it leaves alone. The names are the ones that check lists.
    const unlisted = [
      'clearImmediate', 'setImmediate', 'BroadcastChannel', 'ByteLengthQueuingStrategy', 'CompressionStream',
      'CountQueuingStrategy', 'DecompressionStream', 'DomException', 'MessageChannel', 'MessageEvent',
      'MessagePort', 'ReadableByteStreamController', 'ReadableStreamBYOBRequest',
      'ReadableStreamDefaultController', 'TransformStreamDefaultController', 'WritableStreamDefaultController',
    ];
    const src = readFileSync(EDGE, 'utf8');
    const free = new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)(?:${unlisted.join('|')})\\b`, 'g');
    expect(src.match(free) ?? []).toEqual([]);
  });

  it('decodes a content-encoded request body with DecompressionStream', async () => {
    const { gzipSync, deflateSync, brotliCompressSync } = await import('node:zlib');
    const { createProtection } = await import(EDGE);
    const rules = {
      firewall: [{ id: 'edge-enc', rule_v2: [{ parameter: 'post.title', match: { type: 'contains', value: 'sample-marker' } }] }],
      whitelists: [],
      whitelist_keys: {},
    };
    const skips: Array<{ reason: string }> = [];
    const p: any = await createProtection({ rules, mode: 'block', onSkip: (s: { reason: string }) => skips.push(s) });
    const app = p.fetch(() => new Response('ok'));
    const post = (body: Uint8Array, encoding: string) =>
      new Request('https://app.test/x', { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': encoding }, body });
    const matching = JSON.stringify({ title: 'a sample-marker b' });

    expect((await app(post(gzipSync(matching), 'gzip'))).status).toBe(403);
    expect((await app(post(deflateSync(matching), 'deflate'))).status).toBe(403);
    expect((await app(post(gzipSync(JSON.stringify({ title: 'ok' })), 'gzip'))).status).toBe(200);
    expect(skips).toEqual([]);

    // Brotli is decoded where this runtime's DecompressionStream supports it, and reported where not.
    let brotli = true;
    try {
      new DecompressionStream('brotli' as CompressionFormat);
    } catch {
      brotli = false;
    }
    const br = await app(post(brotliCompressSync(matching), 'br'));
    if (brotli) expect(br.status).toBe(403);
    else expect(skips).toContainEqual(expect.objectContaining({ reason: 'encoded-body' }));
  }, 60_000);

  it('bounds DecompressionStream output and reports what it could not decode', async () => {
    const { gzipSync, deflateRawSync } = await import('node:zlib');
    const { createProtection } = await import(EDGE);
    const rules = {
      firewall: [{ id: 'edge-raw', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: 'sample-marker' } }] }],
      whitelists: [],
      whitelist_keys: {},
    };
    const skips: Array<{ reason: string }> = [];
    const p: any = await createProtection({ rules, mode: 'block', maxBodyBytes: 8 * 1024 * 1024, onSkip: (s: { reason: string }) => skips.push(s) });
    const app = p.fetch(() => new Response('ok'));
    const post = (body: Uint8Array | string, encoding: string) =>
      new Request('https://app.test/x', { method: 'POST', headers: { 'content-type': 'text/plain', 'content-encoding': encoding }, body });

    expect((await app(post(gzipSync(gzipSync('sample-marker')), 'gzip, gzip'))).status).toBe(403);

    expect((await app(post(gzipSync(Buffer.alloc(4 * 1024 * 1024, 0x20)), 'gzip'))).status).toBe(200);
    expect(skips.map((s) => s.reason)).toEqual(['decode-ratio']);

    const corrupt = gzipSync('plain text');
    corrupt[corrupt.length - 6] ^= 0xff;
    await app(post(corrupt, 'gzip'));
    await app(post(deflateRawSync('plain text'), 'deflate'));
    expect(skips.map((s) => s.reason)).toEqual(['decode-ratio', 'decode-failed', 'decode-failed']);
  }, 60_000);

  it('still enforces rules when imported (no filesystem, cacheDir ignored)', async () => {
    const { createProtection } = await import(EDGE);
    const rules = {
      firewall: [{ id: 'edge-1', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: '__proto__' } }] }],
      whitelists: [],
      whitelist_keys: {},
    };
    // cacheDir is deliberately set: the disk tier must fail open on a filesystem-less runtime.
    const p: any = await createProtection({ rules, mode: 'block', cacheDir: '/tmp/ignored-on-edge' });
    const post = (body: string) =>
      new Request('https://app.test/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect((await p.fetch(() => new Response('ok'))(post('{"__proto__":{"x":1}}'))).status).toBe(403);
    expect((await p.fetch(() => new Response('ok'))(post('{"a":1}'))).status).toBe(200);
  }, 60_000);

  it('starts where there is no process global, as on a Worker without nodejs_compat', () => {
    const script = `
      const exit = process.exit.bind(process);
      const target = process.argv[1];
      delete globalThis.process;
      globalThis.fetch = async () => new Response('{}', { status: 503 });
      const { createProtection } = await import(target);
      const p = await createProtection({ siteUuid: '00000000-0000-4000-8000-000000000000', apiKey: 'k', reportManifest: false, refreshMs: 0, onError: () => {} });
      const res = await p.fetch(() => new Response('ok'))(new Request('https://app.test/'));
      console.log('status ' + res.status);
      exit(0);
    `;
    const env = { ...process.env };
    for (const name of Object.keys(env)) if (name.startsWith('PATCHSTACK_')) delete env[name];
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, EDGE], { encoding: 'utf8', env, timeout: 30_000 });
    expect(run.stderr).not.toMatch(/process is not defined/);
    expect(run.stdout.trim()).toBe('status 200');
  }, 60_000);

  it('starts with a cacheDir where every Node-only import is an empty module, as esbuild before 0.28.2 bundles it', async () => {
    // Such a bundler throws only on the first import of a module that throws, and hands back an empty module
    // after: the stand-in exports nothing on every import, and each import site checks for what it needs.
    expect(Object.keys(await import('../../src/protect/node-only.edge.js'))).toEqual(['available']);
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }));
    try {
      const { createProtection } = await import(EDGE);
      const p: any = await createProtection({
        siteUuid: '00000000-0000-4000-8000-000000000000', apiKey: 'k', cacheDir: '/tmp/ignored-on-edge',
        reportManifest: false, refreshMs: 0, onError: () => {},
      });
      expect((await p.fetch(() => new Response('ok'))(new Request('https://app.test/'))).status).toBe(200);
      await p.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  }, 60_000);

  it('leaves the Node server integrations out and says so when one is used', async () => {
    // The edge build swaps `node-servers.js` for `node-servers.edge.js`; both must keep the same exports.
    const node = await import('../../src/protect/node-servers.js');
    const edge = await import('../../src/protect/node-servers.edge.js');
    expect(Object.keys(edge).sort()).toEqual(Object.keys(node).sort());

    const src = readFileSync(EDGE, 'utf8');
    expect(src).not.toContain('HTTP/1.1 403 Forbidden');
    expect(src).not.toContain('patchstack-protect');

    const { createProtection, createVitePlugin } = await import(EDGE);
    expect(() => createVitePlugin()).toThrow(/edge runtime/);
    const p: any = await createProtection({ rules: { firewall: [], whitelists: [], whitelist_keys: {} }, mode: 'block' });
    expect(() => p.screenUpgrades({ emit() { return false; } })).toThrow(/edge runtime/);
    await p.stop();
  }, 60_000);

  it('is selected by edge conditions in package.json exports', () => {
    const pkg = JSON.parse(readFileSync(root + 'package.json', 'utf8'));
    const protect = pkg.exports['./protect'];
    for (const cond of ['workerd', 'worker', 'edge-light', 'deno', 'browser']) {
      expect(protect[cond]).toBe('./dist/protect.edge.js');
    }
    // Node gets the full build, and the types are nested per format: a CommonJS consumer resolving
    // `require` must be handed the `.d.cts` declarations, or TypeScript reads the ESM ones, concludes the
    // target is an ES module and refuses the `require`.
    expect(protect.import).toEqual({ types: './dist/protect.d.ts', default: './dist/protect.js' });
    expect(protect.require).toEqual({ types: './dist/protect.d.cts', default: './dist/protect.cjs' });

    // Condition order matters: an edge condition must be matched before the generic `import`.
    const keys = Object.keys(protect);
    expect(keys.indexOf('workerd')).toBeLessThan(keys.indexOf('import'));
    // And `default` must be last, or it shadows everything after it.
    expect(keys.indexOf('default')).toBe(keys.length - 1);
  });

  it.each(['missing', 'throws'])('boots with a process facade whose cwd is %s', async (cwdKind) => {
    const { build } = await import('esbuild');
    const built = await build({ entryPoints: [EDGE], bundle: true, write: false, format: 'iife',
      globalName: 'PatchstackRuntime', platform: 'browser', logLevel: 'silent' });
    const context = {
      Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
      setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto,
      console: { log() {}, warn() {}, error() {} },
      fetch: async () => new Response('unexpected network', { status: 503 }),
      process: { env: {}, ...(cwdKind === 'throws' ? { cwd() { throw new Error('unavailable on edge'); } } : {}) },
    };
    const runtime = runInNewContext(`${built.outputFiles[0]!.text}\nPatchstackRuntime`, context);
    const protection = await runtime.createProtection({
      mode: 'block', egress: true,
      rules: { firewall: [{ id: 'synthetic-edge-rule', rule_v2: [
        { parameter: 'get.input', match: { type: 'contains', value: 'synthetic-block' } },
      ] }], whitelists: [], whitelist_keys: {} },
    });
    try {
      expect((await protection.fetchGuard()(new Request('https://app.example/?input=synthetic-block'))).status).toBe(403);
      expect(await protection.fetchGuard()(new Request('https://app.example/?input=ordinary'))).toBeNull();
    } finally {
      await protection.stop();
    }
  });

  it('reports an encoded body it cannot decode where the runtime has no DecompressionStream', async () => {
    const { build } = await import('esbuild');
    const { gzipSync } = await import('node:zlib');
    const built = await build({ entryPoints: [EDGE], bundle: true, write: false, format: 'iife',
      globalName: 'PatchstackRuntime', platform: 'browser', logLevel: 'silent' });
    // No DecompressionStream in this context, and node:zlib is not in the edge build.
    const context = {
      Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
      setTimeout, clearTimeout, setInterval, clearInterval, crypto: globalThis.crypto,
      console: { log() {}, warn() {}, error() {} },
      fetch: async () => new Response('unexpected network', { status: 503 }),
      process: { env: {} },
    };
    const runtime = runInNewContext(`${built.outputFiles[0]!.text}\nPatchstackRuntime`, context);
    const skips: Array<{ reason: string }> = [];
    const protection = await runtime.createProtection({
      mode: 'block', onSkip: (s: { reason: string }) => skips.push(s),
      rules: { firewall: [{ id: 'synthetic-edge-body', rule_v2: [
        { parameter: 'raw', match: { type: 'contains', value: 'synthetic-block' } },
      ] }], whitelists: [], whitelist_keys: {} },
    });
    try {
      const encoded = new Request('https://app.example/x', { method: 'POST',
        headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' }, body: gzipSync('synthetic-block') });
      await protection.fetch(() => new Response('ok'))(encoded);
      // Reported as a body that could not be read, not screened as though its encoded bytes were the text.
      expect(skips.map((s) => s.reason)).toEqual(['encoded-body']);
    } finally {
      await protection.stop();
    }
  });

  it('ships the declarations both format conditions point at', () => {
    // The map can name a file the build never produces, and the failure surfaces three layers away as
    // "cannot find module" in a consumer's project.
    const pkg = JSON.parse(readFileSync(root + 'package.json', 'utf8'));
    const shipped = pkg.files as string[];

    for (const entry of [pkg.exports['.'], pkg.exports['./protect']]) {
      for (const condition of ['import', 'require'] as const) {
        const target = entry[condition] as { types: string; default: string };
        for (const file of [target.types, target.default]) {
          // `files` is the allowlist: a path outside it resolves locally and is absent from the tarball.
          expect(shipped.some((allowed) => file.startsWith(`./${allowed}`))).toBe(true);
          expect(existsSync(root + file.replace(/^\.\//, '')), `${file} is exported but not built`).toBe(true);
        }
      }
    }
  });
});
