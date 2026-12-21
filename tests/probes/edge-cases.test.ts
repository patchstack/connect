import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { planProbes } from '../../src/probes/transform.js';
import { fixturesRoot } from './helpers.js';
import { runIn, unavailable, type Environment } from './environments.js';

// Function shapes that are easy to get wrong when inserting code at the top of a body: sloppy-mode
// `arguments` aliasing, default, rest and destructured parameters, generators, async functions and async
// generators, `new.target`, classes with derived constructors, `super`, accessors, private fields and
// static blocks, object methods, concise and nested arrows, directives, labels, hoisting, a parameter
// named `arguments`, and direct `eval`. Each environment must produce exactly what the same environment
// produces without instrumentation: with every probe dormant, with every probe active, and with a patch on
// every probe that gives its parameters the values they already have.
const fixture = join(fixturesRoot, 'edgecases');
const pkgDir = join(fixture, 'node_modules', 'edgecases');

function rules(returnProbes: boolean, patch = false): string {
  const out: unknown[] = [];
  for (const file of ['index.js', 'strict.mjs']) {
    const plan = planProbes(readFileSync(join(pkgDir, file), 'utf8'), { file: join(pkgDir, file) })!;
    for (const probe of plan.probes) {
      const target = { package: 'edgecases', file, function: probe.name };
      out.push({ id: `e${out.length}`, probe: target, check: { on: 'args', type: 'maxKeys', value: 1_000_000 }, action: 'log' });
      if (returnProbes) out.push({ id: `e${out.length}`, probe: target, check: { on: 'return', type: 'present' }, action: 'log' });
      // A patch that gives the first parameter the value it already has: every site that can take new
      // values assigns its parameters, and every other one reports that it cannot.
      if (patch) {
        out.push({ id: `e${out.length}`, probe: target, check: { on: 'args', type: 'present' }, action: 'patch', mode: 'block', patch: [{ op: 'set', at: 'arg:0', from: 'arg:0' }] });
      }
    }
  }
  return `export const RULES = ${JSON.stringify(out)};\n`;
}

const parse = (text: string) => {
  const { active, patched, ...rest } = JSON.parse(text.trim().split('\n').pop()!);
  return { active, patched, rest };
};

// The CommonJS run requires the ESM file of the package, which needs require(esm).
const environments: Environment[] = ['node-esm', 'node-hook', 'esbuild', 'vite', 'webpack'];
if ((process.features as { require_module?: boolean }).require_module) environments.unshift('node-cjs');

describe('edge-case correctness under dormant probes', () => {
  for (const env of environments) {
    const skip = unavailable(env);
    it.skipIf(skip !== null)(`${env}: identical output dormant, all active, and with return probes${skip ? ` (skipped: ${skip})` : ''}`, async () => {
      // Rolldown refuses a parameter named `arguments` with or without probes, so Vite runs without it.
      const files = env === 'vite' ? { 'node_modules/edgecases/params-named-arguments.js': "module.exports = 'param-named-arguments';" } : {};
      const base = { fixture, entry: 'driver.mjs', files };
      const baseline = parse(await runIn(env, { ...base, baseline: true }));
      const dormant = parse(await runIn(env, base));
      const active = parse(await runIn(env, { ...base, files: { ...files, 'rules.mjs': rules(false) } }));
      const withReturn = parse(await runIn(env, { ...base, returnProbes: true, files: { ...files, 'rules.mjs': rules(true) } }));
      const patched = parse(await runIn(env, { ...base, files: { ...files, 'rules.mjs': rules(false, true) } }));
      // Block-only sites, the default outside the patch set: the same behaviour, and a patch rule takes no effect.
      const blockOnly = parse(await runIn(env, { ...base, patchSites: false, files: { ...files, 'rules.mjs': rules(false, true) } }));
      expect(blockOnly.rest).toEqual(baseline.rest);
      expect([blockOnly.active, blockOnly.patched]).toEqual([true, false]);
      expect(dormant.rest).toEqual(baseline.rest);
      expect(active.rest).toEqual(baseline.rest);
      expect(withReturn.rest).toEqual(baseline.rest);
      expect(patched.rest).toEqual(baseline.rest);
      expect([dormant.active, active.active, withReturn.active, patched.active]).toEqual([false, true, true, true]);
      expect([active.patched, patched.patched]).toEqual([false, true]);
    }, 120_000);
  }
});
