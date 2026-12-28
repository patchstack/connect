import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { activateProbeRules, configureProbes, installProbeRuntime } from '../../src/protect/probes/runtime.js';
import { probeRuleLintProblems, probeTargetRelation } from '../../src/protect/probes/rules.js';
import { targetOverlapDocument } from '../../scripts/probe-target-overlap.mjs';
import { resetProbeGlobals } from './helpers.js';

type Target = { function?: string; fingerprint?: string };
type Relation = 'same' | 'disjoint' | 'overlap';
type Case = { name: string; a: Target; b: Target; expected: Relation };

/**
 * The agreement other implementations vendor beside rule-contract.json. Each case drives the runtime's
 * targeting and `probes lint`, which must give its expected answer, and so agree with each other.
 */
const fixture = JSON.parse(readFileSync(new URL('../../probe-target-overlap.json', import.meta.url), 'utf8'));
const cases: Case[] = fixture.cases;

/** Both orders of a case. */
const bothWays = (c: Case): Array<[Target, Target]> => [[c.a, c.b], [c.b, c.a]];

/** How the sets of functions two targets bind compare. */
function classify(boundA: Set<string>, boundB: Set<string>): Relation {
  const shared = [...boundA].filter((id) => boundB.has(id));
  if (shared.length === 0) return 'disjoint';
  if (shared.length === boundA.size && shared.length === boundB.size) return 'same';
  return 'overlap';
}

/**
 * What the runtime binds each target to, in a package holding one module per pairing of the case's names
 * (and one more) with its fingerprints (and one more): every kind of function the two targets can meet.
 */
function runtimeRelation(a: Target, b: Target): Relation {
  resetProbeGlobals();
  configureProbes({ report: () => {}, blockOutsideRequests: true });
  const runtime = installProbeRuntime()!;
  const names = [...new Set([a.function, b.function, 'unrelated'].filter((n): n is string => n !== undefined))];
  const fingerprints = [...new Set([a.fingerprint, b.fingerprint, 'ffffffff'].filter((f): f is string => f !== undefined))];
  let i = 0;
  for (const name of names) {
    for (const fingerprint of fingerprints) {
      const key = `tgtmod${String(i).padStart(4, '0')}`;
      runtime.r(key, 1, `tgt@1.0.0:m${i}.js:`, 0, [name], fingerprint);
      i++;
    }
  }
  const rule = (id: string, target: Target) => ({
    id, probe: { package: 'tgt', ...target }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'block', mode: 'block',
  });
  const result = activateProbeRules([rule('A', a), rule('B', b)]);
  const bound = (id: string) => new Set<string>(result.active.find((r: any) => r.id === id)?.probes ?? []);
  return classify(bound('A'), bound('B'));
}

/** What `probes lint` says of two patch rules on these targets, alike in everything else. */
function lintRelation(a: Target, b: Target): Relation {
  const patchRule = (id: string, target: Target) => ({
    id, probe: { package: 'tgt', versions: '<2', ...target }, action: 'patch', mode: 'block',
    check: { on: 'arg:0', type: 'regex', value: '/x/' }, patch: [{ op: 'clamp', at: 'arg:0', max: 3 }],
  });
  const first = patchRule('A', a);
  const second = patchRule('B', b);
  const errors = probeRuleLintProblems(second, { rules: [first, second] }).errors.filter((e) => /another patch rule/.test(e));
  if (errors.length === 0) return 'disjoint';
  expect(errors).toHaveLength(1);
  return /has the same target/.test(errors[0]!) ? 'same' : 'overlap';
}

describe('the probe target-overlap agreement', () => {
  beforeEach(() => resetProbeGlobals());

  it('is the committed file the script writes, with every relation covered', () => {
    expect(fixture).toEqual(targetOverlapDocument());
    expect(fixture.kind).toBe('probes.target_overlap');
    expect(new Set(cases.map((c) => c.expected))).toEqual(new Set(['same', 'disjoint', 'overlap']));
  });

  it.each(cases)('$name: the shared comparison gives $expected', (c) => {
    for (const [x, y] of bothWays(c)) expect(probeTargetRelation(x, y)).toBe(c.expected);
  });

  it.each(cases)('$name: the runtime binds the two targets as $expected', (c) => {
    for (const [x, y] of bothWays(c)) expect(runtimeRelation(x, y)).toBe(c.expected);
  });

  it.each(cases)('$name: lint reads the two targets as $expected', (c) => {
    for (const [x, y] of bothWays(c)) expect(lintRelation(x, y)).toBe(c.expected);
  });

  it('runtime and lint agree on every case', () => {
    const disagree = cases.flatMap((c) => bothWays(c).filter(([x, y]) => runtimeRelation(x, y) !== lintRelation(x, y)).map(() => c.name));
    expect(disagree).toEqual([]);
  });

  it('keeps apart, in lint, overlapping targets that differ in package, phase or versions', () => {
    const [x, y] = [{ function: 'decodeFields' }, { fingerprint: '1a2b3c4d' }];
    const patch = (id: string, probe: object, over: object = {}) => ({
      id, probe: { package: 'tgt', versions: '<2', ...probe }, action: 'patch', mode: 'block',
      check: { on: 'arg:0', type: 'regex', value: '/x/' }, patch: [{ op: 'clamp', at: 'arg:0', max: 3 }], ...over,
    });
    const clash = (a: object, b: object) => probeRuleLintProblems(b, { rules: [a, b] }).errors.some((e) => /another patch rule/.test(e));
    expect(clash(patch('A', x), patch('B', y))).toBe(true);
    expect(clash(patch('A', x), patch('B', { ...y, versions: '>=2' }))).toBe(false);
    expect(clash(patch('A', x), patch('B', { ...y, package: 'other' }))).toBe(false);
    expect(clash(patch('A', x), patch('B', y, {
      check: { on: 'return.url', type: 'regex', value: '/x/' }, patch: [{ op: 'clamp', at: 'return.url', max: 3 }],
    }))).toBe(false);
  });
});
