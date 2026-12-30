import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { checkProblem, compileCheck, stoppedAtLimit } from '../../src/protect/probes/checks.js';
import { patchProblem } from '../../src/protect/probes/patch.js';
import { mergeSite } from '../../src/protect/probes/site-merge.js';
import { resetProbeGlobals } from './helpers.js';

// Checks for common shapes of risky input: nesting inside text, state that one function sets and another
// reads, sums across calls, and the values a decoder builds as it goes. Each case runs a small mock
// function with the shape the rule is written for.

let module = 0;
function load(source: string, returnProbes = false): any {
  const name = `mock-exposure-${++module}`;
  const dir = `/app/node_modules/${name}`;
  const code = transformProbes(source, { file: `${dir}/index.js`, package: { name, version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true, returnProbes })!.code;
  const mod = { exports: {} as any };
  runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);
  return { name, exports: mod.exports };
}

const t = (check: unknown, args: unknown[], left = 100_000) => compileCheck(check).test(args, undefined, undefined, { left });

function run(fn: () => unknown): 'ran' | 'blocked' {
  try {
    runInProbeRequest({ method: 'POST', path: '/' }, fn);
    return 'ran';
  } catch (err: any) {
    if (err?.code === 'PATCHSTACK_PROBE_BLOCKED') return 'blocked';
    throw err;
  }
}

describe('textDepth', () => {
  const json = { on: 'arg:0', type: 'textDepth', value: { open: '[{', close: ']}', max: 64 } };

  it('counts nesting outside quoted strings, with escapes', () => {
    expect(checkProblem(json)).toBeNull();
    expect(t(json, ['['.repeat(64) + ']'.repeat(64)])).toBe(false);
    expect(t(json, ['['.repeat(65) + ']'.repeat(65)])).toBe(true);
    expect(t(json, ['{"a":' .repeat(65) + '1' + '}'.repeat(65)])).toBe(true);
    // A closer inside a string at each level does not take a level back.
    expect(t(json, ['[' + '["]",'.repeat(70)])).toBe(true);
    // Openers inside strings are text, and an escaped quote does not end the string.
    expect(t(json, [JSON.stringify({ s: '['.repeat(500), q: '\\"[[[' })])).toBe(false);
    expect(t(json, ['["\\"' + '['.repeat(100) + '"]'])).toBe(false);
    // Closers never go above the top.
    expect(t(json, [']'.repeat(100) + '['.repeat(64)])).toBe(false);
    // Not a string: nothing to read.
    expect(t(json, [{ deep: 1 }])).toBe(false);
    expect(t(json, [42])).toBe(false);
  });

  it('takes its quote and escape characters from the rule', () => {
    const calls = { on: 'arg:0', type: 'textDepth', value: { open: '(', close: ')', max: 3, quotes: '"\'', escape: '\\' } };
    expect(checkProblem(calls)).toBeNull();
    expect(t(calls, ['f(g(h(x)))'])).toBe(false);
    expect(t(calls, ['f(g(h(k(x))))'])).toBe(true);
    expect(t(calls, ['log("((((", 1)'])).toBe(false);
    expect(t(calls, ["log('((((', 1)"])).toBe(false);
    // An escape outside a string is text like any other character: the openers after it still count.
    expect(t(calls, ['x\\(y(z(w(v'])).toBe(true);
    // Without an escape character, a backslash is text.
    const noEscape = { on: 'arg:0', type: 'textDepth', value: { open: '(', close: ')', max: 1, quotes: '"', escape: '' } };
    expect(t(noEscape, ['"\\"(("'])).toBe(true);
  });

  it('stops at the first level past max, charges the budget and leaves an unfinished scan inconclusive', () => {
    expect(t(json, ['['.repeat(100) + 'x'.repeat(2_000_000)], 10)).toBe(true);
    expect(t(json, ['x'.repeat(100_000)], 10)).toBeUndefined();
    // Text of any length a body holds is read to the end.
    expect(t(json, ['x'.repeat(10 * 1024 * 1024)])).toBe(false);
    expect(t(json, [`${'x'.repeat(10 * 1024 * 1024)}${'['.repeat(65)}`])).toBe(true);
  });

  it('charges the budget inside a quoted string too, where escapes step over characters', () => {
    const text = `"${'\\a'.repeat(500_000)}"`;
    const check = { on: 'arg:0', type: 'textDepth', value: { open: '[', close: ']', max: 3 } };
    const budget = { left: 100_000 };
    expect(compileCheck(check).test([text], undefined, undefined, budget)).toBe(false);
    // A step per 4,096 characters, as every text a leaf reads.
    expect(100_000 - budget.left).toBeGreaterThanOrEqual(Math.floor(text.length / 4096));
    expect(t(check, [text], 100)).toBeUndefined();
  });

  it('refuses a value it cannot use', () => {
    expect(checkProblem({ on: 'arg:0', type: 'textDepth', value: { open: '[', close: ']' } })).toMatch(/max must be an integer/);
    expect(checkProblem({ on: 'arg:0', type: 'textDepth', value: { open: '[', close: ']', max: 0 } })).toMatch(/max must be an integer/);
    expect(checkProblem({ on: 'arg:0', type: 'textDepth', value: { open: '[', close: '[', max: 3 } })).toMatch(/must not share/);
    expect(checkProblem({ on: 'arg:0', type: 'textDepth', value: { open: '[', close: ']', max: 3, quotes: '[' } })).toMatch(/must not share/);
    expect(checkProblem({ on: 'arg:0', type: 'textDepth', value: { open: '', close: ']', max: 3 } })).toMatch(/textDepth needs/);
    expect(checkProblem({ on: 'arg:0', type: 'textDepth', value: { open: '[', close: ']', max: 3, extra: 1 } })).toMatch(/textDepth needs/);
    expect(checkProblem({ on: 'arg:0', type: 'textDepth', value: { open: '[', close: ']', max: 3, escape: '\\\\' } })).toMatch(/textDepth needs/);
  });
});

describe('text nesting rules', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });

  it('a template reader refuses tags nested past its limit, and reads quoted text as text', () => {
    // The reader walks one level of recursion per tag it opens.
    const { name, exports: templates } = load(`
      exports.readTemplate = function readTemplate(text) { return String(text).split('<').length - 1; };
    `);
    const rule = { id: 'tag-depth', probe: { package: name, function: 'exports.readTemplate' }, mode: 'block', check: { on: 'arg:0', type: 'textDepth', value: { open: '<', close: '>', max: 40, quotes: '"', escape: '\\' } } };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    expect(run(() => templates.readTemplate('<p><b>hi</b></p>'))).toBe('ran');
    expect(run(() => templates.readTemplate('<i>'.repeat(40) + '</i>'.repeat(40)))).toBe('ran');
    expect(run(() => templates.readTemplate('<i>'.repeat(41)))).toBe('ran');
    expect(run(() => templates.readTemplate('<'.repeat(41) + '>'.repeat(41)))).toBe('blocked');
    // Openers inside a quoted attribute are text; an escaped quote does not close it.
    expect(run(() => templates.readTemplate('<a title="' + '<'.repeat(300) + '">x</a>'))).toBe('ran');
    expect(run(() => templates.readTemplate('<a title="\\"' + '<'.repeat(300) + '">x</a>'))).toBe('ran');
    expect(run(() => templates.readTemplate('<a title="x">' + '<'.repeat(300)))).toBe('blocked');
  });

  it('a formula evaluator refuses brackets nested past its limit, with two kinds of opener', () => {
    const { name, exports: formulas } = load(`
      exports.evaluate = function evaluate(expression) { return String(expression).length; };
    `);
    const rule = { id: 'formula-depth', probe: { package: name, function: 'exports.evaluate' }, mode: 'block', check: { on: 'arg:0', type: 'textDepth', value: { open: '({', close: ')}', max: 16, quotes: "'" } } };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    expect(run(() => formulas.evaluate('sum(a, max(b, {c: 2}))'))).toBe('ran');
    expect(run(() => formulas.evaluate('({'.repeat(8) + '0' + '})'.repeat(8)))).toBe('ran');
    expect(run(() => formulas.evaluate('({'.repeat(9) + '0' + '})'.repeat(9)))).toBe('blocked');
    expect(run(() => formulas.evaluate("label('" + '('.repeat(200) + "')"))).toBe('ran');
    // Closers past the top do not lower the count below zero for what follows.
    expect(run(() => formulas.evaluate(')'.repeat(30) + '('.repeat(17)))).toBe('blocked');
  });
});

describe('values a decoder builds', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });

  it('lookup reads the entry a key names in a Map or an object, and refuses what it cannot use', () => {
    const refs = new Map<number, unknown>([[1, new ArrayBuffer(8)], [2, { not: 'a buffer' }]]);
    const check = { on: 'arg:1.i', type: 'brand', value: 'ArrayBuffer', lookup: 'arg:0.refs' };
    expect(checkProblem(check)).toBeNull();
    expect(t(check, [{ refs }, { i: 1 }])).toBe(true);
    expect(t(check, [{ refs }, { i: 2 }])).toBe(false);
    expect(t(check, [{ refs }, { i: 3 }])).toBe(false);
    expect(t({ ...check, type: 'absent' }, [{ refs }, { i: 3 }])).toBe(true);
    expect(t(check, [{ refs: { 1: new ArrayBuffer(1) } }, { i: 1 }])).toBe(true);
    // A key that is not a string or number finds nothing; a collection behind a proxy is unknown.
    expect(t({ ...check, type: 'absent' }, [{ refs }, { i: { valueOf: () => 1 } }])).toBe(true);
    expect(t(check, [{ refs: new Proxy(new Map(), {}) }, { i: 1 }])).toBeUndefined();
    expect(checkProblem({ ...check, lookup: 'arg:0.*' })).toMatch(/no \* or \*\*/);
    expect(checkProblem({ ...check, lookup: 'return.refs' })).toMatch(/return/);
    expect(checkProblem({ on: 'arg:0', type: 'calls', key: 'n', scope: 'request', value: 1, lookup: 'arg:1' })).toMatch(/takes no lookup/);
  });

  it('this reads at a return probe, beside the return value', () => {
    expect(checkProblem({ all: [{ on: 'this.kind', type: 'equals', value: 'headers' }, { on: 'return', type: 'brand', value: 'Array' }] })).toBeNull();
    expect(checkProblem({ all: [{ on: 'arg:0', type: 'present' }, { on: 'return', type: 'present' }] })).toMatch(/return/);
  });

  it('mark keeps values by identity; marked holds only for them, and is unknown with no rule marking', () => {
    expect(checkProblem({ on: 'return', type: 'mark', key: 'built', scope: 'request' })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'marked', key: 'built', scope: 'request' })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'marked', key: 'built', scope: 'request', value: 1 })).toMatch(/takes no value/);
    expect(checkProblem({ on: 'arg:0', type: 'marked', scope: 'request' })).toMatch(/needs a key/);
    const { name, exports: m } = load(`
      exports.make = function make() { return { kind: 'stream' }; };
      exports.use = function use(stream) { return 'used'; };
    `, true);
    const marker = { id: 'mark', probe: { package: name, function: 'exports.make' }, mode: 'block', check: { on: 'return', type: 'mark', key: 'built', scope: 'request' } };
    const guard = { id: 'guard', probe: { package: name, function: 'exports.use' }, mode: 'block', check: { not: { on: 'arg:0', type: 'marked', key: 'built', scope: 'request' } } };
    // Without the marking rule a missing mark says nothing: the guard does not block.
    expect(activateProbeRules([guard]).rejected).toEqual([]);
    expect(run(() => m.use({ kind: 'stream' }))).toBe('ran');
    expect(activateProbeRules([marker, guard]).rejected).toEqual([]);
    expect(run(() => m.use(m.make()))).toBe('ran');
    // A look-alike built elsewhere is not the value the decoder made.
    expect(run(() => { m.make(); return m.use({ kind: 'stream' }); })).toBe('blocked');
    // Marks are per request.
    const kept = m.make();
    expect(run(() => m.use(kept))).toBe('blocked');
  });
});

describe('marks that were not kept', () => {
  // State leaves outside the runtime: one store for every scope; a key nothing marked is a definite miss.
  const context = () => {
    const store = new Map<unknown, unknown>();
    return { store: () => store, marks: (_scope: string, _self: unknown, key: string) => store.get(key) ?? null };
  };
  const test = (ctx: object, check: unknown, args: unknown[], left = 100_000) => compileCheck(check).test(args, undefined, undefined, { left, context: ctx });
  const mark = { on: 'arg:0', type: 'mark', key: 'built', scope: 'request' };
  const marked = { on: 'arg:0', type: 'marked', key: 'built', scope: 'request' };

  it('a mark kept is found, and one never made is a definite miss', () => {
    const ctx = context();
    const built = {};
    test(ctx, mark, [built]);
    expect(test(ctx, marked, [built])).toBe(true);
    expect(test(ctx, marked, [{}])).toBe(false);
  });

  it('a mark out of budget leaves a later miss unknown', () => {
    const ctx = context();
    test(ctx, mark, [{}], 0);
    expect(test(ctx, marked, [{}])).toBeUndefined();
  });

  it('a mark past the key limit leaves a later miss unknown, and keeps nothing', () => {
    const ctx = context();
    const store = ctx.store();
    for (let i = 0; i < 64; i++) store.set(`other${i}`, i);
    const built = {};
    test(ctx, mark, [built]);
    expect(test(ctx, marked, [{}])).toBeUndefined();
    expect(test(ctx, marked, [built])).toBeUndefined();
    expect(store.size).toBe(65);
  });

  it('a scalar mark keeps only short strings, finite numbers and booleans; another leaves a miss unknown', () => {
    const ctx = context();
    test(ctx, mark, ['id-1']);
    test(ctx, mark, [7]);
    expect(test(ctx, marked, ['id-1'])).toBe(true);
    expect(test(ctx, marked, ['id-2'])).toBe(false);
    // A longer string is kept by its digest, not as itself, and found by the same.
    const long = 'x'.repeat(1_000_000);
    test(ctx, mark, [long]);
    const kept = (ctx.store().get('built') as any).scalars as Set<unknown>;
    expect(kept.has(long)).toBe(false);
    expect(kept.size).toBe(2);
    expect(test(ctx, marked, [long])).toBe(true);
    expect(test(ctx, marked, [`${'x'.repeat(999_999)}y`])).toBe(false);
    expect(test(ctx, marked, ['x'.repeat(1_000_001)])).toBe(false);
    expect(test(ctx, marked, ['id-2'])).toBe(false);
    // Out of budget to read it: not kept, so a later miss stops at a bound.
    test(ctx, mark, ['z'.repeat(1_000_000)], 1);
    expect(test(ctx, marked, ['id-2'])).toBeUndefined();
    const other = context();
    test(other, mark, [10n]);
    expect(test(other, marked, ['id-1'])).toBeUndefined();
  });

  it('a mark leaf cut short in an any, or behind a value it cannot read, leaves a later miss unknown', () => {
    const ctx = context();
    expect(test(ctx, { any: [{ on: 'arg:0', type: 'present' }, mark] }, [{}])).toBe(true);
    expect(test(ctx, marked, [{}])).toBeUndefined();
    const other = context();
    test(other, { ...mark, on: 'arg:0.made' }, [{ get made() { return {}; } }]);
    expect(test(other, marked, [{}])).toBeUndefined();
  });
});

describe('stopped at a bound, or unable to read', () => {
  // What a block rule without inconclusive blocks on: a bound on the input, not a value it cannot read.
  const run = (check: unknown, args: unknown[], context?: object) => {
    const budget: any = { left: 100_000, context };
    const verdict = compileCheck(check).test(args, undefined, undefined, budget);
    return { verdict, bound: verdict === undefined && stoppedAtLimit(budget) };
  };
  const marksContext = () => {
    const store = new Map<unknown, unknown>();
    return { store: () => store, marks: (_scope: string, _self: unknown, key: string) => store.get(key) ?? null };
  };
  const mark = { on: 'arg:0', type: 'mark', key: 'built', scope: 'request' };
  const marked = { on: 'arg:0', type: 'marked', key: 'built', scope: 'request' };
  const MiB = 1024 * 1024;

  it('text of any length a body holds in textDepth, countMatches and the views; text past the budget stops', () => {
    const json = { on: 'arg:0', type: 'textDepth', value: { open: '[{', close: ']}', max: 4 } };
    const answered = (verdict: boolean) => ({ verdict, bound: false });
    expect(run(json, ['x'.repeat(10 * MiB)])).toEqual(answered(false));
    expect(run({ on: 'arg:0', type: 'countMatches', value: { pattern: '/a/', max: 3 } }, ['x'.repeat(10 * MiB)])).toEqual(answered(false));
    expect(run({ on: 'arg:0', view: 'text', type: 'regex', value: '/zz/' }, ['x'.repeat(10 * MiB)])).toEqual(answered(false));
    expect(run({ on: 'arg:0', view: 'text', type: 'regex', value: '/zz/' }, [Buffer.alloc(10 * MiB)])).toEqual(answered(false));
    expect(run({ on: 'arg:0', type: 'countMatches', value: { pattern: '/a/', max: 3 } }, [Buffer.alloc(10 * MiB)])).toEqual(answered(false));
    expect(run({ on: 'arg:0', view: 'urlPath', type: 'startsWith', value: '/admin' }, ['/' + 'a'.repeat(10 * MiB)])).toEqual(answered(false));
    expect(run({ on: 'arg:0', view: 'urlPath', type: 'startsWith', value: '/admin' }, ['/admin/' + 'a'.repeat(10 * MiB)])).toEqual(answered(true));
    // One text behind 10,000 references, read as the list's text: past the budget.
    const shared = new Array(10_000).fill('a'.repeat(300_000));
    expect(run(json, [shared])).toEqual({ verdict: undefined, bound: true });
    expect(run({ on: 'arg:0', type: 'countMatches', value: { pattern: '/x/', max: 3 } }, [shared])).toEqual({ verdict: undefined, bound: true });
    // Binary data and arrays of scalars are read as text, as for a regex.
    expect(run(json, [Buffer.from('[[[[[[x]]]]]]')]).verdict).toBe(true);
    expect(run({ on: 'arg:0', type: 'countMatches', value: { pattern: '/a/', max: 3 }, }, [['a', 'a', 'a', 'a']]).verdict).toBe(true);
  });

  it('a mark left out past its count, as a long string or out of budget; one never read is only unknown', () => {
    const many = marksContext();
    for (let i = 0; i < 4097; i++) run(mark, [`id-${i}`], many);
    expect(run(marked, ['other'], many)).toEqual({ verdict: undefined, bound: true });
    // A long string is kept by its digest: a miss is a definite no.
    const long = marksContext();
    run(mark, ['x'.repeat(1_000_000)], long);
    expect(run(marked, ['other'], long)).toEqual({ verdict: false, bound: false });
    expect(run(marked, ['x'.repeat(1_000_000)], long)).toEqual({ verdict: true, bound: false });
    const unread = marksContext();
    run({ ...mark, on: 'arg:0.made' }, [{ get made() { return {}; } }], unread);
    expect(run(marked, [{}], unread)).toEqual({ verdict: undefined, bound: false });
  });
});

describe('marks of a paused rule', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    configureProbes({ report: () => {}, onError: () => {}, blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });
  afterEach(() => vi.restoreAllMocks());

  it('a marking rule paused for its CPU leaves a later miss unknown, not a definite no', () => {
    const { name, exports: m } = load(`
      exports.make = function make() { return { kind: 'stream' }; };
      exports.use = function use(stream) { return 'used'; };
    `, true);
    const marker = { id: 'mark', probe: { package: name, function: 'exports.make' }, mode: 'monitor', check: { on: 'return', type: 'mark', key: 'built', scope: 'request' } };
    const guard = { id: 'guard', probe: { package: name, function: 'exports.use' }, mode: 'block', check: { not: { on: 'arg:0', type: 'marked', key: 'built', scope: 'request' } } };
    expect(activateProbeRules([marker, guard]).rejected).toEqual([]);
    // Each reading of the clock is 200 ms on: the first mark goes over the rule's CPU per second.
    let now = 0;
    vi.spyOn(globalThis.performance, 'now').mockImplementation(() => (now += 200));
    expect(run(() => {
      expect(m.use(m.make())).toBe('used');
      // Paused: this value is not marked, and its miss says nothing.
      return m.use(m.make());
    })).toBe('ran');
  });
});

describe('decoder rules', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });

  it('a leaf reads what a state leaf kept: $instance.<key>, $request.<key>, and the request method', () => {
    expect(checkProblem({ on: '$instance.n', type: 'equals', value: 2 })).toBeNull();
    expect(checkProblem({ on: '$request.method', type: 'in', value: ['GET', 'HEAD'] })).toBeNull();
    expect(checkProblem({ on: '$request.query', type: 'present' })).toMatch(/not one value/);
    expect(checkProblem({ on: '$site.x', type: 'present' })).toMatch(/\$request.<key> or \$instance.<key>/);
    expect(checkProblem({ on: '$instance.n', type: 'count', value: 1 })).toMatch(/takes typeof/);
    expect(checkProblem({ on: '$instance.n', type: 'equals', value: 1, lookup: 'arg:0' })).toMatch(/takes no lookup/);
    const { name, exports: m } = load(`
      exports.Box = class Box { put(v) { return v; } take() { return 'taken'; } };
    `);
    const keep = { id: 'keep', probe: { package: name, function: 'Box.put' }, mode: 'block', check: { on: 'arg:0', type: 'remember', key: 'kind', scope: 'instance' } };
    const guard = { id: 'guard', probe: { package: name, function: 'Box.take' }, mode: 'block', check: { on: '$instance.kind', type: 'equals', value: 'closed' } };
    expect(activateProbeRules([keep, guard]).rejected).toEqual([]);
    const a = new m.Box();
    const b = new m.Box();
    // Nothing kept reads as undefined: the leaf does not hold.
    expect(run(() => a.take())).toBe('ran');
    run(() => a.put('closed'));
    expect(run(() => a.take())).toBe('blocked');
    expect(run(() => b.take())).toBe('ran');
  });

  it('a block reader takes a bounded size over a slot that holds a buffer', () => {
    // The reader views the slot a header names, at the size the header gives.
    const { name, exports: blocks } = load(`
      exports.readBlock = function readBlock(store, header) { return new Uint8Array(store.slots.get(header.ref), 0, header.size); };
    `);
    const rule = { id: 'block-size', probe: { package: name, function: 'exports.readBlock' }, mode: 'block', check: { any: [
      { on: 'arg:1.size', type: 'greaterThan', value: 4096 },
      { not: { on: 'arg:1.ref', type: 'brand', value: 'ArrayBuffer', lookup: 'arg:0.slots' } },
    ] } };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    const store = () => ({ slots: new Map<string, unknown>([['s3', new ArrayBuffer(16)], ['s4', new ArrayBuffer(8192)], ['s5', 'not a buffer'], ['s6', { byteLength: 16 }]]) });
    expect(run(() => blocks.readBlock(store(), { ref: 's3', size: 16 }))).toBe('ran');
    expect(run(() => blocks.readBlock(store(), { ref: 's4', size: 4096 }))).toBe('ran');
    expect(run(() => blocks.readBlock(store(), { ref: 's4', size: 4097 }))).toBe('blocked');
    expect(run(() => blocks.readBlock(store(), { ref: 's5', size: 2 }))).toBe('blocked');
    expect(run(() => blocks.readBlock(store(), { ref: 's6', size: 2 }))).toBe('blocked');
    expect(run(() => blocks.readBlock(store(), { ref: 'missing', size: 2 }))).toBe('blocked');
  });

  it('a channel handed back must be one the library opened, directly or through a registry', () => {
    const { name, exports: channels } = load(`
      exports.openChannel = function openChannel(label) { return { label, send(msg) { return msg; } }; };
      exports.attach = function attach(channel) { return channel.send('hello'); };
      exports.replay = function replay(registry, entry) { return registry.items.get(entry.key).send('again'); };
    `, true);
    const rules = [
      { id: 'issued', probe: { package: name, function: 'exports.openChannel' }, mode: 'block', check: { on: 'return', type: 'mark', key: 'openedChannel', scope: 'request' } },
      { id: 'attach', probe: { package: name, function: 'exports.attach' }, mode: 'block', check: { not: { on: 'arg:0', type: 'marked', key: 'openedChannel', scope: 'request' } } },
      { id: 'replay', probe: { package: name, function: 'exports.replay' }, mode: 'block', check: { not: { on: 'arg:1.key', type: 'marked', key: 'openedChannel', scope: 'request', lookup: 'arg:0.items' } } },
    ];
    expect(activateProbeRules(rules).rejected).toEqual([]);
    let sends = 0;
    const forged = { label: 'forged', send(msg: string) { sends++; return msg; } };
    expect(run(() => channels.attach(channels.openChannel('a')))).toBe('ran');
    expect(run(() => channels.attach(forged))).toBe('blocked');
    expect(run(() => channels.replay({ items: new Map([['k1', channels.openChannel('b')]]) }, { key: 'k1' }))).toBe('ran');
    expect(run(() => { channels.openChannel('c'); return channels.replay({ items: new Map([['k1', forged]]) }, { key: 'k1' }); })).toBe('blocked');
    // One opened in an earlier request is not this request's.
    const earlier = channels.openChannel('d');
    expect(run(() => channels.attach(earlier))).toBe('blocked');
    expect(sends).toBe(0);
  });

  it('each part a codec takes from its queue is checked as it returns, by its place in the order taken', () => {
    // The image decoder takes the pixels, then the size, off a queue of parts.
    const { name, exports: m } = load(`
      class PartQueue { constructor(parts) { this.parts = parts.slice(); } shift() { return this.parts.shift(); } }
      exports.PartQueue = PartQueue;
      exports.decodeImage = function decodeImage(queue) { const pixels = queue.shift(); const size = queue.shift(); return { pixels, size }; };
      exports.decodeText = function decodeText(queue) { return queue.shift() + ':' + queue.shift(); };
    `, true);
    const badPixels = { not: { on: 'return', type: 'brand', value: 'Uint8Array' } };
    const badSize = { any: [
      { on: 'return', type: 'count', value: 0, where: { not: { on: 'item.key', type: 'in', value: ['width', 'height'] } } },
      { on: 'return.width', type: 'typeof', value: 'number' },
    ] };
    const part = (n: number, bad: unknown) => ({
      id: `image-part-${n}`, probe: { package: name, function: 'PartQueue.shift' }, mode: 'block',
      check: { any: [{ on: 'this', type: 'calls', key: `imagePart${n}`, scope: 'instance' }, { all: [{ on: 'this', type: 'marked', key: 'imageQueue', scope: 'request' }, { on: `$instance.imagePart${n}`, type: 'equals', value: n }, bad] }] },
    });
    const rules = [
      { id: 'image-queue', probe: { package: name, function: 'exports.decodeImage' }, mode: 'block', check: { on: 'arg:0', type: 'mark', key: 'imageQueue', scope: 'request' } },
      part(1, badPixels), part(2, badSize),
    ];
    expect(activateProbeRules(rules).rejected).toEqual([]);
    const image = (...parts: unknown[]) => () => m.decodeImage(new m.PartQueue(parts));
    expect(run(image(new Uint8Array(6), { width: 3, height: 2 }))).toBe('ran');
    expect(run(image(new Uint8Array(0), { width: 0, height: 0 }))).toBe('ran');
    // A size without a numeric width is refused too.
    expect(run(image(new Uint8Array(0), { height: 1 }))).toBe('blocked');
    expect(run(image([9, 9, 9], { width: 3, height: 1 }))).toBe('blocked');
    expect(run(image(new Uint8Array(6), { width: '3', height: 2 }))).toBe('blocked');
    expect(run(image(new Uint8Array(6), { width: 3, height: 2, palette: [] }))).toBe('blocked');
    // The size where the pixels go is read as pixels: the order taken says which part is which.
    expect(run(image({ width: 3, height: 2 }, new Uint8Array(6)))).toBe('blocked');
    // A queue the text decoder takes from is not marked.
    expect(run(() => m.decodeText(new m.PartQueue(['a', { anything: 1 }])))).toBe('ran');
  });
});

describe('sums across calls', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    configureProbes({ report: () => {}, blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });

  it('total with sum "keys" counts own keys, as far as the limit, on state kept per argument object', () => {
    const check = { on: 'arg:2', type: 'total', sum: 'keys', key: 'merged', scope: 'arg:0', value: 10 };
    expect(checkProblem(check)).toBeNull();
    expect(checkProblem({ ...check, sum: 'values' })).toMatch(/sum is "keys"/);
    expect(checkProblem({ ...check, type: 'calls', sum: 'keys' })).toMatch(/only total takes sum/);
    expect(checkProblem({ ...check, scope: 'arg:x' })).toMatch(/needs scope/);
    expect(checkProblem({ any: [{ ...check, on: 'return' }] })).toMatch(/both the arguments and the return value/);
    expect(checkProblem({ on: 'arg:0', type: 'marked', key: 'k', scope: 'arg:1' })).toBeNull();
  });

  it('layered settings total at most 500 keys per session', () => {
    // The importer copies each layer's keys into the session's settings, with no total across layers.
    const { name, exports: importer } = load(`
      function applyLayer(session, target, layer) { Object.assign(target, layer); }
      exports.importAll = function importAll(layers) { const session = { started: true }; const target = {}; for (const layer of layers) applyLayer(session, target, layer); return Object.keys(target).length; };
    `);
    const rule = { id: 'layer-keys', probe: { package: name, function: 'applyLayer' }, mode: 'block', check: { on: 'arg:2', type: 'total', sum: 'keys', key: 'layerKeys', scope: 'arg:0', value: 500 } };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    const layer = (n: number, prefix = 'opt') => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, true]));
    const fifty = layer(50);
    expect(run(() => importer.importAll(Array(10).fill(fifty)))).toBe('ran');
    expect(run(() => importer.importAll([...Array(10).fill(fifty), { extra: 1 }]))).toBe('blocked');
    expect(run(() => importer.importAll([layer(501)]))).toBe('blocked');
    expect(run(() => importer.importAll([layer(250, 'a'), layer(250, 'b')]))).toBe('ran');
    // Each session keeps its own total: many sessions under the limit pass.
    expect(run(() => { for (let i = 0; i < 30; i++) importer.importAll(Array(9).fill(fifty)); })).toBe('ran');
    // A layer of 200,000 keys costs as many steps as the limit, not its size.
    expect(run(() => importer.importAll([layer(200_000)]))).toBe('blocked');
  });
});

describe('a proxy on a prototype chain', () => {
  const throwing = () => Object.create(new Proxy({}, {
    getPrototypeOf() { throw new Error('trap ran'); },
    ownKeys() { throw new Error('trap ran'); },
    getOwnPropertyDescriptor() { throw new Error('trap ran'); },
    has() { throw new Error('trap ran'); },
    get() { throw new Error('trap ran'); },
  }));

  it('leaves a lookup or a sum of keys unknown, and does not fail the check', () => {
    const lookup = { on: 'arg:1', type: 'present', lookup: 'arg:0' };
    expect(() => t(lookup, [throwing(), 'k'])).not.toThrow();
    expect(t(lookup, [throwing(), 'k'])).toBeUndefined();
    const store = new Map();
    const sum = { on: 'arg:1', type: 'total', sum: 'keys', key: 'n', scope: 'arg:0', value: 10 };
    const budget = { left: 100_000, context: { store: () => store } };
    expect(() => compileCheck(sum).test([{}, throwing()], undefined, undefined, budget)).not.toThrow();
    expect(compileCheck(sum).test([{}, throwing()], undefined, undefined, { ...budget })).toBeUndefined();
  });
});

describe('sums of keys on long values', () => {
  // A state leaf outside the runtime: one store for every scope.
  const withStore = (check: unknown, args: unknown[], left = 100_000) => {
    const store = new Map();
    const budget = { left, context: { store: () => store } };
    const verdict = compileCheck(check).test(args, undefined, undefined, budget);
    return { verdict, spent: left - budget.left };
  };
  const keys = (value: number) => ({ on: 'arg:1', type: 'total', sum: 'keys', key: 'n', scope: 'arg:0', value });

  it('a long Buffer, typed array or array costs steps up to the limit or the budget, never its length', () => {
    const buffer = Buffer.alloc(20 * 1024 * 1024);
    const floats = new Float64Array(5_000_000);
    const array = new Array(5_000_000).fill(1);
    const started = performance.now();
    for (let i = 0; i < 10; i++) {
      for (const v of [buffer, floats, array]) {
        // Past the limit within the budget: decided.
        expect(withStore(keys(10), [{}, v])).toEqual({ verdict: true, spent: expect.any(Number) });
        expect(withStore(keys(10), [{}, v]).spent).toBeLessThan(20);
        // A limit the budget cannot reach: unknown, after the budget and no more.
        const far = withStore(keys(1e9), [{}, v], 1000);
        expect(far.verdict).toBeUndefined();
        expect(far.spent).toBeLessThanOrEqual(1001);
      }
    }
    // Listing every key of these takes hundreds of milliseconds a call.
    expect(performance.now() - started).toBeLessThan(1500);
    // Holes are walked, not counted; a DataView or ArrayBuffer has no index keys.
    expect(withStore(keys(1), [{}, [1, , 3]]).verdict).toBe(true);
    expect(withStore(keys(2), [{}, [1, , 3]]).verdict).toBe(false);
    expect(withStore(keys(0), [{}, new DataView(new ArrayBuffer(64))]).verdict).toBe(false);
    expect(withStore(keys(0), [{}, new ArrayBuffer(64)]).verdict).toBe(false);
  });
});

describe('views', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    configureProbes({ report: () => {}, blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });

  it('urlPath reads a request target as the path the URL parser gives it', () => {
    const path = (value: string) => ({ on: 'arg:0', view: 'urlPath', type: 'equals', value });
    expect(checkProblem(path('/'))).toBeNull();
    expect(checkProblem({ ...path('/'), view: 'other' })).toMatch(/view is one of/);
    expect(checkProblem({ ...path('/'), read: 'uint8@0' })).toMatch(/view or read/);
    expect(checkProblem({ on: 'arg:0', view: 'urlPath', type: 'calls', key: 'k', scope: 'request' })).toMatch(/takes no view/);
    expect(t(path('/b%2F'), ['/a/../b%2F?q=1'])).toBe(true);
    expect(t(path('/b'), ['/a/%2e%2e/b'])).toBe(true);
    expect(t(path('//x/y'), ['//x\\y'])).toBe(true);
    expect(t(path('/p'), ['http://h.test/p?x'])).toBe(true);
    expect(t(path('/*'), ['*'])).toBe(true);
    expect(t({ on: 'arg:0', view: 'urlPath', type: 'absent' }, [42])).toBe(true);
    // Unparseable: unknown, never a path. A target of any length is read.
    expect(t(path('/'), ['http://[x'])).toBeUndefined();
    expect(t(path('/'), ['/' + 'a'.repeat(70_000)])).toBe(false);
    expect(t(path(`/${'a'.repeat(70_000)}`), [`/b/../${'a'.repeat(70_000)}`])).toBe(true);
  });

  it('downloads only by a plain path: no dot segments or dotfiles, and no encoded separators', async () => {
    // The handler decodes the target itself, after a check upstream read it as it was sent.
    const { name, exports: downloads } = load(`
      exports.download = async function download(ctx) { return 'sent ' + decodeURIComponent(ctx.incoming.url); };
    `);
    const target = 'arg:0.incoming.url';
    const rule = { id: 'plain-path', probe: { package: name, function: 'exports.download' }, mode: 'block', check: { any: [
      { on: target, view: 'urlPath', type: 'regex', value: '/(?:^|\\/)\\./' },
      { on: target, view: 'urlPath', type: 'regex', value: '/%(?:2f|5c|2e)/i' },
    ] } };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    const outcome = async (url: string) => {
      try {
        await runInProbeRequest({ method: 'GET', path: '/' }, () => downloads.download({ incoming: { url } }));
        return 'ran';
      } catch (e: any) {
        return e?.code === 'PATCHSTACK_PROBE_BLOCKED' ? 'blocked' : 'error';
      }
    };
    expect(await outcome('/files/report.pdf')).toBe('ran');
    expect(await outcome('/files/q3%20report.pdf?from=/.cache')).toBe('ran');
    expect(await outcome('/files/.npmrc')).toBe('blocked');
    expect(await outcome('/files%2F..%2Fconfig')).toBe('blocked');
    expect(await outcome('/files/%2e%2e/%2econfig')).toBe('blocked');
    expect(await outcome('/files/sub/../.git/HEAD')).toBe('blocked');
  });
});

describe('return the continuation', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), onError: (e: any) => events.push({ error: String(e?.message ?? e) }), blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });

  it('return with call is checked: an argument, and nothing else', () => {
    expect(patchProblem([{ op: 'return', call: 'arg:1' }], { entry: true, exit: false })).toBeNull();
    expect(patchProblem([{ op: 'return', call: 'next' }], { entry: true, exit: false })).toMatch(/call must name an argument/);
    expect(patchProblem([{ op: 'return', call: 'arg:1', value: 1 }], { entry: true, exit: false })).toMatch(/call or one of value/);
  });

  it('calls the function or callback the caller passed, not a value an earlier operation set', async () => {
    const { name, exports: m } = load(`
      exports.f = function f(other, next) { return 'body'; };
    `);
    let calledOther = 0;
    let calledNext = 0;
    const other = () => { calledOther++; return 'other'; };
    const next = (...a: unknown[]) => { calledNext++; return a.length === 0 ? 'next' : 'callback'; };
    const rule = (last: unknown) => ({
      id: 'swap', probe: { package: name, function: 'exports.f' }, mode: 'block', action: 'patch',
      check: { on: 'arg:0', type: 'present' },
      patch: [{ op: 'set', at: 'arg:1', from: 'arg:0' }, last],
    });
    expect(activateProbeRules([rule({ op: 'return', call: 'arg:1' })]).rejected).toEqual([]);
    expect(m.f(other, next)).toBe('next');
    deactivateProbeRules();
    expect(activateProbeRules([rule({ op: 'callback_error', callback: 'arg:1', message: 'refused' })]).rejected).toEqual([]);
    m.f(other, next);
    await Promise.resolve();
    expect(calledNext).toBe(2);
    expect(calledOther).toBe(0);
  });

  it('the throttle hands a job it must not hold on to proceed()', async () => {
    // The throttle queues every job itself, so the proceed() callback a caller gave never runs.
    const { name, exports: throttle } = load(`
      exports.schedule = function schedule(job, proceed) { return 'queued ' + job.kind; };
    `);
    const rule = {
      id: 'pass-through', probe: { package: name, function: 'exports.schedule', versions: '1.0.0' }, mode: 'block', action: 'patch',
      check: { any: [{ on: 'arg:0.priority', type: 'equals', value: 'urgent' }, { on: 'arg:0.flags.noQueue', type: 'truthy' }] },
      patch: [{ op: 'return', call: 'arg:1' }],
    };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    let proceeded = 0;
    const proceed = function (this: unknown, ...args: unknown[]) { proceeded++; return `proceeded with ${args.length} and ${this === undefined ? 'no this' : 'a this'}`; };
    const results: unknown[] = [];
    run(() => results.push(throttle.schedule({ kind: 'mail', priority: 'normal', flags: {} }, proceed)));
    run(() => results.push(throttle.schedule({ kind: 'page', priority: 'urgent', flags: {} }, proceed)));
    run(() => results.push(throttle.schedule({ kind: 'sync', priority: 'low', flags: { noQueue: 1 } }, proceed)));
    expect(results).toEqual(['queued mail', 'proceeded with 0 and no this', 'proceeded with 0 and no this']);
    expect(proceeded).toBe(2);
    // An error from proceed() comes out of the call.
    expect(() => runInProbeRequest({ method: 'POST', path: '/' }, () => throttle.schedule({ kind: 'x', priority: 'urgent' }, () => { throw new Error('proceed failed'); }))).toThrow('proceed failed');
    // A callback that is not a function: no patch, the call runs as written.
    let result: unknown;
    run(() => { result = throttle.schedule({ kind: 'report', priority: 'urgent' }, 42); });
    expect(result).toBe('queued report');
  });
});

describe('token views', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    configureProbes({ report: () => {}, blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
  });
  const b64u = (s: string) => Buffer.from(s).toString('base64url');
  const jwt = (header: unknown, sig = 'c2ln') => `${b64u(JSON.stringify(header))}.${b64u('{"sub":"a"}')}.${sig}`;
  const PEM = '/-----BEGIN (?:(?:RSA |EC |DSA )?(?:PUBLIC|PRIVATE) KEY|CERTIFICATE)-----/';
  const RSA_PUBLIC = '-----BEGIN RSA PUBLIC KEY-----\nMIIBCgKCAQEA\n-----END RSA PUBLIC KEY-----\n';

  it('jwtHeader reads the decoded header as Node decodes it; text reads binary data as UTF-8', () => {
    const alg = (value: unknown) => ({ on: 'arg:0', view: 'jwtHeader.alg', type: 'equals', value });
    expect(checkProblem(alg('HS256'))).toBeNull();
    expect(checkProblem({ ...alg('x'), view: 'jwtHeader.*' })).toMatch(/no empty segment/);
    expect(checkProblem({ ...alg('x'), view: 'jwt.alg' })).toMatch(/view is one of/);
    expect(t(alg('HS256'), [jwt({ alg: 'HS256' })])).toBe(true);
    expect(t(alg('none'), [Buffer.from(jwt({ alg: 'none' }, ''))])).toBe(true);
    // Characters outside the alphabet are skipped, as Node's decoder skips them.
    const header = b64u('{"alg":"none"}');
    expect(t(alg('none'), [`${header.slice(0, 3)}!*${header.slice(3)}.e30.`])).toBe(true);
    // Each byte is the character of that code, as Node's latin1 decodes it: 0x80-0x9F too.
    const high = Buffer.concat([Buffer.from('{"alg":"'), Buffer.from([0x80, 0x9f, 0xff]), Buffer.from('"}')]).toString('base64url');
    expect(t(alg('\u0080\u009f\u00ff'), [`${high}.e30.`])).toBe(true);
    const wide = b64u(JSON.stringify({ alg: 'none', pad: 'p'.repeat(40_000) }));
    expect(t(alg('none'), [`${wide}.e30.`])).toBe(true);
    expect(t({ on: 'arg:0', view: 'jwtHeader', type: 'absent' }, ['not-a-token'])).toBe(true);
    expect(t({ on: 'arg:0', view: 'jwtHeader', type: 'absent' }, [`${b64u('[1]')}.e30.`])).toBe(true);
    expect(t({ on: 'arg:0', view: 'jwtHeader', type: 'absent' }, [{ alg: 'none' }])).toBe(true);
    expect(t({ on: 'arg:0', view: 'text', type: 'regex', value: PEM }, [Buffer.from(RSA_PUBLIC)])).toBe(true);
    expect(t({ on: 'arg:0', view: 'text', type: 'regex', value: PEM }, ['shared-secret'])).toBe(false);
    // The text view reads binary data of any length, as a regex reads text.
    expect(t({ on: 'arg:0', view: 'text', type: 'regex', value: PEM }, [Buffer.alloc(70_000)])).toBe(false);
    expect(t({ on: 'arg:0', view: 'text', type: 'regex', value: PEM }, [Buffer.alloc(10 * 1024 * 1024)])).toBe(false);
    expect(t({ on: 'arg:0', view: 'text', type: 'regex', value: PEM }, [Buffer.concat([Buffer.alloc(10 * 1024 * 1024), Buffer.from(RSA_PUBLIC)])])).toBe(true);
    // A token of any length: its header is read up to the first ".".
    expect(t(alg('none'), [`${b64u('{"alg":"none"}')}.${'e'.repeat(10 * 1024 * 1024)}.`])).toBe(true);
  });

  it('text and jwtHeader read only real binary data, through the platform\'s getters', () => {
    let calls = 0;
    class LookAlike {
      length = 3e8;
      get byteLength() { calls++; return 3e8; }
      get buffer() { calls++; return new ArrayBuffer(8); }
    }
    const text = { on: 'arg:0', view: 'text', type: 'regex', value: '/a/' };
    const alg = { on: 'arg:0', view: 'jwtHeader.alg', type: 'equals', value: 'none' };
    const field = { on: 'arg:0', read: 'uint8@0', type: 'equals', value: 0 };
    const started = performance.now();
    for (const v of [new LookAlike(), Object.assign(Object.create(ArrayBuffer.prototype), { length: 3e8 })]) {
      expect(t(text, [v])).toBeUndefined();
      expect(t(alg, [v])).toBeUndefined();
      expect(t(field, [v])).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(500);
    expect(calls).toBe(0);
    // A view's own buffer and length getters are not the platform's: they are not asked either.
    const buffer = Buffer.from('a');
    Object.defineProperty(buffer, 'byteLength', { get() { calls++; return 3e8; } });
    Object.defineProperty(buffer, 'buffer', { get() { calls++; return new ArrayBuffer(3e8); } });
    expect(t(text, [buffer])).toBe(true);
    expect(t(text, [new DataView(new TextEncoder().encode('xa').buffer, 1)])).toBe(true);
    expect(t(text, [new TextEncoder().encode('a').buffer])).toBe(true);
    expect(calls).toBe(0);
  });

  it('an elliptic-curve token is never checked against a plain string secret', () => {
    const { name, exports: tokens } = load(`
      exports.check = function check(token, key, settings) { return 'checked'; };
    `);
    const rule = { id: 'ec-with-secret', probe: { package: name, function: 'exports.check' }, mode: 'block', check: { all: [
      { on: 'arg:0', view: 'jwtHeader.alg', type: 'regex', value: '/^ES(?:256|384|512)$/' },
      { not: { on: 'arg:1', view: 'text', type: 'regex', value: PEM } },
      { not: { on: 'arg:2.allow', type: 'present' } },
    ] } };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    expect(run(() => tokens.check(jwt({ alg: 'ES256' }), RSA_PUBLIC.replace(/RSA /g, '')))).toBe('ran');
    expect(run(() => tokens.check(jwt({ alg: 'HS512' }), 'team-secret'))).toBe('ran');
    expect(run(() => tokens.check(jwt({ alg: 'ES384' }), 'team-secret', { allow: ['ES384'] }))).toBe('ran');
    expect(run(() => tokens.check(jwt({ alg: 'ES384' }), 'team-secret'))).toBe('blocked');
    expect(run(() => tokens.check(Buffer.from(jwt({ alg: 'ES512', typ: 'JWT' })), Buffer.from('team-secret')))).toBe('blocked');
  });

  it('a key id names no path, a token names no key URL, and an asymmetric check takes no secret key', () => {
    const { createSecretKey, generateKeyPairSync } = require('node:crypto') as typeof import('node:crypto');
    const { name, exports: m } = load(`
      exports.pickKey = function pickKey(token, keyring) { return keyring.default; };
      exports.verifyAsymmetric = function verifyAsymmetric(token, key) { return key !== undefined; };
    `);
    const rules = [
      { id: 'kid', probe: { package: name, function: 'exports.pickKey' }, mode: 'block', check: { any: [
        { on: 'arg:0', view: 'jwtHeader.kid', type: 'regex', value: '/\\.\\.|[\\/\\\\]/' },
        { on: 'arg:0', view: 'jwtHeader.jku', type: 'present' },
      ] } },
      { id: 'secret-key', probe: { package: name, function: 'exports.verifyAsymmetric' }, mode: 'block', check: { all: [
        { on: 'arg:1', type: 'brand', value: 'KeyObject' }, { on: 'arg:1.type', type: 'equals', value: 'secret' },
      ] } },
    ];
    expect(activateProbeRules(rules).rejected).toEqual([]);
    const keyring = { default: 'k' };
    expect(run(() => m.pickKey(jwt({ alg: 'EdDSA', kid: 'signing-2' }), keyring))).toBe('ran');
    expect(run(() => m.pickKey(jwt({ alg: 'EdDSA', kid: '../../keys/any' }), keyring))).toBe('blocked');
    expect(run(() => m.pickKey(jwt({ alg: 'EdDSA', kid: 'dir\\key' }), keyring))).toBe('blocked');
    expect(run(() => m.pickKey(jwt({ alg: 'EdDSA', jku: 'https://keys.example.test/set.json' }), keyring))).toBe('blocked');
    const { publicKey } = generateKeyPairSync('ed25519');
    expect(run(() => m.verifyAsymmetric(jwt({ alg: 'EdDSA' }), publicKey))).toBe('ran');
    expect(run(() => m.verifyAsymmetric(jwt({ alg: 'EdDSA' }), createSecretKey(Buffer.from('0123456789abcdef'))))).toBe('blocked');
    // A look-alike that only says it is secret is not a KeyObject.
    expect(run(() => m.verifyAsymmetric(jwt({ alg: 'EdDSA' }), { type: 'secret' }))).toBe('ran');
  });
});
