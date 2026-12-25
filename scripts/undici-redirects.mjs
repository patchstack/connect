#!/usr/bin/env node
// Does the egress guard keep credentials to their origin on the redirects the `undici` package follows
// itself, in the versions applications install?
//
// The package's own fetch and its redirect handler follow a redirect inside undici, where neither the
// fetch wrapper nor the node:http guard sees it. The guard reads those through undici's diagnostics
// channels, whose shape differs between major versions, so each version is installed and run here in a
// process of its own (a process shares one global dispatcher across every undici copy it loads).
//
// fetch's follow is known by the name of its redirect step. A bundle minified after the build renames it,
// so the probes build plugins mark the step in undici's source first: each version is also bundled and
// minified with esbuild and with webpack (terser), with and without the plugins, and run the same way.
// Needs `npm run build` first (the plugins are taken from dist/).
//
// Run: node scripts/undici-redirects.mjs [--versions 5.0.0,6.29.2,...] [--keep] [--no-bundles]
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VERSIONS = ['5.0.0', '5.28.5', '5.29.0', '6.0.0', '6.21.3', '6.29.2', '7.0.0', '7.30.5'];
const GUARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/protect/egress.js');
const PROBES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/probes.js');
const BUNDLES = !process.argv.includes('--no-bundles');

if (process.argv[2] === '--child') {
  await child(process.argv[3], process.argv[4]);
} else {
  const at = process.argv.indexOf('--versions');
  const versions = at > 0 ? process.argv[at + 1].split(',') : VERSIONS;
  const dir = mkdtempSync(path.join(tmpdir(), 'undici-redirects-'));
  let failed = 0;
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"private":true}');
    const specs = versions.map((v) => `undici-${v}@npm:undici@${v}`);
    execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error', ...specs], {
      cwd: dir,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    for (const version of versions) {
      try {
        if (BUNDLES) await bundle(dir, version);
        const out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--child', dir, version], { encoding: 'utf8' });
        process.stdout.write(out);
      } catch (error) {
        failed++;
        process.stdout.write(error.stdout ?? '');
        process.stderr.write(error.stderr ?? String(error));
      }
    }
  } finally {
    if (!process.argv.includes('--keep')) rmSync(dir, { recursive: true, force: true });
  }
  if (failed > 0) {
    console.error(`${failed} undici version(s) failed`);
    process.exit(1);
  }
}

async function child(dir, version) {
  const http = await import('node:http');
  const { createRequire } = await import('node:module');
  const require = createRequire(path.join(dir, 'package.json'));
  const nativeFetch = globalThis.fetch;
  const { installEgressGuard } = await import(pathToFileURL(GUARD).href);
  const uninstall = await installEgressGuard({ shouldBlock: () => false, dnsScreen: false, redirectSensitiveHeaders: ['x-api-key'] });
  const undici = require(`undici-${version}`);
  // The same version's fetch from each minified bundle: [label, fetch, marked by the plugins].
  const bundled = BUNDLES
    ? [['esbuild, minified', 'esbuild-plain.cjs', false], ['esbuild, minified, with the plugin', 'esbuild-probes.cjs', true], ['webpack, minified', 'webpack-plain/main.js', false], ['webpack, minified, with the plugin', 'webpack-probes/main.js', true]]
      .map(([label, file, marked]) => [label, require(path.join(dir, `b-${version}`, 'out', file)), marked])
    : [];

  const seen = [];
  const server = () => new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/redir') {
        res.writeHead(Number(url.searchParams.get('s') ?? 302), { location: url.searchParams.get('to') });
        return res.end('moved');
      }
      seen.push({ host: req.headers.host, path: url.pathname, key: req.headers['x-api-key'], auth: req.headers.authorization, cookie: req.headers.cookie });
      res.end('ok');
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const a = await server();
  const b = await server();
  // Another origin: the same server by another name.
  const A = `http://127.0.0.1:${a.address().port}`;
  const B = `http://localhost:${b.address().port}`;
  const redirect = (from, to, status = 302) => `${from}/redir?s=${status}&to=${encodeURIComponent(to)}`;
  const headers = { 'x-api-key': 'K', authorization: 'Bearer T', cookie: 'sid=S' };

  const failures = [];
  const expect = (name, ok, detail) => {
    if (!ok) failures.push(`${name}: ${JSON.stringify(detail)}`);
  };
  const last = () => seen.at(-1) ?? {};
  const run = async (name, fn, check) => {
    seen.length = 0;
    try {
      await fn();
      check(last());
    } catch (error) {
      failures.push(`${name}: threw ${error.message}`);
    }
  };

  // The redirect handler: `maxRedirections` up to 6.x, the redirect interceptor from 7.x.
  // The package's own agent, so the requests are this version's: the global dispatcher is shared by
  // every undici in the process, Node's own included.
  const redirecting = typeof new undici.Agent().compose === 'function' && undici.interceptors?.redirect
    ? { dispatcher: new undici.Agent().compose(undici.interceptors.redirect({ maxRedirections: 5 })) }
    : { dispatcher: new undici.Agent({ maxRedirections: 5 }) };
  const own = new undici.Agent();
  const request = (url, init = {}) => undici.request(url, { ...redirecting, ...init }).then((r) => r.body.text());
  const fetchText = (f, url, init) => f(url, init).then((r) => r.text());

  for (const [label, follow] of [
    ['fetch', (url, init) => fetchText(undici.fetch, url, init)],
    ['fetch on its own agent', (url, init) => fetchText(undici.fetch, url, { ...init, dispatcher: own })],
    ['request', request],
  ]) {
    await run(`${label}: another origin`, () => follow(redirect(A, `${B}/land`), { headers }), (got) =>
      expect(`${label}: another origin`, got.key === undefined && got.auth === undefined && got.cookie === undefined, got));
    await run(`${label}: 307 to another origin`, () => follow(redirect(A, `${B}/land`, 307), { headers }), (got) =>
      expect(`${label}: 307 to another origin`, got.key === undefined, got));
    await run(`${label}: same origin`, () => follow(redirect(A, `${A}/land`), { headers }), (got) =>
      expect(`${label}: same origin`, got.key === 'K', got));
    await run(`${label}: back to the first origin`, () => follow(redirect(A, redirect(B, `${A}/land`)), { headers }), (got) =>
      expect(`${label}: back to the first origin`, got.key === undefined, got));
  }

  // An application that follows a redirect itself sends what it chooses.
  await run('fetch: manual, followed by the application', async () => {
    const res = await undici.fetch(redirect(A, `${B}/land`), { headers, redirect: 'manual' });
    await res.text();
    await fetchText(undici.fetch, res.headers.get('location'), { headers: { 'x-api-key': 'B-KEY' } });
  }, (got) => expect('fetch: manual, followed by the application', got.key === 'B-KEY', got));

  // A request of its own to the Location's origin, made while fetch follows, keeps its credentials.
  await run('fetch: a concurrent request to the same origin', async () => {
    seen.length = 0;
    await Promise.all([
      fetchText(undici.fetch, redirect(A, `${B}/land`), { headers }),
      fetchText(undici.fetch, `${B}/own`, { headers: { 'x-api-key': 'B-KEY' } }),
    ]);
  }, () => {
    const own = seen.find((s) => s.path === '/own');
    const land = seen.find((s) => s.path === '/land');
    expect('fetch: a concurrent request to the same origin', own?.key === 'B-KEY' && land?.key === undefined, seen);
  });

  // fetch from a minified bundle: its redirect step keeps no name, so only a marked one is known.
  for (const [label, bundledFetch, marked] of bundled) {
    await run(`${label}: another origin`, () => fetchText(bundledFetch, redirect(A, `${B}/land`), { headers }), (got) =>
      expect(`${label}: another origin`, marked ? got.key === undefined : got.key === 'K', got));
    await run(`${label}: same origin`, () => fetchText(bundledFetch, redirect(A, `${A}/land`), { headers }), (got) =>
      expect(`${label}: same origin`, got.key === 'K', got));
    await run(`${label}: manual, followed by the application`, async () => {
      const res = await bundledFetch(redirect(A, `${B}/land`), { headers, redirect: 'manual' });
      await res.text();
      await fetchText(bundledFetch, res.headers.get('location'), { headers });
    }, (got) => expect(`${label}: manual, followed by the application`, got.key === 'K', got));
  }

  // Node's own fetch, saved before the guard wrapped the global one.
  if (typeof nativeFetch === 'function') {
    await run('saved global fetch: another origin', () => fetchText(nativeFetch, redirect(A, `${B}/land`), { headers }), (got) =>
      expect('saved global fetch: another origin', got.key === undefined, got));
  }

  uninstall();
  a.close();
  b.close();
  a.closeAllConnections?.();
  b.closeAllConnections?.();
  if (failures.length > 0) {
    console.log(`undici ${version}: FAIL\n  ${failures.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`undici ${version}: ok`);
  process.exit(0);
}

/**
 * Bundle one version's fetch four ways, minified: esbuild and webpack (terser), each with and without
 * the probes plugins. The bundles are built from a copy installed under its own name, as an application
 * has it.
 */
async function bundle(dir, version) {
  const { cpSync, mkdirSync } = await import('node:fs');
  const root = path.join(dir, `b-${version}`);
  mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  cpSync(path.join(dir, 'node_modules', `undici-${version}`), path.join(root, 'node_modules', 'undici'), { recursive: true });
  writeFileSync(path.join(root, 'package.json'), '{"private":true}');
  writeFileSync(path.join(root, 'entry.cjs'), "module.exports = require('undici').fetch;\n");
  const probes = await import(pathToFileURL(PROBES).href);
  const { build } = await import('esbuild');
  const esbuildOptions = { entryPoints: [path.join(root, 'entry.cjs')], bundle: true, minify: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent', absWorkingDir: root };
  await build({ ...esbuildOptions, outfile: path.join(root, 'out', 'esbuild-plain.cjs') });
  await build({ ...esbuildOptions, outfile: path.join(root, 'out', 'esbuild-probes.cjs'), plugins: [probes.patchstackProbesEsbuild({ cacheDir: false })] });
  const { default: webpack } = await import('webpack');
  for (const [name, plugins] of [['webpack-plain', []], ['webpack-probes', [new probes.PatchstackProbesWebpackPlugin({ cacheDir: false })]]]) {
    const compiler = webpack({
      mode: 'production',
      context: root,
      entry: './entry.cjs',
      target: 'node',
      output: { path: path.join(root, 'out', name), filename: 'main.js', library: { type: 'commonjs2' } },
      externalsPresets: { node: true },
      ignoreWarnings: [() => true],
      plugins,
    });
    await new Promise((resolve, reject) => compiler.run((error, stats) => {
      compiler.close(() => {});
      if (error || stats.hasErrors()) reject(error ?? new Error(stats.toString('errors-only')));
      else resolve();
    }));
  }
}
