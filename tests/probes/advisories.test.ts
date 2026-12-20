import { describe, it, expect, beforeAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixturesRoot, repoRoot } from './helpers.js';
import { ENVIRONMENTS, runIn, unavailable } from './environments.js';
import { ADVISORY_PACKAGES } from '../../src/probes/advisory-packages.js';
// @ts-expect-error a script without types
import { compactCheck } from '../../scripts/emit-probe-coverage.mjs';

// Each case is a published npm advisory: a fixture package that reimplements the affected function in a
// simplified form, in the file and function the advisory names, and a probe rule derived from what the
// upstream fix rejects. In every environment:
//   - with probes dormant, every input behaves exactly as in the same app built without instrumentation,
//     and the unsafe inputs show the problem the advisory describes;
//   - with the rule switched on (no reload), the input the fix rejects is blocked and benign input passes;
//   - with the rule switched off again, behaviour is back to the dormant run.
const fixture = join(fixturesRoot, 'advisories');
const caseFiles = readdirSync(join(fixture, 'cases')).filter((f) => f.startsWith('GHSA-'));

type Observation = { result?: unknown; error?: string; blocked?: string; polluted: string[] };
type Phase = Record<string, { benign: Observation[]; unsafe: Observation[]; shows?: boolean[] }>;
interface Run { dormant: Phase; active: Phase; after: Phase; resolved: Record<string, number>; pending: string[]; rejected: unknown[]; unsupported: unknown[] }

const parse = (text: string): Run => JSON.parse(text.trim().split('\n').pop()!);

// PROBE_CASES=GHSA-a,GHSA-b runs only those cases, for working on a few at a time.
const only = process.env.PROBE_CASES?.split(',').filter(Boolean);
const files = only
  ? {
      'cases/index.mjs':
        only.map((id, i) => `import c${i} from './${id}.mjs';`).join('\n') + `\nexport const CASES = [${only.map((_, i) => `c${i}`).join(', ')}];\n`,
    }
  : {};
const options = { fixture, entry: 'driver.mjs', files };

let baseline: Run;

// The baseline runs as plain ES modules, which some fixtures need module syntax detection for.
const esmSkip = unavailable('node-esm');

describe.skipIf(esmSkip !== null)(esmSkip ? `advisory cases (skipped: ${esmSkip})` : 'advisory cases', () => {
  beforeAll(async () => {
    baseline = parse(await runIn('node-esm', { ...options, baseline: true }));
  }, 120_000);

  it.skipIf(only !== undefined)('lists every case in cases/index.mjs and the coverage table', () => {
    const index = readFileSync(join(fixture, 'cases', 'index.mjs'), 'utf8');
    for (const file of caseFiles) expect(index).toContain(`'./${file}'`);
    const output = execFileSync(process.execPath, ['scripts/emit-probe-coverage.mjs', '--check'], { cwd: repoRoot, encoding: 'utf8' });
    expect(output).toContain(`${caseFiles.length} cases`);
  });

  it('cover only packages that edge targets instrument by default', () => {
    for (const file of caseFiles) {
      const name = /^\s*package: '([^']+)'/m.exec(readFileSync(join(fixture, 'cases', file), 'utf8'))![1]!;
      expect({ file, listed: ADVISORY_PACKAGES.includes(name) }).toEqual({ file, listed: true });
    }
  });

  it('print checks in the coverage table without changing a pattern', () => {
    const check = { all: [{ on: 'arg:0', type: 'regex', value: '/\\s{16,}/' }, { on: 'arg:1', type: 'oneOf', value: ['a,b', 'c:d'] }] };
    expect(compactCheck(check)).toBe('{all: [{on: "arg:0", type: "regex", value: "/\\\\s{16,}/"}, {on: "arg:1", type: "oneOf", value: ["a,b", "c:d"]}]}');
  });

  it('reproduce the problem without probes', () => {
    for (const [ghsa, phase] of Object.entries(baseline.dormant)) {
      expect({ ghsa, shows: phase.shows }).toEqual({ ghsa, shows: phase.shows!.map(() => true) });
    }
  });

  for (const env of ENVIRONMENTS) {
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
