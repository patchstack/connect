import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { forgetAdvisoryLists, resolveAdvisoryList } from '../../src/probes/advisory-list.js';
import { installEgressGuard } from '../../src/protect/egress.js';
import { clearPulseToken } from '../../src/pulse-token.js';
import { scratchDir } from './helpers.js';

// A build in a dev server can run in the same process as an egress guard that screens the application's
// outbound calls. The advisory lookup is the guard's own call to its configured service, and goes beneath
// that screen; the application's call to the same place is still refused.

const SITE = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const ENDPOINT = 'https://advisories.test/monitor/pulse/manifest';
const ENV_NAMES = ['PATCHSTACK_ENDPOINT', 'PATCHSTACK_SITE_UUID', 'PATCHSTACK_API_KEY', 'PATCHSTACK_PULSE_AUTH', 'PATCHSTACK_PROBES_ADVISORY_LOOKUP', 'HOME', 'NPM_CONFIG_USERCONFIG'];

let saved: Record<string, string | undefined> = {};
let project = '';
let remove = () => {};
let native: typeof fetch;
let release: () => void = () => {};
const reached: string[] = [];

const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(async () => {
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  for (const name of ENV_NAMES) delete process.env[name];
  process.env.PATCHSTACK_ENDPOINT = ENDPOINT;
  process.env.PATCHSTACK_SITE_UUID = SITE;
  process.env.PATCHSTACK_API_KEY = 'build-credential-42';
  ({ dir: project, remove } = scratchDir('advisory-egress'));
  process.env.HOME = join(project, 'home');
  process.env.NPM_CONFIG_USERCONFIG = join(project, 'home', '.npmrc');
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }));
  mkdirSync(join(project, 'node_modules'), { recursive: true });
  writeFileSync(join(project, 'package-lock.json'), JSON.stringify({
    name: 'app', version: '1.0.0', lockfileVersion: 3,
    packages: {
      '': { name: 'app', version: '1.0.0', dependencies: { 'left-pad': '1.3.0' } },
      'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz' },
    },
  }));
  forgetAdvisoryLists();
  clearPulseToken();
  reached.length = 0;
  // The transport beneath the guard: the service, answering as the API does.
  native = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    reached.push(new URL(url).pathname);
    if (url.endsWith('/token')) return json({ access_token: 'build-token', expires_in: 3600 });
    return json({ packages: [{ name: 'left-pad', version: '1.3.0', tier: 'full', advisories: ['ADV-0001'] }], ttl: 3600 });
  }) as typeof fetch;
  // A screen that refuses every outbound call the application makes.
  release = await installEgressGuard({ shouldBlock: () => true, dnsScreen: false });
});

afterEach(() => {
  release();
  globalThis.fetch = native;
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  forgetAdvisoryLists();
  remove();
});

describe('the advisory lookup under an egress guard in the same process', () => {
  it('reaches the configured service, while the application is refused there', async () => {
    const list = await resolveAdvisoryList({ cwd: project, log: () => {}, now: () => 1_700_000_000_000 });
    expect(list).toMatchObject({ source: 'api', packages: ['left-pad'] });
    expect(reached).toContain('/monitor/pulse/token');
    expect(reached.some((path) => path.startsWith('/monitor/pulse/probe-advisories/'))).toBe(true);
    const before = reached.length;
    await expect(globalThis.fetch(`https://advisories.test/monitor/pulse/probe-advisories/${SITE}`)).rejects.toThrow(/disallowed/);
    expect(reached).toHaveLength(before);
  });
});

describe('the advisory lookup under a guard its own copy did not install', () => {
  it('goes through the fetch it found at load, beneath the guard', async () => {
    // What a separate bundle of the package sees: a guard over the global fetch, not in its own map.
    release();
    const outer = globalThis.fetch;
    vi.resetModules();
    const loaded = await import('../../src/protect/unscreened-fetch.js');
    const foreign = Object.assign(async () => { throw new Error('refused by the guard'); }, { __patchstackGuarded: true });
    globalThis.fetch = foreign as unknown as typeof fetch;
    try {
      const response = await loaded.serviceFetch(`${ENDPOINT.replace('/manifest', '/token')}`, { method: 'POST' });
      expect(await response.json()).toMatchObject({ access_token: 'build-token' });
    } finally {
      globalThis.fetch = outer;
      release = () => {};
    }
  });
});
