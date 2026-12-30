import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixturesRoot, instrumentTree, scratchDir } from './helpers.js';
import { ENVIRONMENTS, runIn, unavailable } from './environments.js';

// A reduced stand-in for `next` (see the fixture README), instrumented with the Next.js profile in every
// Node environment. As for the synthetic package cases: dormant changes nothing and the unsafe inputs show
// the problem; with the rule on, the unsafe input is blocked and benign input passes; switched off,
// behaviour is back.
const fixture = join(fixturesRoot, 'synthetic-next');
const driver = readFileSync(join(fixturesRoot, 'synthetic', 'driver.mjs'), 'utf8');
const include = ['profile:nextjs'];
// The Next.js Node server does not run on edge runtimes.
const environments = ENVIRONMENTS.filter((env) => env !== 'edge');

type Observation = { result?: unknown; error?: string; blocked?: string; polluted: string[] };
type Phase = Record<string, { benign: Observation[]; unsafe: Observation[]; shows?: boolean[] }>;
interface Run { dormant: Phase; active: Phase; after: Phase; resolved: Record<string, number>; pending: string[]; rejected: unknown[]; unsupported: unknown[] }
const parse = (text: string): Run => JSON.parse(text.trim().split('\n').pop()!);

const esmSkip = unavailable('node-esm');

describe.skipIf(esmSkip !== null)(esmSkip ? `Next.js profile cases (skipped: ${esmSkip})` : 'Next.js profile cases', () => {
  const options = { fixture, entry: 'driver.mjs', files: { 'driver.mjs': driver }, include };
  let baseline: Run;

  beforeAll(async () => {
    baseline = parse(await runIn('node-esm', { ...options, baseline: true }));
  }, 120_000);

  it("instrument only the profile's files", () => {
    const { dir, remove } = scratchDir('nextjs-profile');
    try {
      const { ids } = instrumentTree(fixture, join(dir, 'app'), { include });
      expect(ids.some((id) => id.includes(':dist/server/lib/edge-link/pick-origin.js:'))).toBe(true);
      expect(ids.some((id) => id.includes(':dist/compiled/next-server/form-state.runtime.prod.js:'))).toBe(true);
      expect(ids.filter((id) => id.includes(':dist/build/'))).toEqual([]);
    } finally {
      remove();
    }
  });

  it('reproduce the problem without probes', () => {
    expect(Object.keys(baseline.dormant)).toHaveLength(2);
    for (const [id, phase] of Object.entries(baseline.dormant)) {
      expect({ id, shows: phase.shows }).toEqual({ id, shows: phase.shows!.map(() => true) });
    }
  });

  for (const env of environments) {
    const skip = unavailable(env);
    it.skipIf(skip !== null)(`${env}: dormant changes nothing, active blocks only the unsafe input, off restores${skip ? ` (skipped: ${skip})` : ''}`, async () => {
      const run = parse(await runIn(env, options));
      expect(run.rejected).toEqual([]);
      expect(run.unsupported).toEqual([]);
      expect(run.pending).toEqual([]);
      for (const id of Object.keys(baseline.dormant)) {
        const base = baseline.dormant[id]!;
        expect({ id, probes: run.resolved[id]! > 0 }).toEqual({ id, probes: true });
        expect({ id, dormant: run.dormant[id] }).toEqual({ id, dormant: base });
        expect({ id, benign: run.active[id]!.benign }).toEqual({ id, benign: base.benign });
        expect({ id, unsafe: run.active[id]!.unsafe }).toEqual({ id, unsafe: base.unsafe.map(() => ({ blocked: id, polluted: [] })) });
        expect({ id, after: run.after[id] }).toEqual({ id, after: { benign: base.benign, unsafe: base.unsafe } });
      }
    }, 180_000);
  }
});
