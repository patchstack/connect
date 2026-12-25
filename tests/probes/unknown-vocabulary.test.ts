import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules } from '../../src/protect/probes/runtime.js';
import { linkProbes } from '../../src/protect/probes/link.js';
import { resetProbeGlobals } from './helpers.js';

// The stack is released from its top only, but a guard built from any layer must meet a rule written for
// a newer vocabulary safely: refused whole, never run in part, and named in the rule state it reports.

function load(source: string): any {
  const dir = '/app/node_modules/lib';
  const out = transformProbes(source, {
    file: `${dir}/index.js`,
    package: { name: 'lib', version: '1.0.0', dir },
    prelude: 'inline',
    returnProbes: true,
    trivialFunctions: true,
  })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

const probe = { package: 'lib', function: 'exports.f' };
// Each rule would block or change every call if any part of it ran.
const newer = [
  { id: 'U1', probe, check: { on: 'arg:0', type: 'aCheckFromLater' }, mode: 'block' },
  { id: 'U2', probe, check: { any: [{ on: 'arg:0', type: 'present' }, { on: 'arg:0', type: 'aCheckFromLater' }] }, mode: 'block' },
  { id: 'U3', probe, check: { someCombinator: [{ on: 'arg:0', type: 'present' }] }, mode: 'block' },
  { id: 'U4', probe, check: { on: 'arg:0', type: 'present' }, action: 'patch', mode: 'block', patch: [{ op: 'anOpFromLater', at: 'arg:0', value: 1 }] },
  { id: 'U5', probe, check: { on: 'arg:0', type: 'present' }, action: 'anActionFromLater', mode: 'block' },
  { id: 'U6', probe, check: { on: 'arg:0', type: 'present', aFieldFromLater: true }, mode: 'block' },
];

describe('a rule in a vocabulary this guard does not know', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    configureProbes({ report: () => {}, blockOutsideRequests: true });
  });

  it('is refused whole and never runs', () => {
    const lib = load('exports.f = function f(a) { return a; };');
    const result = activateProbeRules(newer);
    expect(result.rejected.map((r: any) => r.id ?? r).sort()).toEqual(newer.map((r) => r.id));
    expect(result.active).toEqual([]);
    expect(lib.f('value')).toBe('value');
  });

  it('is named among the rejected rules in the rule state', () => {
    load('exports.f = function f(a) { return a; };');
    const linked = linkProbes(true);
    linked.apply(newer, 'block');
    const state = linked.activationState();
    expect(state).toMatch(/(^|;)active=;/);
    expect(state).toMatch(new RegExp(`;rejected=${newer.map((r) => r.id).join(',')}$`));
    linked.detach();
  });

  it('leaves the rules it knows active beside it', () => {
    const lib = load('exports.f = function f(a) { return a; };');
    const known = { id: 'K1', probe, check: { on: 'arg:0', type: 'equals', value: 'stop' }, mode: 'block' };
    const result = activateProbeRules([known, ...newer]);
    expect(result.active.map((r: any) => r.id ?? r)).toEqual(['K1']);
    expect(() => lib.f('stop')).toThrow();
    expect(lib.f('go')).toBe('go');
  });
});
