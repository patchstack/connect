import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  ADVISORY_CACHE_DIR,
  ADVISORY_STAMP_FILE,
  writeAdvisoryStamp,
  advisoryStampFor,
  advisoryListDigest,
  forgetAdvisoryLists,
  lookupAdvisoryList,
  lookupRequest,
  resolveAdvisoryList,
  validateLookupResponse,
  type AdvisoryList,
} from '../../src/probes/advisory-list.js';
import { ADVISORY_PACKAGES } from '../../src/probes/advisory-packages.js';
import { publicRegistryKeys, readLockfileInputs } from '../../src/probes/locked-packages.js';
import { scanLockfile } from '../../src/parsers/index.js';
import { ProbeBuildSession } from '../../src/probes/build.js';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { patchstackProbes } from '../../src/probes/vite.js';
import { PatchstackProbesWebpackPlugin, withPatchstackProbes } from '../../src/probes/webpack.js';
import { patchstackProbesNitro } from '../../src/probes/nitro.js';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { clearPulseToken } from '../../src/pulse-token.js';
import { PROBE_CONTRACT } from '../../src/protect/probes/probe-contract.js';
import { bundleForNode, repoRoot, scratchDir } from './helpers.js';

// The lockfile parser, watched: a lookup answered from the cache does not parse the lockfile.
vi.mock('../../src/parsers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/parsers/index.js')>();
  return { ...actual, scanLockfile: vi.fn(actual.scanLockfile) };
});

// What the test setup (tests/setup-env.ts) left for this file before its own setup runs.
const lookupSettingAtLoad = process.env.PATCHSTACK_PROBES_ADVISORY_LOOKUP;

const SITE = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const CREDENTIAL = 'build-credential-42';
const LOOKUP_PATH = `/monitor/pulse/probe-advisories/${SITE}`;

interface Seen {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

type Answer = (res: ServerResponse, body: string) => void;

let server: Server;
let base = '';
let seen: Seen[] = [];
let answer: Answer = (res) => json(res, 200, { packages: [] });
let exchange: Answer = (res) => json(res, 200, { access_token: 'build-token', expires_in: 3600 });

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(typeof data === 'string' ? data : JSON.stringify(data));
}

const lookups = () => seen.filter((r) => r.path === LOOKUP_PATH);
const exchanges = () => seen.filter((r) => r.path === '/monitor/pulse/token');

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', headers: req.headers, body });
      if (req.url === '/monitor/pulse/token') return exchange(res, body);
      if (req.url?.startsWith('/monitor/pulse/probe-advisories/') && req.method === 'POST') return answer(res, body);
      json(res, 404, {});
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

const ENV_NAMES = [
  'PATCHSTACK_ENDPOINT', 'PATCHSTACK_SITE_UUID', 'PATCHSTACK_API_KEY', 'PATCHSTACK_PULSE_AUTH', 'PATCHSTACK_PROBES',
  'PATCHSTACK_PROBES_ADVISORY_LOOKUP', 'PATCHSTACK_PROBES_ADVISORY_TIMEOUT_MS', 'HOME', 'NPM_CONFIG_USERCONFIG', 'npm_config_registry',
];
let saved: Record<string, string | undefined> = {};
let project = '';
let removeProject = () => {};
const lines: string[] = [];
const log = (line: string) => lines.push(line);

/** A project with a package-lock.json, a source file and a node_modules folder. */
function makeProject(): string {
  const { dir, remove } = scratchDir('advisory-list');
  removeProject = remove;
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { qs: '6.10.2', 'left-pad': '1.3.0', kept: '1.0.0' }, devDependencies: { tooling: '2.0.0' } }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    name: 'app', version: '1.0.0', lockfileVersion: 3,
    packages: {
      '': { name: 'app', version: '1.0.0', dependencies: { qs: '6.10.2', 'left-pad': '1.3.0', kept: '1.0.0' }, devDependencies: { tooling: '2.0.0' } },
      'node_modules/qs': { version: '6.10.2', resolved: 'https://registry.npmjs.org/qs/-/qs-6.10.2.tgz', integrity: 'sha512-AAAA' },
      'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz' },
      'node_modules/kept': { version: '1.0.0', resolved: 'https://registry.npmjs.org/kept/-/kept-1.0.0.tgz', dependencies: { qs: '6.5.3' } },
      'node_modules/kept/node_modules/qs': { version: '6.5.3', resolved: 'https://registry.npmjs.org/qs/-/qs-6.5.3.tgz' },
      'node_modules/other/node_modules/qs': { version: '6.5.3', resolved: 'https://registry.npmjs.org/qs/-/qs-6.5.3.tgz' },
      'node_modules/tooling': { version: '2.0.0', resolved: 'https://registry.npmjs.org/tooling/-/tooling-2.0.0.tgz', dev: true },
      'node_modules/linked': { version: 'file:../linked', link: true },
    },
  }));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'server.js'), "export const marker = 'source-text-marker';\n");
  for (const [name, version] of [['qs', '6.10.2'], ['left-pad', '1.3.0'], ['kept', '1.0.0']]) {
    mkdirSync(join(dir, 'node_modules', name!), { recursive: true });
    writeFileSync(join(dir, 'node_modules', name!, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
    writeFileSync(join(dir, 'node_modules', name!, 'index.js'), `exports.run = function run(s) { return String(s).split("&").concat(${JSON.stringify(name)}); };\n`);
  }
  return dir;
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  for (const name of ENV_NAMES) delete process.env[name];
  process.env.PATCHSTACK_ENDPOINT = `${base}/monitor/pulse/manifest`;
  process.env.PATCHSTACK_SITE_UUID = SITE;
  process.env.PATCHSTACK_API_KEY = CREDENTIAL;
  seen = [];
  lines.length = 0;
  answer = (res) => json(res, 200, { packages: [] });
  exchange = (res) => json(res, 200, { access_token: 'build-token', expires_in: 3600 });
  forgetAdvisoryLists();
  clearPulseToken();
  project = makeProject();
  // The user's own registry settings stay out of it.
  process.env.HOME = join(project, 'home');
  process.env.NPM_CONFIG_USERCONFIG = join(project, 'home', '.npmrc');
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  forgetAdvisoryLists();
  removeProject();
});

const cacheFiles = () => {
  const dir = join(project, ADVISORY_CACHE_DIR);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith('advisory-list-') && name.endsWith('.json')) : [];
};

const leftPad: Answer = (res) => json(res, 200, { packages: [{ name: 'left-pad', version: '1.3.0', tier: 'full', advisories: ['ADV-0001'] }], ttl: 3600 });

describe('the advisory lookup request', () => {
  it('sends only the names and exact versions the lockfile lists, once each, and no source or paths', async () => {
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(list.source).toBe('api');
    const [request] = lookups();
    expect(lookups()).toHaveLength(1);
    expect(request!.headers.authorization).toBe('Bearer build-token');
    expect(request!.headers['content-type']).toBe('application/json');
    expect(JSON.parse(request!.body)).toEqual({
      contract: PROBE_CONTRACT.version,
      packages: [
        { name: 'kept', version: '1.0.0' },
        { name: 'left-pad', version: '1.3.0' },
        { name: 'qs', version: '6.10.2' },
        { name: 'qs', version: '6.5.3' },
        { name: 'tooling', version: '2.0.0' },
      ],
    });
    // Nothing else about the app: no source, no paths, no registry URLs or hashes.
    for (const text of [request!.body, JSON.stringify(request!.headers)]) {
      expect(text).not.toContain('source-text-marker');
      expect(text).not.toContain(project);
      expect(text).not.toContain('node_modules');
      expect(text).not.toContain('registry.npmjs.org');
      expect(text).not.toContain('sha512');
      expect(text).not.toContain(CREDENTIAL);
    }
    expect(lines).toEqual([expect.stringContaining('advisory list from the Patchstack API')]);
  });

  it('reads npm-shrinkwrap.json before package-lock.json, as npm does', async () => {
    writeFileSync(join(project, 'npm-shrinkwrap.json'), JSON.stringify({
      name: 'app', version: '1.0.0', lockfileVersion: 3,
      packages: { '': { name: 'app', version: '1.0.0' }, 'node_modules/qs': { version: '6.11.0', resolved: 'https://registry.npmjs.org/qs/-/qs-6.11.0.tgz' } },
    }));
    await resolveAdvisoryList({ cwd: project, log });
    expect(JSON.parse(lookups()[0]!.body).packages).toEqual([{ name: 'qs', version: '6.11.0' }]);
  });

  it('caps the packages and the bytes it sends, production packages first, and counts what is left out', () => {
    const { maxPackages, maxRequestBytes } = PROBE_CONTRACT.advisory_lookup.limits;
    const many = Array.from({ length: maxPackages + 10 }, (_, i) => ({ name: `p${String(i).padStart(5, '0')}`, version: '1.0.0', dev: i < 20 }));
    const capped = lookupRequest(many);
    expect(capped.sent).toHaveLength(maxPackages);
    expect(capped.dropped).toBe(10);
    // The development-only packages go last, so they are what the cap leaves out.
    expect(capped.sent.filter((p) => Number(p.name.slice(1)) < 20)).toHaveLength(10);
    expect(capped.sent.some((p) => p.name === 'p00019')).toBe(false);
    expect(capped.sent.some((p) => p.name === `p${String(maxPackages + 9).padStart(5, '0')}`)).toBe(true);
    const long = Array.from({ length: 2000 }, (_, i) => ({ name: `${'n'.repeat(200)}${i}`, version: '1.0.0' }));
    const bytes = lookupRequest(long);
    expect(Buffer.byteLength(bytes.body)).toBeLessThanOrEqual(maxRequestBytes);
    expect(bytes.dropped).toBeGreaterThan(0);
    expect(bytes.sent.length + bytes.dropped).toBe(2000);
    // Versions that are not exact, and names no registry gives, are never sent.
    expect(lookupRequest([{ name: 'a', version: '^1.0.0' }, { name: 'b', version: 'file:../b' }, { name: '../c', version: '1.0.0' }, { name: 'd', version: '1.0.0' }]).sent).toEqual([{ name: 'd', version: '1.0.0' }]);
  });

  it('sends nothing, and says nothing, without a site credential or a lockfile', async () => {
    delete process.env.PATCHSTACK_API_KEY;
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(list).toMatchObject({ source: 'bundled', packages: [] });
    expect(seen).toHaveLength(0);
    expect(lines).toEqual([]);
    process.env.PATCHSTACK_API_KEY = CREDENTIAL;
    forgetAdvisoryLists();
    rmSync(join(project, 'package-lock.json'));
    writeFileSync(join(project, '.git'), '');
    expect(await resolveAdvisoryList({ cwd: project, log })).toMatchObject({ source: 'bundled' });
    expect(seen).toHaveLength(0);
    expect(lines).toEqual([]);
  });

  it('sends nothing with PATCHSTACK_PROBES=0, advisoryLookup: false or PATCHSTACK_PROBES_ADVISORY_LOOKUP=0', async () => {
    process.env.PATCHSTACK_PROBES = '0';
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
    delete process.env.PATCHSTACK_PROBES;
    writeFileSync(join(project, '.patchstackrc.json'), JSON.stringify({ probes: { advisoryLookup: false } }));
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
    writeFileSync(join(project, '.patchstackrc.json'), '{}');
    expect((await lookupAdvisoryList({ cwd: project, advisoryLookup: false })).list.source).toBe('bundled');
    process.env.PATCHSTACK_PROBES_ADVISORY_LOOKUP = '0';
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
    expect(seen).toHaveLength(0);
    // The same project, with nothing turning it off, does ask. `"probes": false` in the config file is not
    // a setting: no build integration reads it.
    delete process.env.PATCHSTACK_PROBES_ADVISORY_LOOKUP;
    writeFileSync(join(project, '.patchstackrc.json'), JSON.stringify({ probes: false }));
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('api');
  });

  it('sends nothing from the build plugins when the fetch alone is turned off', async () => {
    const esbuild = await import('esbuild');
    writeFileSync(join(project, 'entry.js'), "module.exports = require('left-pad');");
    await esbuild.build({
      entryPoints: [join(project, 'entry.js')], bundle: true, platform: 'node', format: 'cjs', outdir: join(project, 'out'),
      logLevel: 'silent', absWorkingDir: project, plugins: [patchstackProbesEsbuild({ advisoryLookup: false })],
    });
    expect(seen).toHaveLength(0);
    expect(readFileSync(join(project, 'out', 'entry.js'), 'utf8')).toContain('__patchstack_probes');
  });
});

describe('the advisory lookup answer', () => {
  it('gives a package the API returns the full tier, on top of the bundled list', async () => {
    answer = (res) => json(res, 200, {
      packages: [
        { name: 'left-pad', version: '1.3.0', tier: 'full', advisories: ['ADV-0001', 'ADV-0002'] },
        { name: 'kept', version: '1.0.0', tier: 'return' },
      ],
      ttl: 3600,
    });
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(list).toEqual({ source: 'api', packages: ['kept', 'left-pad'], returnProbes: ['kept'] });
    const file = (name: string) => join(project, 'node_modules', name, 'index.js');
    // An edge target narrowed to the advisory packages takes these in too.
    const narrow = { edgeAllDependencies: false } as const;
    expect(new ProbeBuildSession(narrow, 'edge').wants(file('left-pad'))).toBeNull();
    expect(new ProbeBuildSession({ ...narrow, advisoryList: list }, 'edge').wants(file('left-pad'))).not.toBeNull();
    expect(new ProbeBuildSession({ ...narrow, advisoryList: list }, 'edge').wants(file('qs'))).not.toBeNull();
    // Patch sites by default, and return probes for the `return` tier.
    const plan = (options: object, name: string) => new ProbeBuildSession(options, 'node').plan(readFileSync(file(name), 'utf8'), file(name))!;
    expect(plan({}, 'left-pad').patchSites).toBe(false);
    expect(plan({ advisoryList: list }, 'left-pad').patchSites).toBe(true);
    expect(plan({}, 'kept').returnProbes).toBe(false);
    expect(plan({ advisoryList: list }, 'kept').returnProbes).toBe(true);
    expect(plan({ advisoryList: list }, 'left-pad').returnProbes).toBe(false);
  });

  it('keeps the bundled list when the API lists nothing', async () => {
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(list.packages).toEqual([]);
    const edge = new ProbeBuildSession({ advisoryList: list }, 'edge');
    expect(edge.wants('/app/node_modules/qs/lib/parse.js')).not.toBeNull();
    expect(ADVISORY_PACKAGES).toContain('qs');
  });

  it('ignores names and versions that were not sent', async () => {
    answer = (res) => json(res, 200, {
      packages: [
        { name: 'never-sent', version: '1.0.0', tier: 'full' },
        { name: 'left-pad', version: '9.9.9', tier: 'full' },
        { name: 'qs', version: '6.5.3', tier: 'full' },
      ],
    });
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(list).toEqual({ source: 'api', packages: ['qs'], returnProbes: [] });
  });

  it('checks every field against the contract', () => {
    const sent = [{ name: 'qs', version: '6.10.2' }];
    const ok = { name: 'qs', version: '6.10.2', tier: 'full' };
    expect(validateLookupResponse({ packages: [ok] }, sent)).toEqual({ packages: [ok], ttl: PROBE_CONTRACT.advisory_lookup.limits.defaultTtl });
    expect(validateLookupResponse({ packages: [ok], ttl: 1 }, sent)!.ttl).toBe(PROBE_CONTRACT.advisory_lookup.limits.minTtl);
    expect(validateLookupResponse({ packages: [ok], ttl: 10 ** 9 }, sent)!.ttl).toBe(PROBE_CONTRACT.advisory_lookup.limits.maxTtl);
    for (const bad of [
      null, [], 'x', {}, { packages: {} }, { packages: [ok], extra: 1 }, { packages: [ok], ttl: '60' }, { packages: [ok], ttl: 1.5 }, { packages: [ok], ttl: -1 },
      { packages: [{ ...ok, tier: 'block' }] }, { packages: [{ ...ok, extra: true }] }, { packages: [{ ...ok, name: 1 }] },
      { packages: [{ ...ok, advisories: 'ADV-0003' }] }, { packages: [{ ...ok, advisories: ['bad id with spaces'] }] },
      { packages: [{ ...ok, advisories: Array.from({ length: 33 }, (_, i) => `CVE-${i}`) }] },
      { packages: [null] },
    ]) {
      expect(validateLookupResponse(bad, sent)).toBeNull();
    }
  });
});

describe('the advisory list cache', () => {
  it('is written under node_modules/.cache/patchstack and used while fresh, with no second request', async () => {
    answer = leftPad;
    expect((await resolveAdvisoryList({ cwd: project, log })).source).toBe('api');
    expect(cacheFiles()).toHaveLength(1);
    const entry = JSON.parse(readFileSync(join(project, ADVISORY_CACHE_DIR, cacheFiles()[0]!), 'utf8'));
    expect(entry).toMatchObject({ ttl: 3600, packages: [{ name: 'left-pad', version: '1.3.0', tier: 'full' }] });
    forgetAdvisoryLists();
    const again = await resolveAdvisoryList({ cwd: project, log });
    expect(again).toEqual({ source: 'cache', packages: ['left-pad'], returnProbes: [] });
    expect(lookups()).toHaveLength(1);
    // No temporary file is left beside it.
    expect(readdirSync(join(project, ADVISORY_CACHE_DIR)).filter((name) => !name.endsWith('.json'))).toEqual([]);
  });

  it('asks again once the TTL has passed, and uses the expired entry when that fails', async () => {
    answer = leftPad;
    await lookupAdvisoryList({ cwd: project });
    const later = Date.now() + 3601 * 1000;
    answer = (res) => json(res, 500, { error: 'down' });
    const { list, line } = await lookupAdvisoryList({ cwd: project, now: () => later });
    expect(list).toEqual({ source: 'stale-cache', packages: ['left-pad'], returnProbes: [] });
    expect(line).toContain('the API answered 500');
    expect(lookups()).toHaveLength(2);
  });

  it('is keyed by what was sent: a changed lockfile does not use the old answer', async () => {
    answer = leftPad;
    await lookupAdvisoryList({ cwd: project });
    const lock = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8'));
    lock.packages['node_modules/left-pad'].version = '1.3.1';
    writeFileSync(join(project, 'package-lock.json'), JSON.stringify(lock));
    answer = (res) => json(res, 500, {});
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
  });

  it('shares one request between build processes that look up the same request at once', async () => {
    answer = (res) => setTimeout(() => leftPad(res, ''), 200);
    const [a, b] = await Promise.all([lookupAdvisoryList({ cwd: project }), lookupAdvisoryList({ cwd: project })]);
    expect(lookups()).toHaveLength(1);
    expect([a.list.source, b.list.source].sort()).toEqual(['api', 'cache']);
    expect(b.list.packages).toEqual(['left-pad']);
  });
});

describe('a failed advisory lookup', () => {
  const cases: Array<[string, Answer, string]> = [
    ['a 500', (res) => json(res, 500, { packages: [{ name: 'left-pad', version: '1.3.0', tier: 'full' }] }), 'answered 500'],
    ['a 401', (res) => json(res, 401, {}), 'answered 401'],
    ['a body that is not JSON', (res) => json(res, 200, '{"packages": ['), 'not JSON'],
    ['a body that does not fit the contract', (res) => json(res, 200, { packages: [{ name: 'left-pad', version: '1.3.0', tier: 'everything' }] }), 'does not fit'],
    ['a body past the size limit', (res) => json(res, 200, { packages: [], ttl: 3600, padding: 'x'.repeat(PROBE_CONTRACT.advisory_lookup.limits.maxResponseBytes) }), 'too large'],
  ];
  for (const [label, reply, reason] of cases) {
    it(`falls back to the bundled list on ${label}, caching nothing`, async () => {
      answer = reply;
      const list = await resolveAdvisoryList({ cwd: project, log });
      expect(list).toEqual({ source: 'bundled', packages: [], returnProbes: [] });
      expect(cacheFiles()).toEqual([]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(reason);
    });
  }

  it('falls back to the bundled list within the timeout when the API does not answer', async () => {
    process.env.PATCHSTACK_PROBES_ADVISORY_TIMEOUT_MS = '500';
    answer = (res) => setTimeout(() => leftPad(res, ''), 3000);
    const started = Date.now();
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(list.source).toBe('bundled');
    expect(lines[0]).toContain('no answer within 500 ms');
    expect(cacheFiles()).toEqual([]);
  });

  it('counts the credential exchange in the timeout', async () => {
    process.env.PATCHSTACK_PROBES_ADVISORY_TIMEOUT_MS = '500';
    exchange = (res) => setTimeout(() => json(res, 200, { access_token: 'late-token', expires_in: 3600 }), 3000);
    answer = (res) => setTimeout(() => leftPad(res, ''), 3000);
    const started = Date.now();
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(list.source).toBe('bundled');
  });

  it('falls back to the bundled list where the API cannot be reached', async () => {
    process.env.PATCHSTACK_ENDPOINT = 'http://127.0.0.1:9/monitor/pulse/manifest';
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(list.source).toBe('bundled');
    expect(lines[0]).toContain('could not be reached');
  });

  it('never fails a build', async () => {
    answer = (res) => res.destroy();
    const esbuild = await import('esbuild');
    writeFileSync(join(project, 'entry.js'), "module.exports = require('qs');");
    const result = await esbuild.build({
      entryPoints: [join(project, 'entry.js')], bundle: true, platform: 'node', format: 'cjs', outdir: join(project, 'out'),
      logLevel: 'silent', absWorkingDir: project, plugins: [patchstackProbesEsbuild()],
    });
    expect(result.errors).toEqual([]);
    expect(JSON.parse(readFileSync(join(project, 'out', 'patchstack-probes.json'), 'utf8')).advisoryList).toBe('bundled');
  });
});

describe('the build integrations', () => {
  const edgeBuild = async (plugin: unknown, out: string) => {
    const esbuild = await import('esbuild');
    await esbuild.build({
      entryPoints: [join(project, 'entry.js')], bundle: true, platform: 'neutral', format: 'esm', mainFields: ['main'], outdir: join(project, out),
      logLevel: 'silent', absWorkingDir: project, plugins: [plugin as never],
    });
    return readFileSync(join(project, out, 'entry.js'), 'utf8');
  };

  it('esbuild: look the list up once for the build, give the API packages the full tier, and name the source in the probe map', async () => {
    answer = leftPad;
    writeFileSync(join(project, 'entry.js'), "import a from 'left-pad'; import b from 'kept'; import c from 'qs'; export default [a, b, c];");
    const plugin = patchstackProbesEsbuild();
    const code = await edgeBuild(plugin, 'first');
    expect(code).toContain('left-pad@1.3.0:');
    // kept is in neither list: an edge build leaves it alone.
    expect(code).not.toContain('kept@1.0.0:');
    await edgeBuild(plugin, 'second');
    await edgeBuild(patchstackProbesEsbuild(), 'third');
    expect(lookups()).toHaveLength(1);
  });

  it('esbuild: without the lookup an edge build leaves those packages alone', async () => {
    answer = leftPad;
    writeFileSync(join(project, 'entry.js'), "import a from 'left-pad'; export default a;");
    expect(await edgeBuild(patchstackProbesEsbuild({ advisoryLookup: false }), 'off')).not.toContain('left-pad@1.3.0:');
  });

  it('one request per build across many modules and bundler environments', async () => {
    answer = leftPad;
    for (let i = 0; i < 30; i++) {
      mkdirSync(join(project, 'node_modules', `dep${i}`), { recursive: true });
      writeFileSync(join(project, 'node_modules', `dep${i}`, 'package.json'), JSON.stringify({ name: `dep${i}`, version: '1.0.0', main: 'index.js' }));
      writeFileSync(join(project, 'node_modules', `dep${i}`, 'index.js'), `exports.f = function f(x) { return String(x).split(${i}); };\n`);
    }
    writeFileSync(join(project, 'entry.js'), `export default [${Array.from({ length: 30 }, (_, i) => `require('dep${i}')`).join(', ')}];`);
    const vite = await import('vite');
    const plugin = patchstackProbes({ advisoryRoot: project });
    for (const out of ['ssr-a', 'ssr-b']) {
      await vite.build({ configFile: false, root: project, logLevel: 'silent', plugins: [plugin as never], ssr: { noExternal: true }, build: { ssr: join(project, 'entry.js'), outDir: join(project, out), minify: false } });
    }
    const map = JSON.parse(readFileSync(join(project, 'ssr-a', 'patchstack-probes.json'), 'utf8'));
    expect(Object.keys(map.modules).length).toBeGreaterThanOrEqual(30);
    expect(map.advisoryList).toBe('api');
    expect(lookups()).toHaveLength(1);
  }, 60_000);

  it('vite: bundle the packages the API added when asked to bundle dependencies', async () => {
    answer = leftPad;
    const config = await patchstackProbes({ bundleDependencies: true, advisoryRoot: project }).config({}, { command: 'build' });
    expect(config!.ssr.noExternal).toContain('left-pad');
    expect(config!.ssr.noExternal).toContain('qs');
  });

  it('webpack: look the list up before the run and hand it to the loader', async () => {
    answer = leftPad;
    const rules: any[] = [];
    const taps: Record<string, () => Promise<void>> = {};
    const hook = (name: string) => ({ tapPromise: (_: string, fn: () => Promise<void>) => (taps[name] = fn) });
    const compiler = { options: { module: { rules }, target: 'node', context: project }, hooks: { thisCompilation: { tap() {} }, beforeRun: hook('beforeRun'), watchRun: hook('watchRun') } };
    new PatchstackProbesWebpackPlugin().apply(compiler as never);
    expect(rules[0].use[0].options.advisoryList).toBeUndefined();
    await taps.beforeRun!();
    await taps.watchRun!();
    expect(rules[0].use[0].options.advisoryList).toEqual({ source: 'api', packages: ['left-pad'], returnProbes: [] });
    expect(lookups()).toHaveLength(1);
  });

  it('webpack loader and Turbopack: a loader with no list looks it up itself, once per process', async () => {
    answer = leftPad;
    const { default: load } = await import('../../src/probes/webpack-loader.js');
    const wrapped = withPatchstackProbes({}, { turbopack: true, target: 'edge', edgeAllDependencies: false }) as any;
    const options = wrapped.turbopack.rules['*.js'][0].loaders[0].options;
    expect(options.advisoryRoot).toBe(process.cwd());
    const run = (name: string) => new Promise<string>((done, fail) => {
      const file = join(project, 'node_modules', name, 'index.js');
      const reply = (error: Error | null, code?: string) => (error ? fail(error) : done(code!));
      load.call({ resourcePath: file, getOptions: () => ({ ...options, advisoryRoot: project }), callback: reply, async: () => reply } as never, readFileSync(file, 'utf8'));
    });
    const [padded, kept] = await Promise.all([run('left-pad'), run('kept'), run('qs')]);
    expect(padded).toContain('"left-pad@1.3.0:index.js:"');
    expect(kept).not.toContain('__patchstack_probes');
    expect(lookups()).toHaveLength(1);
  });

  it('Turbopack: the stamp follows the latest list per root, A then B then A, and a failed write is tried again', () => {
    const file = join(project, ADVISORY_CACHE_DIR, ADVISORY_STAMP_FILE);
    const stamp = () => readFileSync(file, 'utf8').trim();
    const a: AdvisoryList = { source: 'api', packages: ['left-pad'], returnProbes: [] };
    const b: AdvisoryList = { source: 'api', packages: ['qs'], returnProbes: [] };
    const again: AdvisoryList = { source: 'cache', packages: ['left-pad'], returnProbes: [] };
    expect(advisoryStampFor(project, a)).toBe(file);
    expect(stamp()).toBe(advisoryListDigest(a));
    expect(advisoryStampFor(project, b)).toBe(file);
    expect(stamp()).toBe(advisoryListDigest(b));
    // The first list again, as a later lookup gives it, and as the same list: the file holds it once more.
    expect(advisoryStampFor(project, again)).toBe(file);
    expect(stamp()).toBe(advisoryListDigest(a));
    advisoryStampFor(project, b);
    expect(advisoryStampFor(project, a)).toBe(file);
    expect(stamp()).toBe(advisoryListDigest(a));
    // A write that fails is not remembered: the next module writes it.
    rmSync(file);
    chmodSync(join(project, ADVISORY_CACHE_DIR), 0o500);
    try {
      expect(advisoryStampFor(project, b)).toBeNull();
    } finally {
      chmodSync(join(project, ADVISORY_CACHE_DIR), 0o700);
    }
    expect(advisoryStampFor(project, b)).toBe(file);
    expect(stamp()).toBe(advisoryListDigest(b));
    // Another build generation (another process wrote its own list) checks the file again.
    writeFileSync(file, `${advisoryListDigest(a)}\n`);
    forgetAdvisoryLists();
    expect(advisoryStampFor(project, b)).toBe(file);
    expect(stamp()).toBe(advisoryListDigest(b));
  });

  it('Nitro: the traced dependencies on disk get the list too', async () => {
    answer = (res) => json(res, 200, { packages: [{ name: 'left-pad', version: '1.3.0', tier: 'return' }] });
    const serverDir = join(project, '.output', 'server');
    const pkg = join(serverDir, 'node_modules', 'left-pad');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'left-pad', version: '1.3.0', main: 'index.js' }));
    writeFileSync(join(pkg, 'index.js'), 'exports.run = function run(s) { return String(s).trim(); };\n');
    const hooks: Record<string, (...args: any[]) => unknown> = {};
    const nitro = { options: { node: true, rootDir: project, output: { serverDir } }, hooks: { hook: (name: string, fn: (...args: any[]) => unknown) => (hooks[name] = fn) } };
    patchstackProbesNitro({ include: ['profile:advisories'] }).setup(nitro);
    const quiet = console.log;
    console.log = () => {};
    try {
      await hooks.compiled!(nitro);
    } finally {
      console.log = quiet;
    }
    // Selected through profile:advisories, with return probes for the `return` tier.
    const code = readFileSync(join(pkg, 'index.js'), 'utf8');
    expect(code).toContain('left-pad@1.3.0:index.js:');
    expect(code).toContain('__psv');
    expect(lookups()).toHaveLength(1);
  });

  it('on disk: the API packages join profile:advisories and its patch sites and return probes', () => {
    const list: AdvisoryList = { source: 'api', packages: ['left-pad'], returnProbes: ['left-pad'] };
    const without = instrumentOnDisk(project, { include: ['profile:advisories'], dryRun: true });
    const withList = instrumentOnDisk(project, { include: ['profile:advisories'], dryRun: true, advisoryList: list });
    expect(withList.instrumented).toBe(without.instrumented + 1);
  });

  it('probes instrument: looks the list up, says where it came from, and --no-advisory-lookup sends nothing', async () => {
    answer = leftPad;
    const cli = await bundleForNode(join(repoRoot, 'src', 'cli.ts'), 'cli-for-advisory-list-test');
    const env = { ...process.env, PATCHSTACK_TOKEN: undefined, PATCHSTACK_API_BASE: undefined };
    const run = (args: string[]) => new Promise<string>((done, fail) => {
      execFile(process.execPath, [cli, 'probes', 'instrument', project, '--include', 'profile:advisories', '--dry-run', ...args], { cwd: project, env, encoding: 'utf8' }, (error, stdout, stderr) => (error ? fail(new Error(stderr)) : done(stdout)));
    });
    const out = await run([]);
    expect(out).toContain('advisory list from the Patchstack API (1 with advisories');
    // qs from the bundled list, left-pad from the API.
    expect(out).toContain('Would instrument 2 files');
    const off = await run(['--no-advisory-lookup']);
    expect(off).toContain('Would instrument 1 files');
    expect(lookups()).toHaveLength(1);
  }, 60_000);
});

describe('the advisory lookup in a workspace', () => {
  it("a package's build that looks nothing up keeps the tier the API gave the root's own application, recorded with the lockfiles it holds for", async () => {
    // The API gives left-pad return probes.
    answer = (res) => json(res, 200, { packages: [{ name: 'left-pad', version: '1.3.0', tier: 'return', advisories: ['ADV-0001'] }], ttl: 3600 });
    const cli = await bundleForNode(join(repoRoot, 'src', 'cli.ts'), 'cli-for-advisory-list-test');
    const env = { ...process.env, PATCHSTACK_TOKEN: undefined, PATCHSTACK_API_BASE: undefined };
    const step = 'patchstack-connect probes instrument --include "*,profile:advisories" --best-effort';
    // The project is the workspace root and a server application of its own (it uses left-pad); a
    // workspace package beside it sends nothing (`--no-advisory-lookup`).
    const manifest = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(project, 'package.json'), JSON.stringify({ ...manifest, private: true, workspaces: ['apps/*'], scripts: { build: step } }));
    const other = join(project, 'apps', 'other');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0', dependencies: { kept: '1.0.0' }, scripts: { build: step.replace(' --best-effort', ' --no-advisory-lookup --best-effort') } }));
    const run = (cwd: string, args: string[]) => new Promise<string>((done, fail) => {
      execFile(process.execPath, [cli, 'probes', ...args], { cwd, env, encoding: 'utf8' }, (error, stdout, stderr) => (error ? fail(new Error(stderr)) : done(stdout)));
    });
    const leftPad = () => readFileSync(join(project, 'node_modules', 'left-pad', 'index.js'), 'utf8');
    // The root application's build: its lookup, recorded.
    await run(project, ['instrument', '--include', '*,profile:advisories']);
    expect(leftPad()).toContain('__psv');
    const record = JSON.parse(readFileSync(join(project, 'node_modules', '.patchstack-probes-apps.json'), 'utf8')) as { apps: Record<string, { advisory?: { lockfile: string; returnProbes: string[] } }> };
    expect(record.apps['.']?.advisory).toMatchObject({ lockfile: expect.stringMatching(/^[0-9a-f]{64}$/), returnProbes: ['left-pad'] });
    // The package's build: every original back first, then instrumented for both, left-pad with the
    // root's return probes, and nothing sent.
    await run(other, ['restore']);
    expect(leftPad()).not.toContain('__patchstack_probes');
    await run(other, ['instrument', '--include', '*,profile:advisories', '--no-advisory-lookup']);
    expect(leftPad()).toContain('__psv');
    expect(lookups()).toHaveLength(1);
  }, 60_000);
  it("a package's build from its own folder, with no folder named, records its lookup against the root's lockfile, and removing a sibling keeps its tier", async () => {
    answer = (res) => json(res, 200, { packages: [{ name: 'left-pad', version: '1.3.0', tier: 'return', advisories: ['ADV-0001'] }], ttl: 3600 });
    const cli = await bundleForNode(join(repoRoot, 'src', 'cli.ts'), 'cli-for-advisory-list-test');
    const env = { ...process.env, PATCHSTACK_TOKEN: undefined, PATCHSTACK_API_BASE: undefined };
    const step = 'patchstack-connect probes instrument --include "*,profile:advisories" --best-effort';
    // The lockfile is the root's only; the root runs no step of its own. Two packages instrument.
    const manifest = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(project, 'package.json'), JSON.stringify({ ...manifest, private: true, workspaces: ['apps/*'] }));
    const web = join(project, 'apps', 'web');
    const other = join(project, 'apps', 'other');
    for (const [dir, deps] of [[web, { 'left-pad': '1.3.0' }], [other, { kept: '1.0.0' }]] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: dir.split('/').pop(), version: '1.0.0', dependencies: deps, scripts: { build: step } }));
    }
    const run = (cwd: string, args: string[]) => new Promise<string>((done, fail) => {
      execFile(process.execPath, [cli, 'probes', ...args], { cwd, env, encoding: 'utf8' }, (error, stdout, stderr) => (error ? fail(new Error(stderr)) : done(stdout)));
    });
    const leftPad = () => readFileSync(join(project, 'node_modules', 'left-pad', 'index.js'), 'utf8');
    // `probes instrument` from the package's folder, as its build script runs it: no folder named.
    await run(web, ['instrument', '--include', '*,profile:advisories']);
    expect(leftPad()).toContain('__psv');
    const record = JSON.parse(readFileSync(join(project, 'node_modules', '.patchstack-probes-apps.json'), 'utf8')) as { apps: Record<string, { advisory?: { lockfile: string; returnProbes: string[] } }> };
    expect(record.apps['apps/web']?.advisory).toMatchObject({ lockfile: expect.stringMatching(/^[0-9a-f]{64}$/), returnProbes: ['left-pad'] });
    // The sibling's step is taken out: the folder is restored and instrumented again for the package
    // that remains, with the tier its recorded lookup gave, and nothing sent.
    // The build looked the list up for itself and for its sibling, as the sibling's own build would.
    const sent = lookups().length;
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0', dependencies: { kept: '1.0.0' } }));
    const { reconcileAfterRemoval } = await import('../../src/probes/workspace.js');
    const removed = reconcileAfterRemoval([other]);
    expect(removed.errors).toEqual([]);
    expect(removed.apps).toEqual([web]);
    expect(leftPad()).toContain('__psv');
    expect(lookups()).toHaveLength(sent);
  }, 60_000);
});

describe('what the advisory lookup sends: public-registry packages only', () => {
  const keys = (dir: string = project) => [...publicRegistryKeys(dir, readLockfileInputs(dir)!)].sort();
  const write = (file: string, text: string) => writeFileSync(join(project, file), text);

  it('npm: leaves out workspace members, private registries, git, file: and other-host tarballs, and entries with no source', async () => {
    const lock = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8'));
    Object.assign(lock.packages, {
      'packages/billing': { name: '@acme/billing-internal', version: '3.4.5' },
      'node_modules/@acme/billing-internal': { resolved: 'packages/billing', link: true },
      'node_modules/@acme/secret': { version: '2.1.0', resolved: 'https://npm.acme.example/@acme/secret/-/secret-2.1.0.tgz' },
      'node_modules/gitdep': { version: '1.0.0', resolved: 'git+ssh://git@github.com/acme/gitdep.git#0123456789abcdef' },
      'node_modules/localtgz': { version: '1.0.0', resolved: 'file:../localtgz-1.0.0.tgz' },
      'node_modules/othertgz': { version: '1.0.0', resolved: 'https://example.com/othertgz-1.0.0.tgz' },
      'node_modules/plainhttp': { version: '1.0.0', resolved: 'http://registry.npmjs.org/plainhttp/-/plainhttp-1.0.0.tgz' },
      'node_modules/noresolved': { version: '1.0.0' },
      'node_modules/mismatch': { version: '1.0.0', resolved: 'https://registry.npmjs.org/other-name/-/other-name-1.0.0.tgz' },
      'node_modules/yarnhost': { version: '1.0.0', resolved: 'https://registry.yarnpkg.com/yarnhost/-/yarnhost-1.0.0.tgz' },
    });
    lock.packages[''].dependencies = { ...lock.packages[''].dependencies, '@acme/secret': '2.1.0', gitdep: '1.0.0', localtgz: '1.0.0', othertgz: '1.0.0', plainhttp: '1.0.0', noresolved: '1.0.0', mismatch: '1.0.0', yarnhost: '1.0.0' };
    write('package-lock.json', JSON.stringify(lock));
    await resolveAdvisoryList({ cwd: project, log });
    const sent = JSON.parse(lookups()[0]!.body).packages.map((p: { name: string; version: string }) => `${p.name}@${p.version}`);
    expect(sent.sort()).toEqual(['kept@1.0.0', 'left-pad@1.3.0', 'qs@6.10.2', 'qs@6.5.3', 'tooling@2.0.0', 'yarnhost@1.0.0']);
    for (const text of [lookups()[0]!.body]) {
      for (const secret of ['acme', 'billing', 'gitdep', 'localtgz', 'othertgz', 'plainhttp', 'noresolved', 'mismatch']) expect(text).not.toContain(secret);
    }
  });

  it('npm v1: only entries resolved from the public registry', () => {
    write('package-lock.json', JSON.stringify({
      name: 'app', lockfileVersion: 1,
      dependencies: {
        qs: { version: '6.10.2', resolved: 'https://registry.npmjs.org/qs/-/qs-6.10.2.tgz', dependencies: { inner: { version: '1.0.0', resolved: 'https://registry.npmjs.org/inner/-/inner-1.0.0.tgz' } } },
        '@acme/secret': { version: '2.1.0', resolved: 'https://npm.acme.example/@acme/secret/-/secret-2.1.0.tgz' },
        gitdep: { version: 'git+https://github.com/acme/gitdep.git#abc', from: 'gitdep@github:acme/gitdep' },
        noresolved: { version: '1.0.0' },
      },
    }));
    expect(keys()).toEqual(['inner@1.0.0', 'qs@6.10.2']);
  });

  it('pnpm: integrity alone from the public registry, a tarball only on it; not directories, git, file: or a private scope', () => {
    rmSync(join(project, 'package-lock.json'));
    write('pnpm-lock.yaml', [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '  .:',
      '    dependencies:',
      '      qs:',
      '        specifier: 6.10.2',
      '        version: 6.10.2',
      '',
      'packages:',
      '',
      '  qs@6.10.2:',
      '    resolution: {integrity: sha512-AAAA}',
      '',
      '  left-pad@1.3.0:',
      '    resolution: {integrity: sha512-BBBB, tarball: https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz}',
      '',
      "  '@acme/secret@2.1.0':",
      '    resolution: {integrity: sha512-CCCC}',
      '',
      '  othertgz@1.0.0:',
      '    resolution: {tarball: https://example.com/othertgz-1.0.0.tgz}',
      '',
      '  gitdep@https://codeload.github.com/acme/gitdep/tar.gz/abc:',
      '    resolution: {tarball: https://codeload.github.com/acme/gitdep/tar.gz/abc}',
      '    version: 1.0.0',
      '',
      '  localtgz@file:../localtgz-1.0.0.tgz:',
      '    resolution: {integrity: sha512-DDDD, tarball: file:../localtgz-1.0.0.tgz}',
      '    version: 1.0.0',
      '',
      '  localdir@file:../localdir:',
      '    resolution: {directory: ../localdir, type: directory}',
      '    version: 1.0.0',
      '',
      '  gitres@1.0.0:',
      '    resolution: {commit: abc, repo: https://github.com/acme/gitres.git, type: git}',
      '',
      '  blockform@2.0.0:',
      '    resolution:',
      '      integrity: sha512-EEEE',
      '',
      '  nosource@1.0.0:',
      '    engines: {node: ">=8"}',
      '',
    ].join('\n'));
    expect(keys()).toEqual(['@acme/secret@2.1.0', 'blockform@2.0.0', 'left-pad@1.3.0', 'qs@6.10.2']);
    // A scope set to a registry of its own in .npmrc: its integrity-only entries came from there.
    write('.npmrc', '@acme:registry=https://npm.acme.example/\n');
    expect(keys()).toEqual(['blockform@2.0.0', 'left-pad@1.3.0', 'qs@6.10.2']);
    // A default registry other than the public one: only a tarball on the public registry tells.
    write('.npmrc', 'registry=https://mirror.example/\n');
    expect(keys()).toEqual(['left-pad@1.3.0']);
    // The user's .npmrc counts as the project's does.
    rmSync(join(project, '.npmrc'));
    mkdirSync(join(project, 'home'), { recursive: true });
    write('home/.npmrc', 'registry=https://mirror.example/\n');
    expect(keys()).toEqual(['left-pad@1.3.0']);
  });

  it('yarn v1: only `resolved` on the public registry', () => {
    rmSync(join(project, 'package-lock.json'));
    write('yarn.lock', [
      '# yarn lockfile v1',
      '',
      '',
      'qs@6.10.2, qs@^6.10.0:',
      '  version "6.10.2"',
      '  resolved "https://registry.yarnpkg.com/qs/-/qs-6.10.2.tgz#abc"',
      '  integrity sha512-AAAA',
      '',
      '"@scope/pub@^1.0.0":',
      '  version "1.0.0"',
      '  resolved "https://registry.npmjs.org/@scope/pub/-/pub-1.0.0.tgz"',
      '',
      '"@acme/secret@^2.1.0":',
      '  version "2.1.0"',
      '  resolved "https://npm.acme.example/@acme/secret/-/secret-2.1.0.tgz"',
      '',
      '"gitdep@git+https://github.com/acme/gitdep.git":',
      '  version "1.0.0"',
      '  resolved "git+https://github.com/acme/gitdep.git#abc"',
      '',
      '"localtgz@file:../localtgz-1.0.0.tgz":',
      '  version "1.0.0"',
      '  resolved "file:../localtgz-1.0.0.tgz"',
      '',
      'noresolved@1.0.0:',
      '  version "1.0.0"',
      '',
    ].join('\n'));
    expect(keys()).toEqual(['@scope/pub@1.0.0', 'qs@6.10.2']);
  });

  it('yarn berry: `<name>@npm:<version>` only, not workspaces, patches or git, nor a scope .yarnrc.yml sends elsewhere', () => {
    rmSync(join(project, 'package-lock.json'));
    write('yarn.lock', [
      '__metadata:',
      '  version: 8',
      '  cacheKey: 10c0',
      '',
      '"qs@npm:6.10.2, qs@npm:^6.10.0":',
      '  version: 6.10.2',
      '  resolution: "qs@npm:6.10.2"',
      '  checksum: 10c0/abc',
      '  languageName: node',
      '  linkType: hard',
      '',
      '"@acme/billing-internal@workspace:packages/billing":',
      '  version: 3.4.5',
      '  resolution: "@acme/billing-internal@workspace:packages/billing"',
      '  languageName: unknown',
      '  linkType: soft',
      '',
      '"@acme/secret@npm:^2.1.0":',
      '  version: 2.1.0',
      '  resolution: "@acme/secret@npm:2.1.0"',
      '',
      '"gitdep@https://github.com/acme/gitdep.git#commit=abc":',
      '  version: 1.0.0',
      '  resolution: "gitdep@https://github.com/acme/gitdep.git#commit=abc"',
      '',
      '"patched@patch:patched@npm%3A1.0.0#./p.patch::version=1.0.0&hash=x":',
      '  version: 1.0.0',
      '  resolution: "patched@patch:patched@npm%3A1.0.0#./p.patch::version=1.0.0&hash=x"',
      '',
    ].join('\n'));
    expect(keys()).toEqual(['@acme/secret@2.1.0', 'qs@6.10.2']);
    write('.yarnrc.yml', 'npmScopes:\n  acme:\n    npmRegistryServer: "https://npm.acme.example"\n');
    expect(keys()).toEqual(['qs@6.10.2']);
    write('.yarnrc.yml', 'npmRegistryServer: "https://mirror.example"\n');
    expect(keys()).toEqual([]);
  });

  it('bun.lock: the configured public registry or the public registry by URL; not workspaces, git, files or a private scope', () => {
    rmSync(join(project, 'package-lock.json'));
    write('bun.lock', `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "app", "dependencies": { "qs": "6.10.2" } },
    "packages/billing": { "name": "@acme/billing-internal" },
  },
  "packages": {
    "qs": ["qs@6.10.2", "", {}, "sha512-AAAA"],
    "byurl": ["byurl@1.0.0", "https://registry.npmjs.org/", {}, "sha512-BBBB"],
    "@acme/billing-internal": ["@acme/billing-internal@workspace:packages/billing"],
    "@acme/secret": ["@acme/secret@2.1.0", "https://npm.acme.example/", {}, "sha512-CCCC"],
    "gitdep": ["gitdep@github:acme/gitdep#abc", {}, "acme-gitdep-abc"],
    "localtgz": ["localtgz@localtgz-1.0.0.tgz", {}],
    "@other/scoped": ["@other/scoped@1.0.0", "", {}, "sha512-DDDD"],
  },
}
`);
    expect(keys()).toEqual(['@other/scoped@1.0.0', 'byurl@1.0.0', 'qs@6.10.2']);
    write('bunfig.toml', '[install.scopes]\nother = { url = "https://npm.other.example/" }\n');
    expect(keys()).toEqual(['byurl@1.0.0', 'qs@6.10.2']);
    write('bunfig.toml', '[install]\nregistry = "https://mirror.example/"\n');
    expect(keys()).toEqual(['byurl@1.0.0']);
  });

  it('bun.lockb: nothing, as its source cannot be read', async () => {
    rmSync(join(project, 'package-lock.json'));
    write('bun.lockb', 'binary');
    expect(keys()).toEqual([]);
    const { list, line } = await lookupAdvisoryList({ cwd: project });
    expect(list.source).toBe('bundled');
    expect(line).toContain('no package from the public npm registry');
    expect(seen).toHaveLength(0);
  });

  it('a workspace member reads the root lockfile, and sends its public packages only', async () => {
    const member = join(project, 'packages', 'web');
    mkdirSync(join(member, 'node_modules'), { recursive: true });
    writeFileSync(join(member, 'package.json'), JSON.stringify({ name: '@acme/web', version: '1.0.0', dependencies: { qs: '6.10.2' } }));
    const lock = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8'));
    lock.packages[''].workspaces = ['packages/*'];
    lock.packages['packages/web'] = { name: '@acme/web', version: '1.0.0', dependencies: { qs: '6.10.2' } };
    lock.packages['node_modules/@acme/web'] = { resolved: 'packages/web', link: true };
    write('package-lock.json', JSON.stringify(lock));
    const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
    write('package.json', JSON.stringify({ ...pkg, workspaces: ['packages/*'] }));
    await resolveAdvisoryList({ cwd: member, log });
    const body = lookups()[0]!.body;
    expect(body).toContain('"qs"');
    expect(body).not.toContain('acme');
  });
});

describe('the API refusing the lookup', () => {
  for (const status of [403, 404, 410]) {
    it(`a ${status} is remembered for an hour: no request meanwhile, and nothing said`, async () => {
      answer = (res) => json(res, status, {});
      const first = await resolveAdvisoryList({ cwd: project, log });
      expect(first.source).toBe('bundled');
      expect(lines).toEqual([expect.stringContaining(`answered ${status}`)]);
      const asked = seen.length;
      forgetAdvisoryLists();
      lines.length = 0;
      expect((await resolveAdvisoryList({ cwd: project, log })).source).toBe('bundled');
      // Neither the credential exchange nor the lookup.
      expect(seen).toHaveLength(asked);
      expect(lines).toEqual([]);
      // An hour later it asks again.
      const later = await lookupAdvisoryList({ cwd: project, now: () => Date.now() + 3601 * 1000 });
      expect(later.line).toContain(`answered ${status}`);
      expect(seen.length).toBeGreaterThan(asked);
    });
  }

  it('uses an expired answer for the same request while refused', async () => {
    answer = leftPad;
    await lookupAdvisoryList({ cwd: project });
    const later = Date.now() + 3601 * 1000;
    answer = (res) => json(res, 404, {});
    expect((await lookupAdvisoryList({ cwd: project, now: () => later })).list.source).toBe('stale-cache');
    const asked = lookups().length;
    const again = await lookupAdvisoryList({ cwd: project, now: () => later });
    expect(again).toEqual({ list: { source: 'stale-cache', packages: ['left-pad'], returnProbes: [] }, line: null });
    expect(lookups()).toHaveLength(asked);
  });

  it('never remembers a 500, a timeout or an unreachable API', async () => {
    answer = (res) => json(res, 500, {});
    await lookupAdvisoryList({ cwd: project });
    await lookupAdvisoryList({ cwd: project });
    expect(lookups()).toHaveLength(2);
    process.env.PATCHSTACK_PROBES_ADVISORY_TIMEOUT_MS = '500';
    answer = (res) => setTimeout(() => json(res, 404, {}), 2000);
    await lookupAdvisoryList({ cwd: project });
    answer = (res) => json(res, 200, { packages: [] });
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('api');
    expect(readdirSync(join(project, ADVISORY_CACHE_DIR)).filter((name) => name.startsWith('advisory-refused-'))).toEqual([]);
  });
});

describe('the credential', () => {
  it('sends no package list when the exchange gives no token', async () => {
    exchange = (res) => json(res, 401, {});
    const list = await resolveAdvisoryList({ cwd: project, log });
    expect(list.source).toBe('bundled');
    expect(lookups()).toHaveLength(0);
    expect(lines[0]).toContain('the credential was refused');
  });

  it('sends the list again after a 401 only with a new token', async () => {
    let exchanged = 0;
    exchange = (res) => (++exchanged === 1 ? json(res, 200, { access_token: 'build-token', expires_in: 3600 }) : json(res, 401, {}));
    answer = (res) => json(res, 401, {});
    expect((await resolveAdvisoryList({ cwd: project, log })).source).toBe('bundled');
    expect(exchanges()).toHaveLength(2);
    expect(lookups()).toHaveLength(1);
    expect(lookups().every((r) => r.headers.authorization === 'Bearer build-token')).toBe(true);
  });
});

describe('the cache files', () => {
  const answerFile = () => join(project, ADVISORY_CACHE_DIR, cacheFiles()[0]!);
  const down: Answer = (res) => json(res, 500, {});

  it('a cache hit does not parse the lockfile', async () => {
    answer = leftPad;
    await lookupAdvisoryList({ cwd: project });
    const parsed = vi.mocked(scanLockfile).mock.calls.length;
    expect(parsed).toBeGreaterThan(0);
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('cache');
    expect(vi.mocked(scanLockfile).mock.calls.length).toBe(parsed);
    // A changed lockfile is parsed again.
    const lock = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8'));
    lock.packages['node_modules/left-pad'].version = '1.3.1';
    lock.packages['node_modules/left-pad'].resolved = 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.1.tgz';
    writeFileSync(join(project, 'package-lock.json'), JSON.stringify(lock));
    answer = down;
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
    expect(vi.mocked(scanLockfile).mock.calls.length).toBe(parsed + 1);
  });

  it('refuses a cache file larger than twice the answer limit, without reading it', async () => {
    answer = leftPad;
    await lookupAdvisoryList({ cwd: project });
    const entry = readFileSync(answerFile(), 'utf8');
    writeFileSync(answerFile(), entry + ' '.repeat(PROBE_CONTRACT.advisory_lookup.limits.maxResponseBytes * 2));
    answer = down;
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
  });

  it('refuses a corrupt cache file', async () => {
    answer = leftPad;
    await lookupAdvisoryList({ cwd: project });
    writeFileSync(answerFile(), '{"version": 2, "key": ');
    answer = down;
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
  });

  it('refuses a cache file that is a symbolic link', async () => {
    answer = leftPad;
    await lookupAdvisoryList({ cwd: project });
    const elsewhere = join(project, 'elsewhere.json');
    writeFileSync(elsewhere, readFileSync(answerFile()));
    const file = answerFile();
    rmSync(file);
    symlinkSync(elsewhere, file);
    answer = down;
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
  });

  it('keeps two sites apart', async () => {
    answer = leftPad;
    await lookupAdvisoryList({ cwd: project });
    process.env.PATCHSTACK_SITE_UUID = '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a';
    answer = down;
    const other = await lookupAdvisoryList({ cwd: project });
    expect(other.list.source).toBe('bundled');
    expect(seen.filter((r) => r.path.endsWith('/9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a'))).toHaveLength(1);
  });

  it('a read-only or missing node_modules: the lookup and the build go on, with nothing cached', async () => {
    answer = leftPad;
    const modules = join(project, 'node_modules');
    chmodSync(modules, 0o555);
    try {
      expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('api');
      expect(writeAdvisoryStamp(project, { source: 'api', packages: ['left-pad'], returnProbes: [] })).toBeNull();
      const esbuild = await import('esbuild');
      writeFileSync(join(project, 'entry.js'), "module.exports = require('left-pad');");
      forgetAdvisoryLists();
      const result = await esbuild.build({
        entryPoints: [join(project, 'entry.js')], bundle: true, platform: 'node', format: 'cjs', outdir: join(project, 'out'),
        logLevel: 'silent', absWorkingDir: project, plugins: [patchstackProbesEsbuild()],
      });
      expect(result.errors).toEqual([]);
      answer = down;
      expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('bundled');
    } finally {
      chmodSync(modules, 0o755);
    }
    expect(existsSync(join(project, ADVISORY_CACHE_DIR))).toBe(false);
    rmSync(modules, { recursive: true });
    answer = leftPad;
    expect((await lookupAdvisoryList({ cwd: project })).list.source).toBe('api');
    expect(existsSync(modules)).toBe(false);
  });
});

describe('the lock between build processes', () => {
  const lockFile = () => {
    const dir = join(project, ADVISORY_CACHE_DIR);
    return readdirSync(dir).find((name) => name.endsWith('.lock'));
  };
  /** The lock file a lookup of this project takes: found by holding the server's answer. */
  async function lockPath(): Promise<string> {
    let release = () => {};
    answer = (res) => {
      release = () => leftPad(res, '');
    };
    const pending = lookupAdvisoryList({ cwd: project });
    let name: string | undefined;
    while (!(name = existsSync(join(project, ADVISORY_CACHE_DIR)) ? lockFile() : undefined)) await new Promise((done) => setTimeout(done, 10));
    while (lookups().length === 0) await new Promise((done) => setTimeout(done, 10));
    release();
    await pending;
    rmSync(join(project, ADVISORY_CACHE_DIR), { recursive: true, force: true });
    seen = [];
    forgetAdvisoryLists();
    return join(project, ADVISORY_CACHE_DIR, name);
  }

  it('takes over a lock a stopped process left, once, for two processes at once', async () => {
    const lock = await lockPath();
    mkdirSync(join(project, ADVISORY_CACHE_DIR), { recursive: true });
    writeFileSync(lock, 'gone');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    answer = (res) => setTimeout(() => leftPad(res, ''), 200);
    const [a, b] = await Promise.all([lookupAdvisoryList({ cwd: project }), lookupAdvisoryList({ cwd: project })]);
    expect(lookups()).toHaveLength(1);
    expect([a.list.source, b.list.source].sort()).toEqual(['api', 'cache']);
    expect(readdirSync(join(project, ADVISORY_CACHE_DIR)).filter((name) => name.endsWith('.lock') || name.endsWith('.stale'))).toEqual([]);
  });

  it('says why when the process holding the lock stops without an answer, and when it gives none in time', async () => {
    const lock = await lockPath();
    mkdirSync(join(project, ADVISORY_CACHE_DIR), { recursive: true });
    writeFileSync(lock, 'other');
    setTimeout(() => rmSync(lock), 150);
    const failed = await lookupAdvisoryList({ cwd: project });
    expect(failed.line).toContain('the lookup another build process made failed');
    process.env.PATCHSTACK_PROBES_ADVISORY_TIMEOUT_MS = '500';
    writeFileSync(lock, 'other');
    const slow = await lookupAdvisoryList({ cwd: project });
    expect(slow.line).toContain('gave no answer within 500 ms');
    expect(lookups()).toHaveLength(0);
  });
});

describe('the advisory list stamp', () => {
  const stamp = () => join(project, ADVISORY_CACHE_DIR, ADVISORY_STAMP_FILE);
  const api = (packages: string[], returnProbes: string[] = []): AdvisoryList => ({ source: 'api', packages, returnProbes });

  it('changes with the list, not with its source, and is not rewritten when unchanged', () => {
    expect(writeAdvisoryStamp(project, api(['left-pad']))).toBe(stamp());
    const first = readFileSync(stamp(), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(stamp(), old, old);
    writeAdvisoryStamp(project, { ...api(['left-pad']), source: 'cache' });
    expect(Math.round(statSync(stamp()).mtimeMs)).toBe(old.getTime());
    writeAdvisoryStamp(project, api(['left-pad'], ['left-pad']));
    expect(readFileSync(stamp(), 'utf8')).not.toBe(first);
    writeAdvisoryStamp(project, api(['left-pad']));
    expect(readFileSync(stamp(), 'utf8')).toBe(first);
  });

  it('webpack: the plugin writes the stamp before the run and every module the loader sees depends on it', async () => {
    answer = leftPad;
    const rules: any[] = [];
    const taps: Record<string, () => Promise<void>> = {};
    const hook = (name: string) => ({ tapPromise: (_: string, fn: () => Promise<void>) => (taps[name] = fn) });
    const compiler = { options: { module: { rules }, target: 'node', context: project }, hooks: { thisCompilation: { tap() {} }, beforeRun: hook('beforeRun'), watchRun: hook('watchRun') } };
    new PatchstackProbesWebpackPlugin().apply(compiler as never);
    await taps.beforeRun!();
    const options = rules[0].use[0].options;
    expect(options.advisoryStamp).toBe(stamp());
    expect(existsSync(stamp())).toBe(true);
    const { default: load } = await import('../../src/probes/webpack-loader.js');
    const dependencies: string[] = [];
    const file = join(project, 'node_modules', 'left-pad', 'index.js');
    await new Promise<void>((done, fail) => {
      const reply = (error: Error | null) => (error ? fail(error) : done());
      load.call({ resourcePath: file, getOptions: () => options, callback: reply, async: () => reply, addDependency: (dep: string) => dependencies.push(dep) } as never, readFileSync(file, 'utf8'));
    });
    expect(dependencies).toEqual([stamp()]);
  });

  it('Turbopack: a loader that looks the list up itself depends on the stamp it writes', async () => {
    answer = leftPad;
    const { default: load } = await import('../../src/probes/webpack-loader.js');
    const wrapped = withPatchstackProbes({}, { turbopack: true, target: 'edge' }) as any;
    const options = { ...wrapped.turbopack.rules['*.js'][0].loaders[0].options, advisoryRoot: project };
    const dependencies: string[] = [];
    const file = join(project, 'node_modules', 'left-pad', 'index.js');
    await new Promise<void>((done, fail) => {
      const reply = (error: Error | null) => (error ? fail(error) : done());
      load.call({ resourcePath: file, getOptions: () => options, callback: reply, async: () => reply, addDependency: (dep: string) => dependencies.push(dep) } as never, readFileSync(file, 'utf8'));
    });
    expect(dependencies).toEqual([stamp()]);
  });
});

describe('an esbuild host that does not wait for onStart', () => {
  it('loads every module with the looked-up list, in the one session the banner and probe map come from', async () => {
    answer = leftPad;
    const plugin = patchstackProbesEsbuild({ target: 'edge' });
    const hooks: { start?: () => unknown; load?: (args: { path: string }) => Promise<unknown>; end?: (result: unknown) => Promise<void> } = {};
    const initial: Record<string, unknown> = { absWorkingDir: project, outdir: join(project, 'out'), format: 'esm', platform: 'neutral' };
    mkdirSync(join(project, 'out'));
    plugin.setup({
      initialOptions: initial,
      onStart: (fn: () => unknown) => (hooks.start = fn),
      onLoad: (_: unknown, fn: (args: { path: string }) => Promise<unknown>) => (hooks.load = fn),
      onEnd: (fn: (result: unknown) => Promise<void>) => (hooks.end = fn),
    } as never);
    // Called, not awaited.
    void hooks.start!();
    const loaded = (await hooks.load!({ path: join(project, 'node_modules', 'left-pad', 'index.js') })) as { contents: string } | undefined;
    expect(loaded?.contents).toContain('left-pad@1.3.0:index.js:');
    const text = `${'/*__patchstack_probes__*/'}\nexport {};\n`;
    const output = { path: join(project, 'out', 'entry.js'), contents: new TextEncoder().encode(text) };
    await hooks.end!({ errors: [], outputFiles: [output] });
    const map = JSON.parse(readFileSync(join(project, 'out', 'patchstack-probes.json'), 'utf8'));
    expect(map.advisoryList).toBe('api');
    expect(Object.values(map.modules).map((m: any) => m.prefix)).toEqual(['left-pad@1.3.0:index.js:']);
  });
});

describe('the test setup', () => {
  it('turns the lookup off for every test file, and this one turns it back on', () => {
    expect(lookupSettingAtLoad).toBe('0');
    expect(process.env.PATCHSTACK_PROBES_ADVISORY_LOOKUP).toBeUndefined();
  });
});

describe('probes instrument and a changing advisory list', () => {
  const api = (packages: string[], returnProbes: string[] = []): AdvisoryList => ({ source: 'api', packages, returnProbes });
  const file = (name: string) => join(project, 'node_modules', name, 'index.js');

  it('a list that alternates between the API and the bundled one is not a change of settings', () => {
    const list = api(['left-pad'], ['left-pad']);
    expect(instrumentOnDisk(project, { include: ['profile:advisories'], advisoryList: list })).toMatchObject({ settingsChanged: false, instrumented: 2 });
    expect(instrumentOnDisk(project, { include: ['profile:advisories'] })).toMatchObject({ settingsChanged: false, raised: [] });
    expect(instrumentOnDisk(project, { include: ['profile:advisories'], advisoryList: list })).toMatchObject({ settingsChanged: false, raised: [], instrumented: 0 });
    expect(instrumentOnDisk(project, { include: ['profile:advisories'], advisoryList: { ...list, source: 'cache' } })).toMatchObject({ settingsChanged: false, raised: [] });
  });

  it('a package the list raises is instrumented again from its original, and restores byte for byte', async () => {
    const original = readFileSync(file('left-pad'), 'utf8');
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'] })).toMatchObject({ instrumented: 2 });
    expect(readFileSync(file('left-pad'), 'utf8')).not.toContain('__psv');
    const dry = instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: api(['left-pad'], ['left-pad']), dryRun: true });
    expect(dry).toMatchObject({ raised: ['left-pad'], instrumented: 1 });
    expect(readFileSync(file('left-pad'), 'utf8')).not.toContain('__psv');
    const raised = instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: api(['left-pad'], ['left-pad']) });
    expect(raised).toMatchObject({ raised: ['left-pad'], instrumented: 1, already: 1, settingsChanged: false });
    expect(readFileSync(file('left-pad'), 'utf8')).toContain('__psv');
    // Once raised, the same list (or none) changes nothing.
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: api(['left-pad'], ['left-pad']) })).toMatchObject({ raised: [], instrumented: 0, already: 2 });
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'] })).toMatchObject({ raised: [], instrumented: 0, already: 2 });
    const { restoreOnDisk } = await import('../../src/probes/disk.js');
    expect(restoreOnDisk(project).failed).toEqual([]);
    expect(readFileSync(file('left-pad'), 'utf8')).toBe(original);
  });

  it('records a raised tier only once its files are replaced, and keeps a failed one for the next run', () => {
    const tiersFile = join(project, 'node_modules', '.patchstack-probes', 'advisory-tiers.json');
    const tiers = () => (existsSync(tiersFile) ? JSON.parse(readFileSync(tiersFile, 'utf8')) : { packages: [], returnProbes: [] });
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'] })).toMatchObject({ instrumented: 2 });
    // The kept originals are out of reach: the raised package cannot be planned again.
    const originals = join(project, 'node_modules', '.patchstack-probes', 'originals');
    const away = `${originals}-away`;
    renameSync(originals, away);
    const failed = instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: api(['left-pad'], ['left-pad']) });
    expect(failed).toMatchObject({ raised: [], raiseFailed: ['left-pad'], instrumented: 0, failed: [] });
    expect(readFileSync(file('left-pad'), 'utf8')).not.toContain('__psv');
    expect(tiers().packages).not.toContain('left-pad');
    expect(tiers().returnProbes).not.toContain('left-pad');
    // Back in reach, the next run raises it, and records it.
    renameSync(away, originals);
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: api(['left-pad'], ['left-pad']) })).toMatchObject({ raised: ['left-pad'], instrumented: 1 });
    expect(readFileSync(file('left-pad'), 'utf8')).toContain('__psv');
    expect(tiers()).toMatchObject({ packages: ['left-pad'], returnProbes: ['left-pad'] });
  });

  // Root reads any file whatever its mode, so the read cannot be made to fail there.
  it.skipIf(process.getuid?.() === 0)('records no raise where a file of the package cannot be read, and raises it on the next run', () => {
    const tiersFile = join(project, 'node_modules', '.patchstack-probes', 'advisory-tiers.json');
    const tiers = () => (existsSync(tiersFile) ? JSON.parse(readFileSync(tiersFile, 'utf8')) : { packages: [], returnProbes: [] });
    const list = api(['left-pad'], ['left-pad']);
    // 1. Instrumented at the lower tier.
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'] })).toMatchObject({ instrumented: 2 });
    // 2. The list raises left-pad, but its file cannot be read this time: the raise is incomplete.
    chmodSync(file('left-pad'), 0o000);
    let failed;
    try {
      failed = instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: list });
    } finally {
      chmodSync(file('left-pad'), 0o644);
    }
    expect(failed).toMatchObject({ raised: [], raiseFailed: ['left-pad'], failed: [file('left-pad')] });
    expect(readFileSync(file('left-pad'), 'utf8')).not.toContain('__psv');
    expect(tiers().packages).not.toContain('left-pad');
    expect(tiers().returnProbes).not.toContain('left-pad');
    // 3. Readable again, the next run raises it and records it.
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: list })).toMatchObject({ raised: ['left-pad'], raiseFailed: [], instrumented: 1 });
    expect(readFileSync(file('left-pad'), 'utf8')).toContain('__psv');
    expect(tiers()).toMatchObject({ packages: ['left-pad'], returnProbes: ['left-pad'] });
  });

  it('plans a package again where a reinstall put back its original and a run without the list instrumented it', () => {
    const tiersFile = join(project, 'node_modules', '.patchstack-probes', 'advisory-tiers.json');
    const tiers = () => JSON.parse(readFileSync(tiersFile, 'utf8'));
    const original = readFileSync(file('left-pad'), 'utf8');
    const list = api(['left-pad'], ['left-pad']);
    // 1. Instrumented at the return tier, and recorded.
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: list })).toMatchObject({ instrumented: 2 });
    expect(readFileSync(file('left-pad'), 'utf8')).toContain('__psv');
    expect(tiers()).toMatchObject({ packages: ['left-pad'], returnProbes: ['left-pad'] });
    // 2. An incremental install puts the original back, and a run without the list instruments it below that tier.
    writeFileSync(file('left-pad'), original);
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'] })).toMatchObject({ instrumented: 1, already: 1 });
    expect(readFileSync(file('left-pad'), 'utf8')).not.toContain('__psv');
    expect(tiers()).toMatchObject({ packages: [], returnProbes: [] });
    // 3. The next run with the list plans it again, at the return tier.
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: list })).toMatchObject({ raised: ['left-pad'], instrumented: 1 });
    expect(readFileSync(file('left-pad'), 'utf8')).toContain('__psv');
    expect(tiers()).toMatchObject({ packages: ['left-pad'], returnProbes: ['left-pad'] });
  });

  it('keeps the record where a reinstalled original is instrumented again at its tier', () => {
    const tiersFile = join(project, 'node_modules', '.patchstack-probes', 'advisory-tiers.json');
    const original = readFileSync(file('left-pad'), 'utf8');
    const list = api(['left-pad'], ['left-pad']);
    instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: list });
    writeFileSync(file('left-pad'), original);
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: list })).toMatchObject({ instrumented: 1, raised: [] });
    expect(readFileSync(file('left-pad'), 'utf8')).toContain('__psv');
    expect(JSON.parse(readFileSync(tiersFile, 'utf8'))).toMatchObject({ packages: ['left-pad'], returnProbes: ['left-pad'] });
  });

  it('records a raised tier that changes nothing in the files, and does not plan them again', () => {
    const tiersFile = join(project, 'node_modules', '.patchstack-probes', 'advisory-tiers.json');
    expect(instrumentOnDisk(project, { include: ['qs', 'left-pad'] })).toMatchObject({ instrumented: 2 });
    // A tier with nothing to add for qs (no return probes asked): its files are planned again and stay as they are.
    const same = instrumentOnDisk(project, { include: ['qs', 'left-pad'], advisoryList: api(['qs']) });
    expect(same).toMatchObject({ raised: [], raiseFailed: [], instrumented: 0, failed: [] });
    expect(JSON.parse(readFileSync(tiersFile, 'utf8')).packages).toContain('qs');
  });

  it('files instrumented with other settings keep their probes, and the warning stands', () => {
    instrumentOnDisk(project, { include: ['qs', 'left-pad'] });
    const result = instrumentOnDisk(project, { include: ['qs', 'left-pad'], returnProbes: false, advisoryList: api(['left-pad'], ['left-pad']) });
    expect(result).toMatchObject({ settingsChanged: true, raised: [] });
  });
});
