import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, ProbeBlockedError, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { checkReadsOneArg } from '../../src/protect/probes/rules.js';
import { resetProbeGlobals } from './helpers.js';

// A recursive merge, called once per key with the object the key came from (as lodash's baseMergeDeep is):
// a check that walks that object would walk it once per key. In a request, an object the check passed is
// not walked again, so the cost stays linear in the body.
function load(): { merge(target: any, source: any): any } {
  const dir = '/app/node_modules/lib';
  const source = `
    function mergeKey(object, source, key) {
      const value = source[key];
      if (value !== null && typeof value === 'object') {
        if (object[key] === null || typeof object[key] !== 'object') object[key] = {};
        for (const k of Object.keys(value)) mergeKey(object[key], value, k);
      } else object[key] = value;
    }
    exports.merge = function merge(target, source) {
      for (const k of Object.keys(source)) mergeKey(target, source, k);
      return target;
    };`;
  const out = transformProbes(source, { file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

const rule = { id: 'R', probe: { package: 'lib', function: 'mergeKey' }, check: { on: 'arg:1.**', type: 'deniedKeys', value: ['__proto__', 'constructor', 'prototype'] }, action: 'block', mode: 'block' };

// About 100 KB as JSON: { items: { k0: { a, b, c }, … } }.
const body = (count = 2500) => {
  const items: Record<string, unknown> = {};
  for (let i = 0; i < count; i++) items[`k${i}`] = { a: i, b: 'value', c: [i] };
  return { items };
};

/** The fastest of `runs` merges of `input` in a request, in milliseconds: noise only ever adds time. */
function fastest(lib: { merge(target: any, source: any): any }, input: unknown, runs = 5): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    runInProbeRequest({ method: 'POST', path: '/' }, () => lib.merge({}, input));
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

// Walked once per call the cost grows with the square of the body; walked once per object, with the body.
// At 1000 items the first is about 75 times the second here: measured against each other on the same
// machine, a factor of 10 tells the two apart however fast or loaded it is.
const SQUARE = 10;

describe('a check on an object a recursive function is handed on every call', () => {
  beforeEach(() => {
    resetProbeGlobals();
    configureProbes({ report: () => {} });
  });

  it('walks it once in a request, so the rule costs about what the merge costs', () => {
    const lib = load();
    const input = body();
    expect(JSON.stringify(input).length).toBeGreaterThan(90_000);
    activateProbeRules([{ ...rule, check: { on: 'arg:2', type: 'equals', value: 'never' } }] as never);
    const without = fastest(lib, input);
    activateProbeRules([rule] as never);
    const withRule = fastest(lib, input);
    // The walk costs about what the merge costs (it visits the same objects): a bound with room for noise.
    expect(withRule).toBeLessThan(4 * without + 25);
    // Against the same walk where it is not memoised (the check also reads another argument).
    const small = body(1000);
    const memoised = fastest(lib, small);
    activateProbeRules([{ ...rule, check: { any: [rule.check, { on: 'arg:0', type: 'equals', value: 'never' }] } }] as never);
    const everyCall = fastest(lib, small, 1);
    deactivateProbeRules();
    expect(memoised * SQUARE).toBeLessThan(everyCall);
  });

  it('keeps the walk memoised beside an inherited entry, which runs on every call', () => {
    const lib = load();
    const input = body();
    const mixed = { ...rule, id: 'M', check: { any: [rule.check, { on: 'arg:1.isAdmin', type: 'inherited' }] } };
    activateProbeRules([rule] as never);
    const walkOnly = fastest(lib, input);
    activateProbeRules([mixed] as never);
    const withInherited = fastest(lib, input);
    // The inherited entry reads one key per call: a bound with room for noise.
    expect(withInherited).toBeLessThan(4 * walkOnly + 25);
    // Against the same check held one level down, where it is not memoised.
    const small = body(1000);
    const memoised = fastest(lib, small);
    activateProbeRules([{ ...mixed, check: { all: [mixed.check] } }] as never);
    const everyCall = fastest(lib, small, 1);
    activateProbeRules([mixed] as never);
    expect(memoised * SQUARE).toBeLessThan(everyCall);
    // The inherited entry still sees a prototype polluted between two calls on the same object.
    try {
      expect(() => runInProbeRequest({ method: 'POST', path: '/' }, () => {
        lib.merge({}, input);
        (Object.prototype as any).isAdmin = true;
        lib.merge({}, input);
      })).toThrow(ProbeBlockedError);
    } finally {
      delete (Object.prototype as any).isAdmin;
    }
    deactivateProbeRules();
  });

  it('still blocks on a key deep inside', () => {
    const lib = load();
    const input: any = body();
    input.items.k1200.c = JSON.parse('{"deep":{"__proto__":{"polluted":true}}}');
    activateProbeRules([rule] as never);
    expect(() => runInProbeRequest({ method: 'POST', path: '/' }, () => lib.merge({}, input))).toThrow(ProbeBlockedError);
    // And in the next request, where nothing it passed before is taken as passed.
    expect(() => runInProbeRequest({ method: 'POST', path: '/' }, () => lib.merge({}, input))).toThrow(ProbeBlockedError);
  });

  it('checks an inherited key on every call: a prototype polluted between two calls is seen', () => {
    const dir = '/app/node_modules/lib';
    const out = transformProbes('exports.run = function run(options) { return options.shell; };', { file: `${dir}/index.js`, package: { name: 'lib', version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!;
    const module = { exports: {} as any };
    runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
    activateProbeRules([{ id: 'G', probe: { package: 'lib', function: 'exports.run' }, check: { on: 'arg:0.shell', type: 'inherited' }, action: 'block', mode: 'block' }] as never);
    const options = { cwd: '/' };
    try {
      expect(() => runInProbeRequest({ method: 'POST', path: '/' }, () => {
        expect(module.exports.run(options)).toBe(undefined);
        (Object.prototype as any).shell = '/bin/sh';
        module.exports.run(options);
      })).toThrow(ProbeBlockedError);
    } finally {
      delete (Object.prototype as any).shell;
    }
  });

  it('only for a check that reads one argument and nothing else', () => {
    expect(checkReadsOneArg(rule.check)).toBe(1);
    expect(checkReadsOneArg({ all: [{ on: 'arg:1.a', type: 'present' }, { on: 'arg:1.**', type: 'maxDepth', value: 9 }] })).toBe(1);
    expect(checkReadsOneArg({ all: [{ on: 'arg:1', type: 'present' }, { on: 'arg:2', type: 'present' }] })).toBe(null);
    expect(checkReadsOneArg({ on: 'arg:0.host', type: 'hostIn', ref: '$request.host' })).toBe(null);
    expect(checkReadsOneArg({ on: 'ret', type: 'present' })).toBe(null);
    expect(checkReadsOneArg({ on: 'arg:0.shell', type: 'inherited' })).toBe(null);
    // An `inherited` entry of a top-level `any` runs again on every call; the rest is memoised.
    expect(checkReadsOneArg({ any: [{ on: 'arg:0.a', type: 'present' }, { on: 'arg:0.shell', type: 'inherited' }] })).toBe(0);
    expect(checkReadsOneArg({ all: [{ on: 'arg:0.a', type: 'present' }, { on: 'arg:0.shell', type: 'inherited' }] })).toBe(null);
    expect(checkReadsOneArg({ any: [{ on: 'arg:0.shell', type: 'inherited' }] })).toBe(null);
    expect(checkReadsOneArg({ on: 'arg:0', type: 'calls', key: 'n', scope: 'request', value: 3 })).toBe(null);
  });
});
