import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, ProbeBlockedError } from '../../src/protect/probes/runtime.js';
import { checkKeepsState } from '../../src/protect/probes/rules.js';
import { resetProbeGlobals } from './helpers.js';

/** Instrument a CommonJS module of package `lib` and evaluate it in this realm. */
function load(source: string): any {
  const dir = '/app/node_modules/lib';
  const out = transformProbes(source, { file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

const check = { on: 'arg:0', type: 'maxLength', value: 5 };
const rule = (id: string, over: Record<string, unknown> = {}) => ({ id, probe: { package: 'lib', function: 'exports.parse' }, check, action: 'log', ...over });

// Rules with the same check on one function share its evaluation on a call: each still decides, reports
// and blocks as it would alone.
describe('rules that share a check', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    events = [];
    configureProbes({ report: (e) => events.push(e), blockOutsideRequests: true });
  });

  it('each report what they would report with checks of their own', () => {
    const lib = load('exports.parse = function parse(s) { return s; };');
    const run = (rules: unknown[]) => {
      events.length = 0;
      activateProbeRules(rules as never);
      lib.parse('ok');
      lib.parse('too long');
      return events.map((e) => [e.ruleId, e.blocked]);
    };
    const shared = run([rule('A'), rule('B'), rule('C')]);
    // The same check written another way is compiled apart.
    const apart = run([rule('A'), rule('B', { check: { all: [check] } }), rule('C', { check: { any: [check] } })]);
    expect(shared).toEqual([['A', false], ['B', false], ['C', false]]);
    expect(shared).toEqual(apart);
  });

  it('block where one of them blocks, after the others report', () => {
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule('A'), rule('B', { action: 'block', mode: 'block' }), rule('C')] as never);
    expect(lib.parse('ok')).toBe('ok');
    expect(() => lib.parse('too long')).toThrow(ProbeBlockedError);
    expect(events.map((e) => [e.ruleId, e.blocked])).toEqual([['A', false], ['B', true]]);
  });

  it('only where the check keeps no state', () => {
    expect(checkKeepsState(check)).toBe(false);
    expect(checkKeepsState({ all: [check, { not: { on: 'arg:1', type: 'equals', value: 'x' } }] })).toBe(false);
    expect(checkKeepsState({ any: [check, { on: 'arg:0', type: 'calls', key: 'n', scope: 'request', value: 3 }] })).toBe(true);
    expect(checkKeepsState({ on: 'arg:0', type: 'count', where: { on: 'item', type: 'marked', key: 'k', scope: 'request' }, value: 1 })).toBe(true);
  });
});
