import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { endStartupProbes } from '../../src/protect/probes/link.js';
import { loadProbeRuleValidator, loadProbeRuntime } from '../../src/protect/probes/load.js';
import { heldProbeRules } from '../../src/protect/rules/source.js';
import { PROBE_CONTRACT_VERSION } from '../../src/protect/probes/probe-version.js';
import { readEnvelopeNow, sourceIdentity, sourceIdentitySync } from '../../src/protect/rules/store.js';
import { startGuardProbeRules } from '../../src/protect/rules/startup.js';

// What a generated guard applies as its module loads is what its protection falls back to with the rules
// source out of reach: the cache fetched for this same source, the newest probe state the guard accepted
// over it, else the bundled rules. Read now, with the store's own envelope code.

const SITE = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';

const patchRule = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'probe',
  probe: { package: 'startlib', function: 'exports.build' },
  check: { on: 'arg:0', type: 'regex', value: '/^x/' },
  action: 'patch',
  mode: 'block',
  patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'upper' }] }],
  ...extra,
});

const dirs: string[] = [];
const cacheWith = (envelope: unknown) => {
  const dir = mkdtempSync(join(tmpdir(), 'ps-startup-'));
  dirs.push(dir);
  if (envelope !== undefined) writeFileSync(join(dir, 'patchstack-rules.json'), JSON.stringify(envelope));
  return dir;
};
const envelope = (source: string | null, bundle: unknown, probeState?: unknown) => ({
  bundle, etag: '"E1"', variant: null, fetchedAt: 1_700_000_000_000, buildId: null, matchedBuildId: null,
  ...(source === null ? {} : { source }), ...(probeState ? { probeState } : {}),
});
const cached = (...probes: unknown[]) => ({ firewall: [], whitelists: [], whitelist_keys: {}, probes });

beforeAll(async () => {
  await loadProbeRuleValidator();
});

afterEach(() => {
  endStartupProbes();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('the source identity, computed now', () => {
  it('is the identity the store stamps, for a site and for a token', async () => {
    for (const options of [
      { siteUuid: SITE },
      { siteUuid: ` ${SITE.toUpperCase()} `, pulseRulesUrl: 'https://x.test/rules' },
      { token: 'a-token-long-enough-to-be-used-123456' },
      { token: 'a-token-long-enough-to-be-used-123456', baseUrl: 'https://api.test' },
      {},
    ]) {
      expect(sourceIdentitySync(options)).toBe(await sourceIdentity(options));
    }
  });
});

describe('readEnvelopeNow', () => {
  it('reads the envelope fetched for this source only', () => {
    const bundle = cached(patchRule('C1'));
    expect(readEnvelopeNow({ siteUuid: SITE, cacheDir: cacheWith(envelope(`site:${SITE}@`, bundle)) })?.bundle).toEqual(bundle);
    expect(readEnvelopeNow({ siteUuid: SITE, cacheDir: cacheWith(envelope(`site:${OTHER}@`, bundle)) })).toBeNull();
    expect(readEnvelopeNow({ siteUuid: SITE, cacheDir: cacheWith(envelope(`site:${SITE}@https://elsewhere.test`, bundle)) })).toBeNull();
    // Written before envelopes carried their source, or a bare bundle: no source, so no cache.
    expect(readEnvelopeNow({ siteUuid: SITE, cacheDir: cacheWith(envelope(null, bundle)) })).toBeNull();
    expect(readEnvelopeNow({ siteUuid: SITE, cacheDir: cacheWith(bundle) })).toBeNull();
    // No configured source, or no cache directory: nothing to read.
    expect(readEnvelopeNow({ cacheDir: cacheWith(envelope(`site:${SITE}@`, bundle)) })).toBeNull();
    expect(readEnvelopeNow({ siteUuid: SITE })).toBeNull();
    expect(readEnvelopeNow({ siteUuid: SITE, cacheDir: cacheWith(undefined) })).toBeNull();
  });

  it('reads a token source by its digest, never the token', async () => {
    const token = 'a-token-long-enough-to-be-used-123456';
    const source = await sourceIdentity({ token });
    expect(source).not.toContain(token);
    const bundle = cached(patchRule('T1'));
    expect(readEnvelopeNow({ token, cacheDir: cacheWith(envelope(source, bundle)) })?.bundle).toEqual(bundle);
    expect(readEnvelopeNow({ token: `${token}x`, cacheDir: cacheWith(envelope(source, bundle)) })).toBeNull();
  });

  it('never throws on a file it cannot use', () => {
    const dir = cacheWith(undefined);
    writeFileSync(join(dir, 'patchstack-rules.json'), '{ not json');
    expect(readEnvelopeNow({ siteUuid: SITE, cacheDir: dir })).toBeNull();
  });
});

describe('heldProbeRules', () => {
  const site = { hosts: ['app.example'], values: { tenant: 'acme' } };

  it('holds the cached probe rules of this source, with their site', () => {
    const dir = cacheWith(envelope(`site:${SITE}@`, { ...cached(patchRule('C1')), site }));
    const held = heldProbeRules({ siteUuid: SITE, cacheDir: dir, rules: cached(patchRule('F1')) });
    expect(held?.probes?.map((r: { id: string }) => r.id)).toEqual(['C1']);
    expect(held?.probes?.[0].mode).toBe('block');
    expect(held?.site).toEqual(site);
    // Only what probe rules need is read.
    expect(held?.firewall).toEqual([]);
  });

  it('applies the newest probe state kept beside the rules: probes_off holds over them', () => {
    const dir = cacheWith(envelope(`site:${SITE}@`, cached(patchRule('C1')), { delivered: { probes_off: true }, at: 1_700_000_000_000 }));
    const held = heldProbeRules({ siteUuid: SITE, cacheDir: dir, rules: cached(patchRule('F1')) });
    expect(held?.probes_off).toBe(true);
    expect(held?.probes).toEqual([]);
  });

  it('applies the probe rules and site of a refused update kept beside the rules', () => {
    const delivered = { probes: [patchRule('R1')], site: { hosts: ['kept.example'] } };
    const dir = cacheWith(envelope(`site:${SITE}@`, cached(patchRule('C1')), { delivered, at: 1_700_000_000_000 }));
    const held = heldProbeRules({ siteUuid: SITE, cacheDir: dir });
    expect(held?.probes?.map((r: { id: string }) => r.id)).toEqual(['R1']);
    expect(held?.site).toEqual({ hosts: ['kept.example'] });
  });

  it('kept probe state holds over the bundled rules too, where nothing was fetched', () => {
    const dir = cacheWith({ bundle: null, source: `site:${SITE}@`, probeState: { delivered: { probes_off: true }, at: 1 } });
    const held = heldProbeRules({ siteUuid: SITE, cacheDir: dir, rules: cached(patchRule('F1')) });
    expect(held?.probes_off).toBe(true);
    expect(held?.probes).toEqual([]);
  });

  it('ignores a cache from another source and holds the bundled rules, their patch rules reporting', () => {
    const dir = cacheWith(envelope(`site:${OTHER}@`, cached(patchRule('C1')), { delivered: { probes_off: true }, at: 1 }));
    const held = heldProbeRules({ siteUuid: SITE, cacheDir: dir, rules: cached(patchRule('F1')) });
    expect(held?.probes_off).toBeUndefined();
    expect(held?.probes?.map((r: { id: string; mode: string }) => [r.id, r.mode])).toEqual([['F1', 'monitor']]);
  });

  it('holds the bundled rules as given where there is no live source, as the protection does', () => {
    const held = heldProbeRules({ rules: cached(patchRule('F1')), cacheDir: cacheWith(envelope(`site:${SITE}@`, cached(patchRule('C1')))) });
    expect(held?.probes?.map((r: { id: string; mode: string }) => [r.id, r.mode])).toEqual([['F1', 'block']]);
  });

  it('drops a probe rule that does not validate', () => {
    const dir = cacheWith(envelope(`site:${SITE}@`, cached(patchRule('C1'), { id: 'BAD', kind: 'probe', action: 'patch' })));
    expect(heldProbeRules({ siteUuid: SITE, cacheDir: dir })?.probes?.map((r: { id: string }) => r.id)).toEqual(['C1']);
  });
});

describe('startGuardProbeRules', () => {
  beforeAll(async () => {
    await loadProbeRuntime();
  });

  const active = async () => {
    const { probeStatus } = await import('../../src/protect/probes/api.js');
    return (probeStatus()?.rules ?? []).map((r: { id: string; mode: string }) => `${r.id}:${r.mode}`);
  };

  it('starts the cached probe rules of this source', async () => {
    const dir = cacheWith(envelope(`site:${SITE}@`, cached(patchRule('C1'))));
    expect(startGuardProbeRules({ siteUuid: SITE, cacheDir: dir, rules: cached(patchRule('F1')), mode: 'block' })).toBe(true);
    expect(await active()).toEqual(['C1:block']);
  });

  it('starts nothing after probes were switched off, offline', async () => {
    const dir = cacheWith(envelope(`site:${SITE}@`, cached(patchRule('C1')), { delivered: { probes_off: true }, at: 1 }));
    expect(startGuardProbeRules({ siteUuid: SITE, cacheDir: dir, rules: cached(patchRule('F1')), mode: 'block' })).toBe(false);
    expect(await active()).toEqual([]);
  });

  it('starts the bundled rules, reporting, where the cache is another source', async () => {
    const dir = cacheWith(envelope(`site:${OTHER}@`, cached(patchRule('C1'))));
    expect(startGuardProbeRules({ siteUuid: SITE, cacheDir: dir, rules: cached(patchRule('F1')), mode: 'block' })).toBe(true);
    expect(await active()).toEqual(['F1:monitor']);
  });

  it('never throws, whatever it is given', () => {
    for (const given of [undefined, null, 1, 'x', { cacheDir: 5 }, { siteUuid: 5, token: {} }]) {
      expect(() => startGuardProbeRules(given as never)).not.toThrow();
    }
  });

  it('PATCHSTACK_PROBES=off starts nothing', async () => {
    vi.stubEnv('PATCHSTACK_PROBES', 'off');
    const dir = cacheWith(envelope(`site:${SITE}@`, cached(patchRule('C1'))));
    expect(startGuardProbeRules({ siteUuid: SITE, cacheDir: dir, mode: 'block' })).toBe(false);
  });

  it('starts the cached probe rules once the validator loads, where a guard holds them before it has', async () => {
    // A guard of its own module graph (a second bundle), whose validator has not loaded: the runtime other
    // copies offer is hidden, so its held rules can only be read once its own import lands.
    const offered = Symbol.for(`@patchstack/connect.probeRuntime:${PROBE_CONTRACT_VERSION}`);
    const g = globalThis as any;
    const saved = Object.getOwnPropertyDescriptor(g, offered);
    vi.resetModules();
    const link = await import('../../src/protect/probes/link.js');
    const faults: unknown[] = [];
    link.onProbeLinkFault((error: unknown) => faults.push(error));
    try {
      delete g[offered];
      const fresh = await import('../../src/protect/rules/startup.js');
      const load = await import('../../src/protect/probes/load.js');
      const dir = cacheWith(envelope(`site:${SITE}@`, cached(patchRule('C2'))));
      expect(fresh.startGuardProbeRules({ siteUuid: SITE, cacheDir: dir, mode: 'block' })).toBe(true);
      expect(await active()).toEqual([]);
      await load.loadProbeRuleValidator();
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      if (saved) Object.defineProperty(g, offered, saved);
    }
    expect(await active()).toEqual(['C2:block']);
    expect(faults).toEqual([]);
    link.endStartupProbes();
  });
});
