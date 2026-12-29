import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';
import { configureProbes, probeStatus } from '../../src/protect/probes/runtime.js';
import { endStartupProbes, startProbeRules } from '../../src/protect/probes/link.js';
import { resetProbeGlobals } from './helpers.js';

// The probe rules a guard applies as its module loads end wherever its protection finds probes switched
// off: by the environment, read again as the protection is built, or by the rules it gets.

const configurationRule = (id: string, name: string) => ({
  id, kind: 'probe', probe: { package: name, function: 'exports.build' }, check: { on: 'arg:0', type: 'regex', value: '/^x/' },
  action: 'configuration',
});
const startupRules = () => (probeStatus()?.rules ?? []).map((r: { id: string }) => r.id);

describe('startup probe rules and the off switch', () => {
  beforeEach(() => {
    resetProbeGlobals();
    configureProbes({ report: () => {} });
  });
  afterEach(() => {
    endStartupProbes();
    vi.unstubAllEnvs();
  });

  it('end as the protection is built where PATCHSTACK_PROBES was set off after the guard loaded, before its rules arrive', async () => {
    expect(startProbeRules({ firewall: [], probes: [configurationRule('S1', 'envlib')] })).toBe(true);
    expect(startupRules()).toEqual(['S1']);
    // The entry loads its `.env` after the guard's module: the setting is there by the time it is built.
    vi.stubEnv('PATCHSTACK_PROBES', 'off');
    let answer: (r: Response) => void = () => {};
    const ruleFetchImpl = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const building = createProtection({ siteUuid: '11111111-2222-4333-8444-555555555555', pulseRulesUrl: 'https://rules.example.test/p', ruleFetchImpl, cacheDir: false, mode: 'block', onError: () => {} } as any);
    // The rules source has not answered yet.
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    expect(startupRules()).toEqual([]);
    answer(new Response(null, { status: 503 }));
    await (await building).stop();
  });

  it('end where the first rules withdraw every probe rule and no instrumented code has loaded yet', async () => {
    expect(startProbeRules({ firewall: [], probes: [configurationRule('S3', 'withdrawnlib')] })).toBe(true);
    const protection: any = await createProtection({ rules: { firewall: [], probes: [] }, mode: 'block' });
    expect(startupRules()).toEqual([]);
    await protection.stop();
  });

  it('stay on where the first rules hold probe rules for code not loaded yet, until the protection links', async () => {
    expect(startProbeRules({ firewall: [], probes: [configurationRule('S4', 'heldlib')] })).toBe(true);
    const protection: any = await createProtection({ rules: { firewall: [], probes: [configurationRule('S4', 'heldlib')] }, mode: 'block' });
    expect(startupRules()).toEqual(['S4']);
    await protection.stop();
  });
});
