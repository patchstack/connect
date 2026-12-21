import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixturesRoot, instrumentTree, scratchDir } from './helpers.js';
import { ENVIRONMENTS, runIn, unavailable } from './environments.js';

// Eight Next.js advisories, on reduced stand-ins for the `next` files their fixes change (see the
// fixture README), instrumented with the Next.js profile in every Node environment. As for the npm
// advisory cases: dormant changes nothing and the unsafe inputs show the problem; with the rule on, the
// input the fix rejects is blocked and benign input passes; switched off, behaviour is back.
const root = join(fixturesRoot, 'nextjs-advisories');
const APPS = ['next-15.5.6', 'next-15.2.2', 'next-14.2.14'];
const driver = readFileSync(join(fixturesRoot, 'advisories', 'driver.mjs'), 'utf8');
const include = ['profile:nextjs'];
// The Next.js Node server does not run on edge runtimes.
const environments = ENVIRONMENTS.filter((env) => env !== 'edge');

type Observation = { result?: unknown; error?: string; blocked?: string; polluted: string[] };
type Phase = Record<string, { benign: Observation[]; unsafe: Observation[]; shows?: boolean[] }>;
interface Run { dormant: Phase; active: Phase; after: Phase; resolved: Record<string, number>; pending: string[]; rejected: unknown[]; unsupported: unknown[] }
const parse = (text: string): Run => JSON.parse(text.trim().split('\n').pop()!);

const esmSkip = unavailable('node-esm');

describe.skipIf(esmSkip !== null)(esmSkip ? `Next.js advisory cases (skipped: ${esmSkip})` : 'Next.js advisory cases', () => {
  it('instrument only the profile\'s files', () => {
    const { dir, remove } = scratchDir('nextjs-profile');
    try {
      const { ids } = instrumentTree(join(root, 'next-15.5.6'), join(dir, 'app'), { include });
      expect(ids.some((id) => id.includes(':dist/server/image-optimizer.js:'))).toBe(true);
      expect(ids.some((id) => id.includes(':dist/compiled/next-server/app-page.runtime.prod.js:'))).toBe(true);
      expect(ids.filter((id) => id.includes(':dist/build/'))).toEqual([]);
    } finally {
      remove();
    }
  });

  for (const app of APPS) {
    describe(app, () => {
      const options = { fixture: join(root, app), entry: 'driver.mjs', files: { 'driver.mjs': driver }, include };
      let baseline: Run;

      beforeAll(async () => {
        baseline = parse(await runIn('node-esm', { ...options, baseline: true }));
      }, 120_000);

      it('reproduce the problem without probes', () => {
        for (const [ghsa, phase] of Object.entries(baseline.dormant)) {
          expect({ ghsa, shows: phase.shows }).toEqual({ ghsa, shows: phase.shows!.map(() => true) });
        }
      });

      for (const env of environments) {
        const skip = unavailable(env);
        it.skipIf(skip !== null)(`${env}: dormant changes nothing, active blocks only the unsafe input, off restores${skip ? ` (skipped: ${skip})` : ''}`, async () => {
          const run = parse(await runIn(env, options));
          expect(run.rejected).toEqual([]);
          expect(run.unsupported).toEqual([]);
          expect(run.pending).toEqual([]);
          for (const ghsa of Object.keys(baseline.dormant)) {
            const base = baseline.dormant[ghsa]!;
            expect({ ghsa, probes: run.resolved[ghsa]! > 0 }).toEqual({ ghsa, probes: true });
            expect({ ghsa, dormant: run.dormant[ghsa] }).toEqual({ ghsa, dormant: base });
            expect({ ghsa, benign: run.active[ghsa]!.benign }).toEqual({ ghsa, benign: base.benign });
            expect({ ghsa, unsafe: run.active[ghsa]!.unsafe }).toEqual({ ghsa, unsafe: base.unsafe.map(() => ({ blocked: ghsa, polluted: [] })) });
            expect({ ghsa, after: run.after[ghsa] }).toEqual({ ghsa, after: { benign: base.benign, unsafe: base.unsafe } });
          }
        }, 180_000);
      }
    });
  }
});
