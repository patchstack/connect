// Probe rules without a guard: the code `probes instrument` writes starts them with the server
// (`src/protect/probes/self-start.js`). Each case runs a small server as a process of its own, on the built
// starter.
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { nodeFileTrace } from '@vercel/nft';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { instrumentOnDisk, restoreOnDisk } from '../../src/probes/disk.js';
import { formatProbeVerify, probeVerifyPassed, verifyProbes } from '../../src/probes/verify.js';
import { wrapNextEntries } from '../../src/probes/next-entry.js';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { gatherProbeMap } from '../../src/probes/webpack.js';
import { ON_DISK_START } from '../../src/probes/webpack-loader.js';
import { startSource } from '../../src/protect/probes/stub.js';
import { instrumentationGuard, recordedApps, startsHere } from '../../src/probes/starter.js';
import { probeChecks } from '../../src/protect/install/probes.js';
import { recordedApp, runningApp } from '../../src/protect/probes/self-start.js';
import { repoRoot, scratchDir } from './helpers.js';

const built = existsSync(join(repoRoot, 'dist', 'probes-start.cjs')) && existsSync(join(repoRoot, 'dist', 'protect.cjs'));
const SITE = '0b0f0c8e-1111-4222-8333-944445555666';
const KEY = `${'0123456789abcdef'.repeat(2)}01234567-1`;
const READER = `rr_${'fedcba9876543210'.repeat(3)}-7`;
const STARTED = 'probe rules started without a guard';

const patch = (value: string) => ({
  id: 'R1', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'equals', value: '42' },
  action: 'patch', mode: 'block', patch: [{ op: 'set', at: 'arg:0', value }],
});
const block = { id: 'R2', kind: 'probe', probe: { package: 'lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'equals', value: '42' }, action: 'block', mode: 'block' };
const bundle = (probes: unknown[], more: object = {}) => ({ firewall: [], whitelists: [], whitelist_keys: {}, probes, ...more });

const SERVER = `
const http = require('node:http'); const lib = require('lib');
http.createServer((req, res) => {
  const x = new URL(req.url, 'http://x').searchParams.get('x');
  if (x === 'late') { res.end('late'); require('./guard.js'); return; }
  if (x === 'throw') throw new Error('from the app');
  res.end(lib.parse(x));
}).listen(0, '127.0.0.1', function () { console.log('port ' + this.address().port); });
process.on('uncaughtException', (error) => console.log('uncaught ' + error.message));
`;
const GUARD = `
const { createProtection } = require(${JSON.stringify(join(repoRoot, 'dist', 'protect.cjs'))});
exports.protection = createProtection({ siteUuid: ${JSON.stringify(SITE)}, rules: { firewall: [] }, mode: 'block', egress: false, reportManifest: false });
exports.protection.then(() => console.log('guard ready'), (error) => console.log('guard failed ' + error.message));
`;

let root: string;
let app: string;
let remove: () => void;
let children: ChildProcess[] = [];
let api: http.Server;
let served: object | null;
let fetched: number;
let slow: number;
let credentials: Set<string>;

const write = (file: string, text: string, dir = app) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};

function environment(more: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // What the test run sets for itself says "a test": the starter stays silent there.
  for (const [name, value] of Object.entries(process.env)) if (!/^(?:PATCHSTACK_|VITEST|NODE_ENV$|NODE_TEST|JEST_|TEST$|npm_)/.test(name)) env[name] = value;
  const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  for (const name of ['PULSE_RULES_URL', 'API_URL', 'API_BASE', 'WAF_API_URL', 'ENDPOINT', 'PULSE_TOKEN_URL']) env[`PATCHSTACK_${name}`] = url;
  return { ...env, ...more };
}

const instrument = () => instrumentOnDisk(join(app, 'node_modules'), { include: '*', appDir: app, trivialFunctions: true } as Parameters<typeof instrumentOnDisk>[1]);

async function start(env: Record<string, string> = {}, dir = app, script = 'server.js') {
  const child = spawn(process.execPath, [script], { cwd: dir, env: environment(env), stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const run = { log: '', get: (x: string, headers: Record<string, string> = {}) => request(port, x, headers), until: async (text: string | RegExp) => {
    for (let i = 0; i < 400 && !(typeof text === 'string' ? run.log.includes(text) : text.test(run.log)); i++) await new Promise((r) => setTimeout(r, 25));
    expect(run.log).toMatch(text);
  } };
  child.stdout!.on('data', (chunk) => (run.log += chunk));
  child.stderr!.on('data', (chunk) => (run.log += chunk));
  // Not the "support " of a warning Node may log first.
  await run.until(/\bport \d+\n/);
  const port = Number(/\bport (\d+)/.exec(run.log)![1]);
  return run;
}

/** Ends the servers started so far, whose reports carry their credential, and lets what they sent arrive. */
async function stopChildren() {
  await Promise.all(children.map((child) => new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill('SIGKILL');
  })));
  children = [];
  await new Promise((resolve) => setTimeout(resolve, 100));
}

function request(port: number, x: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    http.get({ port, host: '127.0.0.1', path: `/?x=${x}`, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve(res.statusCode === 200 ? text : String(res.statusCode)));
    }).on('error', reject);
  });
}

beforeEach(async () => {
  ({ dir: root, remove } = scratchDir('self-start'));
  app = join(root, 'app');
  write('package.json', '{"name":"app","version":"1.0.0"}');
  write('server.js', SERVER);
  write('guard.js', GUARD);
  write('node_modules/lib/package.json', '{"name":"lib","version":"1.0.0"}');
  write('node_modules/lib/index.js', 'exports.parse = function (value) { return "got " + value; };\n');
  write('patchstack/rules.json', JSON.stringify(bundle([patch('patched')])));
  served = null;
  fetched = 0;
  slow = 0;
  credentials = new Set();
  api = http.createServer(async (req, res) => {
    let sent = '';
    for await (const chunk of req) sent += chunk;
    for (const found of (sent + JSON.stringify(req.headers)).match(/rr_[0-9a-f]{48}|(?:0123456789abcdef){2}01234567/g) ?? []) credentials.add(found);
    if (req.method === 'GET') fetched++;
    if (slow > 0) await new Promise((resolve) => setTimeout(resolve, slow));
    res.statusCode = req.method === 'GET' && served === null ? 503 : 200;
    res.setHeader('content-type', 'application/json');
    res.end(req.method === 'GET' && served !== null ? JSON.stringify(served) : '{}');
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  for (const child of children) child.kill('SIGKILL');
  children = [];
  await new Promise((resolve) => api.close(resolve));
  remove();
});

describe.skipIf(!built)('probe rules with no guard', () => {
  it('apply the recorded fallback rules from the first request, wherever the app is copied to', async () => {
    instrument();
    // The rules file and Connect need not ship: the starter has what it needs.
    const elsewhere = join(root, 'deployed');
    cpSync(app, elsewhere, { recursive: true });
    rmSync(join(elsewhere, 'patchstack'), { recursive: true });
    const run = await start({}, elsewhere);
    expect(await run.get('42')).toBe('got patched');
    expect(await run.get('41')).toBe('got 41');
    await run.until(STARTED);
  }, 30_000);

  it('are in a deployment a file tracer made', async () => {
    instrument();
    const { fileList } = await nodeFileTrace([join(app, 'server.js')], { base: app });
    expect([...fileList]).toContain('node_modules/.patchstack-probes/start.cjs');
  }, 30_000);

  it('block with 403, and an error of the app stays an uncaught exception', async () => {
    write('patchstack/rules.json', JSON.stringify(bundle([block])));
    instrument();
    const run = await start();
    // The first request waited for the rules: what its listener throws is still not a rejection.
    const thrown = run.get('throw').catch(() => 'closed');
    await run.until('uncaught from the app');
    expect(await run.get('42')).toBe('403');
    expect(await run.get('41')).toBe('got 41');
    for (const child of children) child.kill('SIGKILL');
    await thrown;
  }, 30_000);

  it('come live from the API with one fetch, change with an update, and obey the kill switch', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    instrument();
    served = bundle([patch('live')]);
    const run = await start({ PATCHSTACK_API_KEY: KEY });
    expect(await Promise.all([run.get('42'), run.get('42')])).toEqual(['got live', 'got live']);
    expect(fetched).toBe(1);
    served = bundle([block]);
    expect(await run.get('42', { 'x-patchstack-sync': '1' })).toBe('403');
    served = bundle([block], { probes_off: true });
    await new Promise((resolve) => setTimeout(resolve, 15_500));
    expect(await run.get('42', { 'x-patchstack-sync': '1' })).toBe('got 42');
  }, 60_000);

  it('come live with the read-only credential of the rules file where the environment has no key', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('.patchstackrc.local.json', JSON.stringify({ apiKey: KEY }));
    // Nothing to fall back to: only the credential makes these rules apply.
    write('patchstack/rules.json', JSON.stringify({ ...bundle([]), _patchstack: { rules_reader: READER } }));
    process.env.PATCHSTACK_API_KEY = KEY;
    try {
      instrument();
    } finally {
      delete process.env.PATCHSTACK_API_KEY;
    }
    expect(readFileSync(join(app, 'node_modules', '.patchstack-probes', 'start.cjs'), 'utf8')).not.toContain(KEY.slice(0, 40));
    const elsewhere = join(root, 'deployed');
    cpSync(app, elsewhere, { recursive: true });
    for (const name of ['patchstack', '.patchstackrc.json', '.patchstackrc.local.json']) rmSync(join(elsewhere, name), { recursive: true });
    served = bundle([patch('live')]);
    const run = await start({}, elsewhere);
    expect(await run.get('42')).toBe('got live');
    expect(fetched).toBe(1);
    served = bundle([block]);
    expect(await run.get('42', { 'x-patchstack-sync': '1' })).toBe('403');
    served = bundle([block], { probes_off: true });
    await new Promise((resolve) => setTimeout(resolve, 15_500));
    expect(await run.get('42', { 'x-patchstack-sync': '1' })).toBe('got 42');
    expect([...credentials]).toEqual([READER.slice(0, 51)]);
    // A key in the environment goes first, as in a guard.
    await stopChildren();
    credentials.clear();
    const keyed = await start({ PATCHSTACK_API_KEY: KEY }, elsewhere);
    await keyed.get('42');
    expect([...credentials]).toEqual([KEY.slice(0, 40)]);
  }, 60_000);

  it('keep the rules last fetched, and the switch, for a restart while the service is down', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('patchstack/rules.json', JSON.stringify({ ...bundle([patch('recorded')]), _patchstack: { rules_reader: READER } }));
    instrument();
    const outage = async () => {
      await stopChildren();
      served = null;
      return (await start()).get('42');
    };
    served = bundle([block]);
    expect(await (await start()).get('42')).toBe('403');
    expect(await outage()).toBe('403');
    await stopChildren();
    served = bundle([block], { probes_off: true });
    expect(await (await start()).get('42')).toBe('got 42');
    expect(await outage()).toBe('got 42');
  }, 60_000);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('run from a folder that cannot be written, without a word about it', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('patchstack/rules.json', JSON.stringify({ ...bundle([block]), _patchstack: { rules_reader: READER } }));
    instrument();
    chmodSync(app, 0o555);
    try {
      served = bundle([patch('live')]);
      const run = await start();
      expect(await run.get('42')).toBe('got live');
      expect(run.log).not.toMatch(/EACCES|\.patchstack\b|not current/);
      await stopChildren();
      served = null;
      expect(await (await start()).get('42')).toBe('403');
      expect(existsSync(join(app, '.patchstack'))).toBe(false);
    } finally {
      chmodSync(app, 0o755);
    }
  }, 60_000);

  it('keep the rules of two applications started from one working directory apart', async () => {
    const sites = { a: SITE, b: SITE.replace('0b0f0c8e', '1c1f1c1e') };
    for (const [name, siteUuid] of Object.entries(sites)) {
      write(`apps/${name}/package.json`, JSON.stringify({ name }));
      write(`apps/${name}/server.js`, SERVER);
      write(`apps/${name}/.patchstackrc.json`, JSON.stringify({ siteUuid }));
      write(`apps/${name}/patchstack/rules.json`, JSON.stringify({ ...bundle([]), _patchstack: { rules_reader: READER } }));
      instrumentOnDisk(join(app, 'node_modules'), { include: '*', appDir: join(app, 'apps', name), trivialFunctions: true } as Parameters<typeof instrumentOnDisk>[1]);
    }
    for (const [name, value] of [['a', 'for a'], ['b', 'for b']] as const) {
      served = bundle([patch(value)]);
      expect(await (await start({}, app, `apps/${name}/server.js`)).get('42')).toBe(`got ${value}`);
      await stopChildren();
    }
    served = null;
    expect(await (await start({}, app, 'apps/a/server.js')).get('42')).toBe('got for a');
    expect(await (await start({}, app, 'apps/b/server.js')).get('42')).toBe('got for b');
  }, 60_000);

  it('never run another application of the workspace with the site of the one instrumented', async () => {
    const OTHER = SITE.replace('0b0f0c8e', '1c1f1c1e');
    for (const name of ['a', 'b']) {
      write(`apps/${name}/package.json`, JSON.stringify({ name }));
      write(`apps/${name}/server.js`, SERVER);
    }
    write('apps/a/.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('apps/a/patchstack/rules.json', JSON.stringify({ ...bundle([block]), _patchstack: { rules_reader: READER } }));
    instrumentOnDisk(join(app, 'node_modules'), { include: '*', appDir: join(app, 'apps', 'a'), trivialFunctions: true } as Parameters<typeof instrumentOnDisk>[1]);
    served = bundle([block]);
    expect(await (await start({}, join(app, 'apps', 'a'))).get('42')).toBe('403');
    // Its report of the block carries its credential too.
    await stopChildren();
    credentials.clear();
    fetched = 0;
    const none = await start({}, join(app, 'apps', 'b'));
    expect(await none.get('42')).toBe('got 42');
    // It says so once, as the application may be meant to have some.
    await none.until('no probe rules started: this server runs as package "b", and those set up here are for "a"');
    expect(none.log).not.toContain('started without a guard');
    expect([fetched, credentials.size]).toEqual([0, 0]);
    // With a site of its own, it is that one.
    const own = READER.replace('rr_fedc', 'rr_abcd');
    write('apps/b/.patchstackrc.json', JSON.stringify({ siteUuid: OTHER }));
    write('apps/b/patchstack/rules.json', JSON.stringify({ ...bundle([]), _patchstack: { rules_reader: own } }));
    write('node_modules/@patchstack/connect/package.json', '{"name":"@patchstack/connect"}');
    cpSync(join(repoRoot, 'dist', 'probes-start.cjs'), join(app, 'node_modules', '@patchstack', 'connect', 'dist', 'probes-start.cjs'));
    expect(await (await start({}, join(app, 'apps', 'b'))).get('42')).toBe('403');
    expect([...credentials]).toEqual([own.slice(0, 51)]);
  }, 30_000);

  it('never take the rules file of a package in the project where nothing was recorded for it', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    rmSync(join(app, 'patchstack'), { recursive: true });
    write('server/package.json', '{"name":"api"}');
    write('server/patchstack/rules.json', JSON.stringify(bundle([patch('api')])));
    instrumentOnDisk(join(app, 'node_modules'), { include: '*', appDir: join(app, 'server'), trivialFunctions: true } as Parameters<typeof instrumentOnDisk>[1]);
    expect(await (await start()).get('42')).toBe('got 42');
  }, 30_000);

  it('leave a recorded site for the one the project has now', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('patchstack/rules.json', JSON.stringify({ ...bundle([block]), _patchstack: { rules_reader: READER } }));
    instrument();
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE.replace('0b', '1c') }));
    rmSync(join(app, 'patchstack'), { recursive: true });
    served = bundle([block]);
    expect(await (await start()).get('42')).toBe('got 42');
    expect(credentials.size).toBe(0);
  }, 30_000);

  it('start in a package of the project they were recorded for, and see its new site', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('patchstack/rules.json', JSON.stringify({ ...bundle([block]), _patchstack: { rules_reader: READER } }));
    write('server/package.json', '{"name":"server","private":true}');
    write('server/server.js', SERVER);
    instrument();
    served = bundle([block]);
    expect(await (await start({}, join(app, 'server'))).get('42')).toBe('403');
    await stopChildren();
    credentials.clear();
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE.replace('0b', '1c') }));
    rmSync(join(app, 'patchstack'), { recursive: true });
    expect(await (await start({}, join(app, 'server'))).get('42')).toBe('got 42');
    expect(credentials.size).toBe(0);
  }, 30_000);

  it('start where every dependency is an ES module, whose files name no `import.meta`', async () => {
    write('node_modules/lib/package.json', '{"name":"lib","version":"1.0.0","type":"module","exports":"./index.js"}');
    write('node_modules/lib/index.js', 'export function parse(value) { return "got " + value; }\nexport default { parse };\n');
    write('patchstack/rules.json', JSON.stringify(bundle([{ ...block, probe: { package: 'lib', function: 'parse' } }])));
    write('server.js', SERVER.replace("require('lib')", "require('lib').default"));
    instrument();
    const code = readFileSync(join(app, 'node_modules', 'lib', 'index.js'), 'utf8');
    expect(code).toContain('net.server.socket');
    // Jest's transforms make such a file CommonJS, where it is a syntax error.
    expect(code).not.toContain('import.meta');
    expect(await (await start()).get('42')).toBe('403');
  }, 30_000);

  it('run no handler for a client that left while its request waited for the rules', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('server.js', SERVER.replace("if (x === 'late')", "if (x === 'gone') console.log('handled gone');\n  if (x === 'late')"));
    instrument();
    slow = 1_000;
    served = bundle([block]);
    const run = await start({ PATCHSTACK_API_KEY: KEY });
    const port = Number(/port (\d+)/.exec(run.log)![1]);
    await new Promise<void>((resolve) => {
      const left = http.get({ port, host: '127.0.0.1', path: '/?x=gone', agent: false }).on('error', () => resolve());
      setTimeout(() => left.destroy(), 200);
    });
    expect(await run.get('42')).toBe('403');
    expect(run.log).not.toContain('handled gone');
  }, 30_000);

  it('start from a call to the starter alone, with no HTTP server, once', () => {
    write('patchstack/rules.json', JSON.stringify(bundle([block])));
    instrument();
    const file = join(app, 'node_modules', '.patchstack-probes', 'start.cjs');
    const code = `const starter = require(${JSON.stringify(file)});
      const again = starter.start();
      const until = Date.now() + 5000;
      const poll = setInterval(() => {
        const protection = globalThis[Symbol.for('@patchstack/connect.probesStarted')] === true;
        if (protection || Date.now() > until) { clearInterval(poll); setTimeout(() => { console.log(JSON.stringify({ protection, again })); process.exit(); }, 500); }
      }, 20);`;
    const run = spawnSync(process.execPath, ['-e', code], { cwd: app, encoding: 'utf8', env: { PATH: process.env.PATH } });
    expect(run.stdout).toContain('{"protection":true,"again":true}');
    expect(run.stdout).toMatch(STARTED);
  }, 20_000);

  it('get a new credential with the next `probes instrument`, though no file changes', () => {
    const starter = () => readFileSync(join(app, 'node_modules', '.patchstack-probes', 'start.cjs'), 'utf8');
    instrument();
    expect(starter()).not.toContain('rr_fe');
    for (const reader of [READER, READER.replace('-7', '-8')]) {
      write('patchstack/rules.json', JSON.stringify({ ...bundle([block]), _patchstack: { rules_reader: reader } }));
      expect(instrument().instrumented).toBe(0);
      expect(starter()).toContain(reader);
    }
  });

  it('apply the recorded rules where there is no credential at all, and say that a key is missing where there are none', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    instrument();
    const run = await start();
    expect(await run.get('42')).toBe('got patched');
    expect(run.log).not.toContain('credential');
    rmSync(join(app, 'patchstack'), { recursive: true });
    instrument();
    const none = await start();
    expect(await none.get('42')).toBe('got 42');
    expect(none.log).toMatch(/probe rules are not running: .*credential for site .*Set PATCHSTACK_API_KEY/);
    expect(none.log.match(/not running/g)).toHaveLength(1);
    expect(fetched).toBe(0);
  }, 30_000);

  it('serve the app where the API and the rules are missing or unreadable', async () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('patchstack/rules.json', '{');
    instrument();
    const run = await start({ PATCHSTACK_API_KEY: KEY });
    expect(await run.get('42')).toBe('got 42');
    rmSync(join(app, 'node_modules', '.patchstack-probes', 'start.cjs'));
    const without = await start();
    expect(await without.get('42')).toBe('got 42');
    expect(without.log).not.toContain('patchstack');
  }, 30_000);

  it.each<[string, Record<string, string>]>([
    ['PATCHSTACK_PROBES=0', { PATCHSTACK_PROBES: '0' }],
    ['a test run', { NODE_ENV: 'test' }],
    ['a test script', { npm_lifecycle_event: 'test:e2e' }],
    ['a build', { npm_lifecycle_event: 'build' }],
  ])('stay off under %s', async (_name, env) => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    instrument();
    served = bundle([block]);
    const run = await start({ PATCHSTACK_API_KEY: KEY, ...env });
    expect(await run.get('42')).toBe('got 42');
    expect(run.log).not.toContain('patchstack');
    expect(fetched).toBe(0);
  }, 30_000);

  it('only report in dry-run mode, and stay off where the project switched probes off', async () => {
    write('patchstack/rules.json', JSON.stringify(bundle([block])));
    instrument();
    expect(await (await start({ PATCHSTACK_MODE: 'dry-run' })).get('42')).toBe('got 42');
    write('.patchstackrc.json', JSON.stringify({ probes: { enabled: false } }));
    const off = await start();
    expect(await off.get('42')).toBe('got 42');
    expect(off.log).not.toContain('patchstack');
  }, 30_000);

  it('do nothing in a script that serves nothing', () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    instrument();
    // Its own HTTP request opens a client socket, which is no server's.
    write('script.js', `const lib = require('lib'); const net = require('node:net');
const s = net.createServer((c) => c.end()).listen(0, () => net.connect(s.address().port).on('close', () => { s.close(); console.log(lib.parse('42')); }).resume());
process.on('exit', () => console.log(Object.hasOwn(globalThis, Symbol.for('@patchstack/connect.probesStarted'))));`);
    expect(execFileSync(process.execPath, ['script.js'], { cwd: app, env: environment({ PATCHSTACK_API_KEY: KEY }), encoding: 'utf8', timeout: 20_000 })).toBe('got 42\nfalse\n');
    expect(fetched).toBe(0);
  }, 30_000);

  it('go with `probes restore`', () => {
    instrument();
    restoreOnDisk(join(app, 'node_modules'));
    expect(existsSync(join(app, 'node_modules', '.patchstack-probes'))).toBe(false);
    expect(readFileSync(join(app, 'node_modules', 'lib', 'index.js'), 'utf8')).not.toContain('patchstack');
  });
});

describe.skipIf(!built)('a guard beside them', () => {
  it('runs the rules alone when it loads first: one fetch, and nothing started without it', async () => {
    write('server.js', `require('./guard.js');${SERVER}`);
    instrument();
    served = bundle([patch('live')]);
    const run = await start({ PATCHSTACK_API_KEY: KEY });
    await run.get('41');
    await run.until('guard ready');
    expect(await run.get('42')).toBe('got live');
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(fetched).toBe(1);
    expect(run.log).not.toContain(STARTED);
  }, 30_000);

  it('of an older Connect version runs them, once it announced its rules', async () => {
    write('server.js', `Object.defineProperty(globalThis, Symbol.for('@patchstack/connect.probesAnnounced'), { value: true });${SERVER}`);
    instrument();
    const run = await start();
    expect(await run.get('42')).toBe('got 42');
    expect(run.log).not.toContain(STARTED);
  }, 30_000);

  it('runs no handler for a client that left while it fetched its first rules', async () => {
    slow = 1_000;
    served = bundle([]);
    write('server.js', `${GUARD}
const http = require('node:http');
http.createServer((req, res) => exports.protection.then((guard) => guard.node()(req, res, () => { console.log('handled ' + req.url); res.end('ok'); })))
  .listen(0, '127.0.0.1', function () { console.log('port ' + this.address().port); });`);
    const run = await start({ PATCHSTACK_API_KEY: KEY });
    const port = Number(/port (\d+)/.exec(run.log)![1]);
    await new Promise<void>((resolve) => {
      const left = http.get({ port, host: '127.0.0.1', path: '/?x=gone', agent: false }).on('error', () => resolve());
      setTimeout(() => left.destroy(), 200);
    });
    expect(await run.get('41')).toBe('ok');
    expect(run.log).toContain('handled /?x=41');
    expect(run.log).not.toContain('handled /?x=gone');
  }, 30_000);

  it('takes over when it is built later', async () => {
    instrument();
    const run = await start({ PATCHSTACK_API_KEY: KEY });
    expect(await run.get('42')).toBe('got patched');
    await run.until(STARTED);
    served = bundle([patch('from the guard')]);
    await run.get('late');
    await run.until('guard ready');
    expect(await run.get('42')).toBe('got from the guard');
    // The rules that started themselves are gone, with their refresh: a sync asks once, for the guard's own.
    const before = fetched;
    await run.get('42', { 'x-patchstack-sync': '1' });
    expect(fetched).toBe(before);
  }, 30_000);

  it('leaves the rules to them when it cannot be built', async () => {
    write('guard.js', GUARD.replace("mode: 'block'", "get mode() { throw new Error('no'); }"));
    write('server.js', `try { require('./guard.js'); } catch {}${SERVER}`);
    instrument();
    const run = await start();
    await run.get('41');
    await run.until('guard failed');
    await run.until(STARTED);
    expect(await run.get('42')).toBe('got patched');
  }, 30_000);
});

// A hosted function calls a compiled entry's `handler(req, res, context)` itself: no server sees the request.
describe.skipIf(!built)('probe rules with no guard, in a function that calls a Next.js entry', () => {
  /** Calls the entry once for each step (`<x>`, or `wait` for two seconds on), and prints its answers. */
  const LAUNCHER = `
const { IncomingMessage, ServerResponse } = require('node:http'); const { Socket } = require('node:net');
const { handler } = require(process.env.ENTRY);
(async () => {
  const answers = [];
  for (const x of process.argv.slice(2)) {
    if (x === 'wait') { await new Promise((resolve) => setTimeout(resolve, 2100)); continue; }
    const req = Object.assign(new IncomingMessage(new Socket()), { url: '/api/a?x=' + x, method: 'GET', headers: { host: 'app.example' } });
    const res = new ServerResponse(req); const at = Date.now();
    let text; try { text = await handler(req, res, { waitUntil() {} }); } catch (error) { text = error.code; }
    answers.push([res.statusCode, text, Date.now() - at]);
  }
  console.log(JSON.stringify(answers)); process.exit();
})();`;
  const BLOCKED = 'PATCHSTACK_PROBE_BLOCKED';

  /** A build's output whose entry runs `instrumentation`'s code first, as Next.js does in the first request. */
  function buildEntry(instrumentation = '') {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('patchstack/rules.json', JSON.stringify(bundle([])));
    if (instrumentation) write('instrumentation.ts', "import './patchstack.next';");
    instrument();
    const server = join(app, '.next', 'server');
    write('app/api/a/route.js', `const lib = require('lib'); let once; module.exports = { handler: async (req) => { await (once ??= (async () => { ${instrumentation} })().catch(() => {})); return lib.parse(new URL(req.url, 'http://x').searchParams.get('x')); } };`, server);
    write('app/api/a/route.js.nft.json', '{"version":1,"files":[]}', server);
    write('app-paths-manifest.json', '{"/api/a/route":"app/api/a/route.js"}', server);
    // Turbopack takes in the files `probes instrument` changed, names and all: the loaders record none.
    write('chunks/a.js', '__patchstack_probes.r("cccccccccc",1,"lib@1.0.0:index.js:",0,["f"],"00000000")', server);
    gatherProbeMap(server, join(root, 'records'), app);
    expect(wrapNextEntries(server, instrumentationGuard(app))).toBe(1);
    write('runtime/launch.js', LAUNCHER, root);
    return server;
  }

  /** Runs the launcher from a folder that is not the application's. */
  async function call(steps: string[], env: Record<string, string> = {}): Promise<{ answers: [number, string, number][]; log: string }> {
    const child = spawn(process.execPath, [join(root, 'runtime', 'launch.js'), ...steps], { cwd: root, env: environment({ PATCHSTACK_API_KEY: KEY, VERCEL: '1', ENTRY: join(app, '.next/server/app/api/a/route.js'), ...env }) });
    children.push(child);
    let log = '';
    child.stdout.on('data', (chunk) => (log += chunk));
    child.stderr.on('data', (chunk) => (log += chunk));
    await new Promise((resolve) => child.once('close', resolve));
    return { answers: JSON.parse(/^\[\[.*$/m.exec(log)?.[0] ?? '[]'), log };
  }
  const results = (answers: [number, string, number][]) => answers.map(([status, text]) => `${status} ${text}`);

  it('come live before the first request, with one fetch, and the starter is in the traced files', async () => {
    const server = buildEntry();
    expect(JSON.parse(readFileSync(join(server, 'app/api/a/route.js.nft.json'), 'utf8')).files).toEqual(['../../../chunks/patchstack-probes-start.cjs']);
    served = bundle([block]);
    const { answers, log } = await call(['42', '41', '42']);
    expect(results(answers)).toEqual([`403 ${BLOCKED}`, '200 got 41', `403 ${BLOCKED}`]);
    expect(fetched).toBe(1);
    expect(log).toContain(STARTED);
    // Also where the launcher is a package of its own, with an HTTP server whose snippet asked first.
    write('runtime/package.json', '{"name":"launcher","version":"1.0.0"}', root);
    write('app/api/a/first.js', "require('../../../chunks/patchstack-probes-start.cjs'); module.exports = require('./route.js');", server);
    expect(results((await call(['42'], { ENTRY: join(server, 'app/api/a/first.js') })).answers)).toEqual([`403 ${BLOCKED}`]);
  }, 30_000);

  it('hold the first request about two seconds where the API does not answer', async () => {
    buildEntry();
    served = bundle([]);
    slow = 20_000;
    const { answers } = await call(['42', '41']);
    expect(results(answers)).toEqual(['200 got 42', '200 got 41']);
    expect(answers[0]![2]).toBeLessThan(3_500);
    expect(answers[1]![2]).toBeLessThan(500);
  }, 30_000);

  it('leave them to a guard that loads inside the first request: one fetch, and nothing started without it', async () => {
    buildEntry(`await require(${JSON.stringify(join(app, 'guard.js'))}).protection;`);
    served = bundle([block]);
    const { answers, log } = await call(['42', 'wait', '42']);
    expect(results(answers)).toEqual([`403 ${BLOCKED}`, `403 ${BLOCKED}`]);
    expect(fetched).toBe(1);
    expect(log).not.toContain(STARTED);
  }, 30_000);

  it('start with the next request where the guard the build had does not load', async () => {
    buildEntry("require('./gone.js');");
    served = bundle([block]);
    expect(results((await call(['42', '42'])).answers)).toEqual(['200 got 42', `403 ${BLOCKED}`]);
    expect(fetched).toBe(1);
    // Also where the platform's own HTTP server had a starter, the one in node_modules, wait for that guard first.
    write('app/api/a/first.js', "require('../../../../../node_modules/.patchstack-probes/start.cjs'); module.exports = require('./route.js');", join(app, '.next', 'server'));
    expect(results((await call(['42', '42'], { ENTRY: join(app, '.next/server/app/api/a/first.js') })).answers)).toEqual(['200 got 42', `403 ${BLOCKED}`]);
    expect(fetched).toBe(2);
  }, 30_000);

  it('stay silent while Next.js builds and prerenders', async () => {
    buildEntry();
    served = bundle([block]);
    const { answers, log } = await call(['42'], { NEXT_PHASE: 'phase-production-build' });
    expect([results(answers), fetched]).toEqual([['200 got 42'], 0]);
    expect(log).not.toContain('[patchstack]');
  }, 30_000);

  it('expect a guard only where the instrumentation file loads one', () => {
    write('app/api/a/route.ts', "import { getPatchstackProtection } from '../../../patchstack.next';");
    expect(instrumentationGuard(app)).toBe(false);
    write('src/instrumentation.ts', "// import './patchstack.next';");
    expect(instrumentationGuard(app)).toBe(false);
    write('src/instrumentation.ts', 'export async function register() { (await import("../patchstack.next")).getPatchstackProtection(); }');
    expect(instrumentationGuard(app)).toBe(true);
  });
});

describe('what the starter records', () => {
  it('holds the site and the probe rules, and no credential but the read-only one', () => {
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('patchstack/rules.json', JSON.stringify({ ...bundle([block], { probes_off: true }), _patchstack: { rules_reader: 'secret' }, firewall: [{ id: 1 }] }));
    expect(recordedApps([app], root)).toEqual([{ dir: 'app', name: 'app', siteUuid: SITE, rules: { probes: [block], probes_off: true } }]);
    write('patchstack/rules.json', JSON.stringify({ ...bundle([]), _patchstack: { rules_reader: READER, other: KEY } }));
    expect(recordedApps([app], app)[0]!.rules).toEqual({ probes: [], _patchstack: { rules_reader: READER } });
    // Only the Next.js guard loads after the server listens; a leftover import of another delays nothing.
    write('src/old.ts', "import { protection } from './patchstack/guard.js';");
    expect(recordedApps([app], app)[0]).not.toHaveProperty('guard');
    write('server/middleware/patchstack.ts', "import { createProtection } from '@patchstack/connect/protect';");
    expect(recordedApps([app], app)[0]).toMatchObject({ guard: true });
    rmSync(join(app, 'server'), { recursive: true });
    write('instrumentation.ts', 'await import("./patchstack.next");');
    expect(recordedApps([app], app)[0]).toMatchObject({ dir: '.', guard: true });
  });

  it('holds no rules or credential of another package of the workspace', () => {
    const OTHER = SITE.replace('0b0f', '1c1f');
    const guarded = (dir: string, rules: object) => {
      write(`${dir}/package.json`, JSON.stringify({ name: dir }));
      write(`${dir}/patchstack/rules.json`, JSON.stringify({ ...rules, _patchstack: { rules_reader: READER } }));
      write(`${dir}/patchstack/guard.js`, "import { createProtection } from '@patchstack/connect/protect'; import rules from './rules.json';");
      write(`${dir}/instrumentation.ts`, "import './patchstack.next';");
    };
    write('package.json', '{"name":"app","workspaces":["apps/*","server"]}');
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    guarded('apps/api', bundle([patch('api')]));
    guarded('server', bundle([patch('server')]));
    const at = (dir: string) => recordedApps([join(app, dir)], app)[0]!;
    // The root's guard is gone, its rules file is left; then that is gone too.
    expect(at('.')).toEqual({ dir: '.', name: 'app', siteUuid: SITE, rules: { probes: [patch('patched')] } });
    rmSync(join(app, 'patchstack'), { recursive: true });
    expect(at('.')).toEqual({ dir: '.', name: 'app', siteUuid: SITE });
    // A member without a site of its own uses the root's, with one its own.
    expect(at('apps/api')).toMatchObject({ siteUuid: SITE, rules: { probes: [patch('api')], _patchstack: { rules_reader: READER } } });
    write('apps/api/.patchstackrc.json', JSON.stringify({ siteUuid: OTHER }));
    expect(at('apps/api')).toMatchObject({ siteUuid: OTHER, rules: { probes: [patch('api')] } });
    // Undeclared: a folder with a site is another application, one that is only a package is part of this one.
    write('package.json', '{"name":"app"}');
    rmSync(join(app, 'server'), { recursive: true });
    expect(at('.')).not.toHaveProperty('rules');
    rmSync(join(app, '.patchstackrc.json'));
    expect(at('.')).not.toHaveProperty('rules');
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    guarded('server', bundle([patch('server')]));
    expect(at('.').rules!.probes).toEqual([patch('server')]);
    write('patchstack/rules.json', JSON.stringify(bundle([patch('patched')])));
    expect(at('.').rules!.probes).toEqual([patch('patched')]);
  });

  it('goes to the application it was recorded for, or a copy of it, and to no other', () => {
    const recorded = { base: app, apps: [{ dir: 'apps/one', name: 'one' }, { dir: 'apps/two', name: 'two' }] };
    for (const name of ['one', 'two', 'three']) write(`apps/${name}/package.json`, JSON.stringify({ name }));
    write('apps/two/dist/package.json', '{"type":"module"}');
    write('tool.js', '');
    const at = (cwd: string, script: string, config: { base: string } = recorded, more: object = {}) => {
      const proc = { cwd: () => join(root, cwd), argv: ['node', join(root, script)], getBuiltinModule: process.getBuiltinModule, ...more };
      if (!existsSync(join(root, script))) write(script, '', root);
      return (recordedApp(config, runningApp(proc, config.base), proc) as { dir: string } | null)?.dir ?? null;
    };
    expect(at('app', 'app/apps/two/dist/server.js')).toBe('apps/two');
    expect(at('app/apps/one', 'app/node_modules/.bin/serve')).toBe('apps/one');
    expect(at('app', 'app/tool.js')).toBeNull();
    const one = { base: app, apps: recorded.apps.slice(0, 1) };
    expect(at('app/apps/one', 'app/apps/three/server.js', one)).toBeNull();
    expect(at('app/apps/three', 'app/node_modules/.bin/serve', one)).toBeNull();
    // Images holding one app and the hoisted node_modules: a copy is known by its name.
    write('image/package.json', '{"name":"one"}', root);
    write('other/package.json', '{"name":"three"}', root);
    mkdirSync(join(root, 'bare'));
    expect(at('image', 'image/server.js', { ...one, base: join(root, 'image') })).toBe('apps/one');
    expect(at('other', 'other/server.js', { ...one, base: join(root, 'other') })).toBeNull();
    // Without a package.json only what was recorded for the project itself is known, whatever lies above.
    expect(at('bare', 'bare/server.js', { ...one, base: join(root, 'bare') })).toBeNull();
    const project = (base: string) => ({ base: join(root, base), apps: [{ dir: '.', name: 'one' }] });
    expect(at('bare', 'bare/server.js', project('bare'))).toBe('.');
    write('package.json', '{"name":"stray"}', root);
    expect(at('bare', 'bare/server.js', project('bare'))).toBe('.');
    rmSync(join(root, 'package.json'));
    // The project holds its own packages (`server/`, a generated one in `dist/`, a workspace's), and a new name;
    // the nearest recorded folder is the one.
    expect(at('other', 'other/server.js', project('other'))).toBe('.');
    expect(at('app', 'app/apps/three/server.js', project('app'))).toBe('.');
    expect(at('app', 'app/apps/two/dist/server.js', { base: app, apps: [{ dir: '.', name: 'app' }, ...recorded.apps] })).toBe('apps/two');
    expect(at('image', 'image/server.js', { base: join(root, 'image'), apps: [{ dir: '.', name: 'root' }, ...recorded.apps] })).toBe('apps/one');
    // `node .`, and pm2 from another folder: a CommonJS script is the main module, an ES module is named.
    expect(at('app/apps/one', 'app/apps/one')).toBe('apps/one');
    const pm2 = 'tools/node_modules/pm2/lib/ProcessContainerFork.js';
    const script = join(app, 'apps', 'two', 'dist', 'server.js');
    expect(at('other', pm2)).toBeNull();
    expect(at('other', pm2, recorded, { mainModule: { filename: script } })).toBe('apps/two');
    expect(at('other', pm2, recorded, { env: { pm_exec_path: script } })).toBe('apps/two');
    // A child process has the manager's environment, and a script of its own.
    expect(at('other', 'other/server.js', recorded, { env: { pm_exec_path: script } })).toBeNull();
    // A bundle's own starter, whatever name its output has; not one another application holds.
    const output = { base: app, output: join(app, 'apps', 'one', 'dist'), apps: [{ dir: '.', name: 'one' }] };
    mkdirSync(output.output, { recursive: true });
    expect(at('app', 'app/apps/one/dist/server.js', output)).toBe('.');
    expect(at('app/apps/three', 'app/node_modules/.bin/serve', output)).toBeNull();
  });
});

describe.skipIf(!built)('a bundle built with a Connect plugin', () => {
  const bundleWith = async (platform: 'node' | 'browser') => {
    write('entry.mjs', "import lib from 'lib'; import http from 'node:http'; http.createServer((req, res) => res.end(lib.parse(new URL(req.url, 'http://x').searchParams.get('x')))).listen(0, '127.0.0.1', function () { console.log('port ' + this.address().port); });");
    await build({
      absWorkingDir: app, entryPoints: ['entry.mjs'], bundle: true, platform, format: 'esm', outfile: join(app, 'dist', 'out', 'server.js'), logLevel: 'silent',
      external: ['node:*'], plugins: [patchstackProbesEsbuild({ include: '*', trivialFunctions: true, client: true } as Parameters<typeof patchstackProbesEsbuild>[0])],
    });
    return readFileSync(join(app, 'dist', 'out', 'server.js'), 'utf8');
  };

  it('starts the rules from its output folder alone, which a file tracer ships whole', async () => {
    write('patchstack/rules.json', JSON.stringify(bundle([block])));
    await bundleWith('node');
    const { fileList } = await nodeFileTrace([join(app, 'dist', 'out', 'server.js')], { base: app });
    // The probe map too: without it no probe in the bundle has a name.
    expect([...fileList]).toEqual(expect.arrayContaining(['dist/out/patchstack-probes-start.cjs', 'dist/out/patchstack-probes.json']));
    const elsewhere = join(root, 'deployed');
    cpSync(join(app, 'dist', 'out'), elsewhere, { recursive: true });
    write('package.json', '{"type":"module"}', elsewhere);
    const run = await start({}, elsewhere);
    expect(await run.get('42')).toBe('403');
    expect(await run.get('41')).toBe('got 41');
    await run.until(STARTED);
  }, 30_000);

  it('leaves the credential out where the output looks served to browsers', async () => {
    write('patchstack/rules.json', JSON.stringify({ ...bundle([block]), _patchstack: { rules_reader: READER } }));
    const starter = () => readFileSync(join(app, 'dist', 'out', 'patchstack-probes-start.cjs'), 'utf8');
    await bundleWith('node');
    expect(starter()).toContain(READER);
    write('dist/index.html', '<p>the client build</p>');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await bundleWith('node');
    expect(starter()).not.toContain('rr_fe');
    expect(starter()).toContain('"R2'.replace('"', '\\"'));
    expect(warn.mock.calls.flat().join()).toMatch(/served to browsers/);
    expect(warn.mock.calls.flat().join()).not.toContain('rr_fe');
    warn.mockRestore();
  }, 30_000);

  it('has the starter beside a bundle of files `probes instrument` had changed', async () => {
    instrument();
    await bundleWith('node');
    expect(existsSync(join(app, 'dist', 'out', 'patchstack-probes-start.cjs'))).toBe(true);
    expect(readFileSync(join(app, 'dist', 'out', 'server.js'), 'utf8')).toContain('patchstack-probes-start.cjs');
  }, 30_000);

  it('has the starter beside tsup output, which tsup writes itself', async () => {
    write('src/entry.ts', "import lib from 'lib'; console.log(lib.parse('42'));");
    write('tsconfig.json', '{}');
    const tsup = await import('tsup');
    await tsup.build({
      entry: [join(app, 'src', 'entry.ts')], outDir: join(app, 'tsup-out'), format: ['esm'], noExternal: [/.*/], config: false, silent: true, tsconfig: join(app, 'tsconfig.json'),
      esbuildPlugins: [patchstackProbesEsbuild({ include: '*', trivialFunctions: true }) as never],
    });
    expect(existsSync(join(app, 'tsup-out', 'patchstack-probes-start.cjs'))).toBe(true);
  }, 30_000);

  it('carries none of it for a browser', async () => {
    expect(await bundleWith('browser')).not.toContain('diagnostics_channel');
    expect(existsSync(join(app, 'dist', 'out', 'patchstack-probes-start.cjs'))).toBe(false);
  });

  it('drops the way to the starter from a file instrumented on disk', () => {
    for (const locate of ['cjs', null] as const) expect(`a;${startSource(locate, '../.patchstack-probes/start.cjs')}b`.replace(ON_DISK_START, '')).toBe('a;b');
  });
});

describe.skipIf(!built)('probes verify', () => {
  it('says that probe rules apply without a guard, and request rules do not', () => {
    instrument();
    const report = verifyProbes(app);
    expect(formatProbeVerify(report).join('\n')).toContain('no Patchstack guard found here: the probes start themselves with a Node HTTP server (in hosted functions, only with Next.js 15.4 or later): probe rules active there, request rules not; set up for "app", and off in any other package');
    // A guard nothing imports still fails, with what holds meanwhile.
    write('patchstack/guard.js', "import { createProtection } from '@patchstack/connect/protect';");
    const dropped = verifyProbes(app);
    expect(formatProbeVerify(dropped).join('\n')).toMatch(/patchstack\/guard\.js is not imported .*until then the probes start themselves/);
    expect(probeVerifyPassed(dropped)).toBe(false);
    // A site alone: only a key brings it rules.
    write('patchstack/rules.json', JSON.stringify(bundle([])));
    write('.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    instrument();
    const keyless = formatProbeVerify(verifyProbes(app)).join('\n');
    expect(keyless).toContain('no probe rules and no rules credential are recorded for "app": probe rules are active there only with PATCHSTACK_API_KEY set where the server runs, and request rules are not');
    expect(keyless).not.toContain('probe rules active there');
    rmSync(join(app, '.patchstackrc.json'));
    // Nothing recorded, nothing started.
    rmSync(join(app, 'patchstack'), { recursive: true });
    instrument();
    expect(formatProbeVerify(verifyProbes(app)).join('\n')).toContain('no site or probe rules are recorded for the probes to start themselves with');
  });

  it('and `protect --check` say so only for a package they are set up for', () => {
    write('apps/a/package.json', '{"name":"a"}');
    write('apps/a/.patchstackrc.json', JSON.stringify({ siteUuid: SITE }));
    write('apps/b/package.json', '{"name":"b"}');
    expect(startsHere(join(app, 'apps', 'a'))).toBeNull();
    instrumentOnDisk(join(app, 'node_modules'), { include: '*', appDir: join(app, 'apps', 'a'), trivialFunctions: true } as Parameters<typeof instrumentOnDisk>[1]);
    expect(startsHere(join(app, 'apps', 'a'))).toEqual({ apps: ['a'], here: true });
    expect(startsHere(join(app, 'apps', 'b'))).toEqual({ apps: ['a'], here: false });
    const lines = (dir: string) => probeChecks(join(app, 'apps', dir), true).map((c) => c.label).join('\n');
    write('apps/a/package.json', '{"name":"a","scripts":{"postinstall":"patchstack-connect probes instrument"}}');
    write('apps/b/package.json', '{"name":"b","scripts":{"postinstall":"patchstack-connect probes instrument"}}');
    // A site and nothing to fetch its rules with: said, until a rules file with either is there.
    expect(lines('a')).toContain('the probes that start themselves have no rules');
    const hint = () => probeChecks(join(app, 'apps', 'a'), true).map((c) => c.hint).join('\n');
    expect(hint()).toContain('no guard rules file is left');
    write('apps/a/patchstack.rules.json', JSON.stringify(bundle([])));
    expect(lines('a')).toContain('the probes that start themselves have no rules');
    expect(hint()).toContain('patchstack.rules.json holds neither a rules credential nor probe rules');
    expect(hint()).not.toContain('no guard rules file is left');
    write('apps/a/patchstack.rules.json', JSON.stringify({ firewall: [], probes: [], _patchstack: { rules_reader: READER } }));
    expect(lines('a')).toContain('the probes start themselves with a Node HTTP server');
    expect(lines('b')).toContain('the probes do not start themselves for this package');
    // Instrumented by a version that wrote no starter.
    rmSync(join(app, 'node_modules', '.patchstack-probes', 'start.cjs'));
    expect(lines('a')).toContain('the probes in node_modules do not start themselves yet');
  });

  it.each([
    ['wrangler.jsonc', '{ "main": "src/index.ts" }', 'on Cloudflare Workers'],
    ['cloudflare.config.ts', 'export default {};', 'on Cloudflare Workers'],
    ['package.json', '{"name":"app","scripts":{"start":"bun server.ts","postinstall":"patchstack-connect probes instrument"}}', 'under Bun'],
  ])('and neither says so for %s, where they do not', (file, text, where) => {
    write('package.json', '{"name":"app","scripts":{"postinstall":"patchstack-connect probes instrument"}}');
    write(file, text);
    instrument();
    const verified = formatProbeVerify(verifyProbes(app)).join('\n');
    const checked = probeChecks(app, true).map((c) => c.label).join('\n');
    for (const said of file === 'package.json' ? [verified] : [verified, checked]) {
      expect(said).toContain(`${where} the probes do not start themselves: neither probe rules nor request rules are active`);
      expect(said).not.toContain('with a Node HTTP server');
    }
  });
});
