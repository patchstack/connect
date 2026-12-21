import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { hostInSet, hostList, mergeSite, normalizeHost, platformHosts, siteFieldProblem, siteValues, MAX_SITE_HOSTS } from '../../src/protect/probes/site.js';
import { normalizeBundle } from '../../src/protect/rules/source.js';
import { createProtection } from '../../src/protect/runtime.js';
import { transformProbes } from '../../src/probes/transform.js';
import { deactivateProbeRules, probeStatus } from '../../src/protect/probes/runtime.js';
import { withPatchstackProbes } from '../../src/probes/webpack.js';
import { resetProbeGlobals } from './helpers.js';

describe('site hostnames', () => {
  it('normalise a hostname, an origin or a URL to its host', () => {
    expect(normalizeHost('Site.Test')).toBe('site.test');
    expect(normalizeHost('https://user@site.test:8443/path?q')).toBe('site.test');
    expect(normalizeHost('site.test.')).toBe('site.test');
    expect(normalizeHost('*.site.test')).toBe('*.site.test');
    expect(normalizeHost('[::1]:3000')).toBe('[::1]');
    for (const bad of ['', '*.test', 'a b', 'site..test', '*', 'a@site.test', 'site.test\\x', '[::1]other.test', 42, null]) expect(normalizeHost(bad as never)).toBeNull();
    // A URL's host as URL parsing reads it: a backslash ends the authority, so this is other.test.
    expect(normalizeHost('https://other.test\\@site.test/')).toBe('other.test');
  });

  it('match exactly, or under a *. pattern, never a lookalike suffix', () => {
    const set = hostList(['site.test', '*.app.test']);
    expect(hostInSet('SITE.test:443', set)).toBe(true);
    expect(hostInSet('www.app.test', set)).toBe(true);
    expect(hostInSet('app.test', set)).toBe(false);
    expect(hostInSet('site.test.other.test', set)).toBe(false);
    expect(hostInSet('othersite.test', set)).toBe(false);
  });

  it('read a comma-separated list or an array, deduplicated and bounded', () => {
    expect(hostList('a.test, B.test,a.test,,')).toEqual(['a.test', 'b.test']);
    expect(hostList(Array.from({ length: 200 }, (_, i) => `h${i}.test`))).toHaveLength(MAX_SITE_HOSTS);
    expect(hostList(undefined)).toEqual([]);
  });

  it('keep named scalar values, and leave out hosts and anything else', () => {
    expect(siteValues({ jwt_audience: 'api', depth: 8, list: ['a', 1], hosts: ['x'], 'bad name': 1, nested: { a: 1 } })).toEqual({ jwt_audience: 'api', depth: 8, list: ['a', 1] });
  });

  it('accept only hosts and values in the delivered field', () => {
    expect(siteFieldProblem({ hosts: ['site.test'], values: { a: 1 } })).toBeNull();
    expect(siteFieldProblem({ hosts: ['site.test'], other: 1 })).toMatch(/other/);
    expect(siteFieldProblem([])).not.toBeNull();
  });

  it('read the platform\'s own hostnames, and Netlify\'s only on Netlify', () => {
    expect(platformHosts({
      VERCEL_URL: 'app-abc.vercel.app',
      VERCEL_PROJECT_PRODUCTION_URL: 'site.test',
      URL: 'https://netlify-like.test',
      RENDER_EXTERNAL_URL: 'https://app.onrender.com',
      RAILWAY_PUBLIC_DOMAIN: 'app.up.railway.app',
      FLY_APP_NAME: 'app',
      CF_PAGES_URL: 'https://abc.app.pages.dev',
      PATCHSTACK_NEXT_ALLOWED_ORIGINS: 'site.test,*.site.test',
    })).toEqual([
      ['vercel', ['app-abc.vercel.app', 'site.test']],
      ['render', ['app.onrender.com']],
      ['railway', ['app.up.railway.app']],
      ['cloudflare', ['abc.app.pages.dev']],
      ['nextjs', ['site.test', '*.site.test']],
      ['fly', ['app.fly.dev']],
    ]);
    expect(platformHosts({ NETLIFY: 'true', URL: 'https://site.test', DEPLOY_PRIME_URL: 'https://main--site.netlify.app' })).toEqual([['netlify', ['site.test', 'main--site.netlify.app']]]);
    expect(platformHosts({})).toEqual([]);
  });

  it('merge the sources, local values over the bundle\'s, and say which gave something', () => {
    const site = mergeSite({ bundle: { hosts: ['site.test'], values: { a: 1, b: 2 } }, platform: [['vercel', ['site.test', 'x.vercel.app']]], local: { hosts: [], values: { b: 3 } } });
    expect(site.hosts).toEqual(['site.test', 'x.vercel.app']);
    expect({ ...site.values }).toEqual({ a: 1, b: 3 });
    expect(site.sources).toEqual(['bundle', 'vercel', 'values:bundle', 'values:local']);
    expect(mergeSite({}).sources).toEqual([]);
  });
});

describe('the site field in a rules bundle', () => {
  it('kept for a guard with probes, when it reads as a site; dropped otherwise', () => {
    const site = { hosts: ['site.test'], values: { a: 1 } };
    expect(normalizeBundle({ firewall: [], experimental_probes: [], experimental_site: site }, { probes: true }).experimental_site).toEqual(site);
    expect(normalizeBundle({ firewall: [], experimental_probes: [], experimental_site: site }, {}).experimental_site).toBeUndefined();
    expect(normalizeBundle({ firewall: [], experimental_probes: [], experimental_site: { hosts: 'x', more: 1 } }, { probes: true }).experimental_site).toBeUndefined();
  });
});

describe('the Next.js config wrapper', () => {
  it('passes the Server Action allowed origins on to the server', () => {
    const config = withPatchstackProbes({ serverActions: { allowedOrigins: ['site.test', '*.site.test'] }, env: { A: '1' } } as never) as any;
    expect(config.env).toEqual({ A: '1', PATCHSTACK_NEXT_ALLOWED_ORIGINS: 'site.test,*.site.test' });
    expect((withPatchstackProbes({ experimental: { serverActions: { allowedOrigins: ['a.test'] } } } as never) as any).env).toEqual({ PATCHSTACK_NEXT_ALLOWED_ORIGINS: 'a.test' });
    expect((withPatchstackProbes({} as never) as any).env).toBeUndefined();
  });
});

describe('a protection\'s site', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
  });

  it('merges the delivered, platform and local hostnames, reports their sources, and never takes a request\'s', async () => {
    // Instrumented code, so the coverage header is sent.
    const dir = '/app/node_modules/site-lib';
    const code = transformProbes(`exports.go = function go(h) { return h; };`, { file: `${dir}/index.js`, package: { name: 'site-lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!.code;
    const mod = { exports: {} as any };
    runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);

    const cacheDir = mkdtempSync(join(tmpdir(), 'ps-probes-site-'));
    writeFileSync(join(cacheDir, '.patchstackrc.json'), JSON.stringify({ site: { hosts: ['rc.site.test'], values: { depth: 4 } } }));
    const bundle = { firewall: [], whitelists: [], whitelist_keys: {}, experimental_probes: [], experimental_site: { hosts: ['site.test'] } };
    const headers: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      if (String(url).endsWith('/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
      headers.push(init.headers);
      return new Response(JSON.stringify(bundle), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubEnv('PATCHSTACK_SITE_HOSTS', 'env.site.test');
    vi.stubEnv('VERCEL_URL', 'app-abc.vercel.app');
    try {
      const protection = await createProtection({
        siteUuid: '11111111-2222-4333-8444-555555555555',
        pulseAuth: 'the-secret-987',
        pulseRulesUrl: 'https://x.test/monitor/pulse',
        ruleFetchImpl: fetchImpl,
        fetchImpl,
        reportDetections: false,
        cacheDir,
        cwd: cacheDir,
        mode: 'block',
        refreshMs: 3_600_000,
        probes: true,
        siteHosts: ['option.site.test'],
      } as never);
      // The first fetch already says what the guard knows of the site; the bundle's joins once applied.
      expect(headers[0]!['X-Patchstack-Probe-Coverage']).toMatch(/;site=vercel\+local\+values:local$/);
      expect(probeStatus()!.site).toEqual({
        hosts: ['site.test', 'app-abc.vercel.app', 'option.site.test', 'env.site.test', 'rc.site.test'],
        sources: ['bundle', 'vercel', 'local', 'values:local'],
      });
      await protection.refresh!();
      expect(headers[1]!['X-Patchstack-Probe-Coverage']).toMatch(/;site=bundle\+vercel\+local\+values:local$/);
      await protection.stop!();
    } finally {
      vi.unstubAllEnvs();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('compares with the request\'s own Host, and with the forwarded one only behind a trusted proxy', async () => {
    const dir = '/app/node_modules/host-lib';
    const code = transformProbes(`exports.link = function link(h) { return h; };`, { file: `${dir}/index.js`, package: { name: 'host-lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!.code;
    const mod = { exports: {} as any };
    runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);
    const rule = { id: 'H', kind: 'probe', probe: { package: 'host-lib', function: 'exports.link' }, check: { on: 'arg:0', type: 'notEquals', ref: '$request.host' }, action: 'block', mode: 'block' };
    const rules = { firewall: [], experimental_probes: [rule] };
    const call = (protection: any, host: string) =>
      protection.fetch(async () => new Response(String(mod.exports.link(host))))(new Request('https://app.test/', { headers: { 'x-forwarded-host': 'site.test' } }));

    const direct = await createProtection({ rules, mode: 'block', probes: true });
    expect((await call(direct, 'app.test')).status).toBe(200);
    expect((await call(direct, 'site.test')).status).toBe(403);
    await direct.stop();

    // A forwarded host counts only from a peer the policy trusts.
    const policy = { trustedProxy: { peers: ['10.0.0.1'] } };
    const proxied = await createProtection({ rules, mode: 'block', probes: true, ...policy, peerAddress: () => '10.0.0.1' } as never);
    expect((await call(proxied, 'site.test')).status).toBe(200);
    expect((await call(proxied, 'app.test')).status).toBe(403);
    await proxied.stop();
    const direct2 = await createProtection({ rules, mode: 'block', probes: true, ...policy, peerAddress: () => '203.0.113.9' } as never);
    expect((await call(direct2, 'app.test')).status).toBe(200);
    expect((await call(direct2, 'site.test')).status).toBe(403);
    await direct2.stop();
    // A Node request whose Express app trusts that peer as its proxy gives the forwarded host too.
    const node = await createProtection({ rules, mode: 'block', probes: true });
    const req = (peer: string) => ({ method: 'GET', url: '/', socket: { remoteAddress: peer }, headers: { host: 'internal:3000', 'x-forwarded-host': 'site.test' }, app: { get: (key: string) => (key === 'trust proxy fn' ? (addr: string) => addr === '10.0.0.1' : undefined) } });
    expect(node.probeRequest!(req('10.0.0.1') as never, () => mod.exports.link('site.test'), {} as never)).toBe('site.test');
    expect(node.probeRequest!(req('10.0.0.1') as never, () => mod.exports.link('internal:3000'), { headersSent: false, writeHead() {}, setHeader() {}, end() {}, on() {} } as never)).toBeUndefined();
    await node.stop();
  });
});

