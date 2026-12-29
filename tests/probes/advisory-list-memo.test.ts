import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { advisoryListDigest, forgetAdvisoryLists, resolveAdvisoryList, type AdvisoryList } from '../../src/probes/advisory-list.js';
import loader from '../../src/probes/webpack-loader.js';
import { clearPulseToken } from '../../src/pulse-token.js';
import { scratchDir } from './helpers.js';

// The advisory list is looked up once per build, not once per module, and a later build looks again
// once the lockfiles change or the answer's TTL has passed.

const SITE = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
let server: Server;
let base = '';
let lookups = 0;
let answer: (res: ServerResponse) => void = () => {};

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/monitor/pulse/token') return json(res, 200, { access_token: 'build-token', expires_in: 3600 });
      if (req.url?.startsWith('/monitor/pulse/probe-advisories/')) {
        lookups++;
        return answer(res);
      }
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

const ENV_NAMES = ['PATCHSTACK_ENDPOINT', 'PATCHSTACK_SITE_UUID', 'PATCHSTACK_API_KEY', 'PATCHSTACK_PULSE_AUTH', 'PATCHSTACK_PROBES_ADVISORY_LOOKUP', 'HOME', 'NPM_CONFIG_USERCONFIG'];
let saved: Record<string, string | undefined> = {};
let project = '';
let remove = () => {};
let clock = 1_700_000_000_000;
const now = () => clock;
const silent = () => {};

function lockfile(version: string): void {
  writeFileSync(join(project, 'package-lock.json'), JSON.stringify({
    name: 'app', version: '1.0.0', lockfileVersion: 3,
    packages: {
      '': { name: 'app', version: '1.0.0', dependencies: { 'left-pad': version } },
      'node_modules/left-pad': { version, resolved: `https://registry.npmjs.org/left-pad/-/left-pad-${version}.tgz` },
    },
  }));
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  for (const name of ENV_NAMES) delete process.env[name];
  process.env.PATCHSTACK_ENDPOINT = `${base}/monitor/pulse/manifest`;
  process.env.PATCHSTACK_SITE_UUID = SITE;
  process.env.PATCHSTACK_API_KEY = 'build-credential-42';
  ({ dir: project, remove } = scratchDir('advisory-memo'));
  process.env.HOME = join(project, 'home');
  process.env.NPM_CONFIG_USERCONFIG = join(project, 'home', '.npmrc');
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }));
  mkdirSync(join(project, 'node_modules'), { recursive: true });
  lockfile('1.3.0');
  lookups = 0;
  clock = 1_700_000_000_000;
  answer = (res) => json(res, 200, { packages: [{ name: 'left-pad', version: '1.3.0', tier: 'full', advisories: ['ADV-0001'] }], ttl: 3600 });
  forgetAdvisoryLists();
  clearPulseToken();
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  forgetAdvisoryLists();
  remove();
});

describe('the advisory list remembered for a build', () => {
  it('is looked up once for every module of a build', async () => {
    const lists = await Promise.all(Array.from({ length: 20 }, () => resolveAdvisoryList({ cwd: project, log: silent, now })));
    clock += 30_000;
    lists.push(await resolveAdvisoryList({ cwd: project, log: silent, now }));
    expect(lookups).toBe(1);
    expect(new Set(lists).size).toBe(1);
    expect(lists[0]).toMatchObject({ source: 'api', packages: ['left-pad'] });
  });

  it('is looked up again once the lockfile changes, as after an install in watch mode', async () => {
    expect(await resolveAdvisoryList({ cwd: project, log: silent, now })).toMatchObject({ packages: ['left-pad'] });
    lockfile('1.3.1');
    answer = (res) => json(res, 200, { packages: [], ttl: 3600 });
    clock += 2_000;
    expect(await resolveAdvisoryList({ cwd: project, log: silent, now })).toMatchObject({ source: 'api', packages: [] });
    expect(lookups).toBe(2);
  });

  it('is looked up again once the answer TTL has passed', async () => {
    await resolveAdvisoryList({ cwd: project, log: silent, now });
    clock += 3_599_000;
    await resolveAdvisoryList({ cwd: project, log: silent, now });
    expect(lookups).toBe(1);
    clock += 2_000;
    await resolveAdvisoryList({ cwd: project, log: silent, now });
    expect(lookups).toBe(2);
  });

  it('remembers a list with no TTL of its own (no site credential) for a few minutes only', async () => {
    delete process.env.PATCHSTACK_API_KEY;
    expect(await resolveAdvisoryList({ cwd: project, log: silent, now })).toMatchObject({ source: 'bundled' });
    process.env.PATCHSTACK_API_KEY = 'build-credential-42';
    clock += 60_000;
    expect(await resolveAdvisoryList({ cwd: project, log: silent, now })).toMatchObject({ source: 'bundled' });
    clock += 5 * 60_000;
    expect(await resolveAdvisoryList({ cwd: project, log: silent, now })).toMatchObject({ source: 'api' });
    expect(lookups).toBe(1);
  });
});

describe('the advisory list in the webpack loader', () => {
  /** A list that counts how often its package names are read. */
  function countedList(size: number): { list: AdvisoryList; reads: () => number } {
    const packages = Array.from({ length: size }, (_, i) => `pkg-${i}`);
    let reads = 0;
    const list = {
      source: 'api',
      get packages() {
        reads++;
        return packages;
      },
      returnProbes: [],
    } as unknown as AdvisoryList;
    return { list, reads: () => reads };
  }

  it('hashes a list once, however often it is asked', () => {
    const { list, reads } = countedList(10);
    const first = advisoryListDigest(list);
    expect(advisoryListDigest(list)).toBe(first);
    expect(reads()).toBe(1);
  });

  it('reads the list a fixed number of times per build, not per module', () => {
    const { list, reads } = countedList(2000);
    const options = { target: 'node' as const, advisoryList: list };
    const run = (count: number) => {
      for (let i = 0; i < count; i++) {
        const dir = join(project, 'node_modules', `m${i}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `m${i}`, version: '1.0.0' }));
        loader.call(
          { resourcePath: join(dir, 'index.js'), rootContext: project, getOptions: () => options, _module: { buildInfo: {} }, callback: () => {} } as never,
          `exports.f${i} = function f(a) { return a + ${i}; };\n`,
        );
      }
    };
    run(5);
    const afterFew = reads();
    run(200);
    expect(reads()).toBe(afterFew);
  });
});
