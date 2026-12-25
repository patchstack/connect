import { describe, it, expect, beforeAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixturesRoot } from './helpers.js';
import { ENVIRONMENTS, runIn, unavailable } from './environments.js';

// Synthetic packages in the layouts published packages use (a UMD file built inside a factory function,
// classes with symbol-keyed methods, ES module packages with CommonJS builds behind export conditions,
// bundled builds in folders with their own package.json, helpers nested in the exported function, one IIFE
// around a library), each with a probe rule that uses a different part of the check language. In every
// environment:
//   - with probes dormant, every input behaves exactly as in the same app built without instrumentation,
//     and the unsafe inputs show the problem the case describes;
//   - with the rule switched on (no reload), the unsafe input is blocked and benign input passes;
//   - with the rule switched off again, behaviour is back to the dormant run.
const fixture = join(fixturesRoot, 'synthetic');
const caseFiles = readdirSync(join(fixture, 'cases')).filter((f) => f !== 'index.mjs');
const packages = [...new Set(caseFiles.map((file) => /^\s*package: '([^']+)'/m.exec(readFileSync(join(fixture, 'cases', file), 'utf8'))![1]!))];

type Observation = { result?: unknown; error?: string; blocked?: string; polluted: string[] };
type Phase = Record<string, { benign: Observation[]; unsafe: Observation[]; shows?: boolean[] }>;
interface Run { dormant: Phase; active: Phase; after: Phase; resolved: Record<string, number>; pending: string[]; rejected: unknown[]; unsupported: unknown[] }

const parse = (text: string): Run => JSON.parse(text.trim().split('\n').pop()!);

// PROBE_CASES=a,b runs only those cases, for working on a few at a time.
const only = process.env.PROBE_CASES?.split(',').filter(Boolean);
const files = only
  ? {
      'cases/index.mjs':
        only.map((name, i) => `import c${i} from './${name}.mjs';`).join('\n') + `\nexport const CASES = [${only.map((_, i) => `c${i}`).join(', ')}];\n`,
    }
  : {};
const options = { fixture, entry: 'driver.mjs', files };
// Edge targets instrument a curated default set; the synthetic packages are named instead.
const optionsFor = (env: string) => (env === 'edge' ? { ...options, include: packages } : options);

let baseline: Run;

// The baseline runs as plain ES modules, which some fixtures need module syntax detection for.
const esmSkip = unavailable('node-esm');

describe.skipIf(esmSkip !== null)(esmSkip ? `synthetic package cases (skipped: ${esmSkip})` : 'synthetic package cases', () => {
  beforeAll(async () => {
    baseline = parse(await runIn('node-esm', { ...options, baseline: true }));
  }, 120_000);

  it.skipIf(only !== undefined)('lists every case in cases/index.mjs', () => {
    const index = readFileSync(join(fixture, 'cases', 'index.mjs'), 'utf8');
    for (const file of caseFiles) expect(index).toContain(`'./${file}'`);
    expect(Object.keys(baseline.dormant)).toHaveLength(caseFiles.length);
  });

  it('reproduce the problem without probes', () => {
    for (const [id, phase] of Object.entries(baseline.dormant)) {
      expect({ id, shows: phase.shows }).toEqual({ id, shows: phase.shows!.map(() => true) });
    }
  });

  for (const env of ENVIRONMENTS) {
    const skip = unavailable(env);
    it.skipIf(skip !== null)(`${env}: dormant changes nothing, active blocks only the unsafe input, off restores${skip ? ` (skipped: ${skip})` : ''}`, async () => {
      const run = parse(await runIn(env, optionsFor(env)));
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
