import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { checkProblem, compileCheck, stoppedAtLimit } from '../../src/protect/probes/checks.js';
import { compilePatch, patchProblem } from '../../src/protect/probes/patch.js';
import { mergeSite } from '../../src/protect/probes/site-merge.js';
import { resetProbeGlobals } from './helpers.js';

// Primitives a rule may need: each is tested on its own, then on a small made-up function that uses it.

let module = 0;
function load(source: string, returnProbes = false): any {
  const name = `mock-reusable-${++module}`;
  const dir = `/app/node_modules/${name}`;
  const code = transformProbes(source, { file: `${dir}/index.js`, package: { name, version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true, returnProbes })!.code;
  const mod = { exports: {} as any };
  runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);
  return { name, exports: mod.exports };
}

const t = (check: unknown, args: unknown[], self?: unknown, left = 100_000) => compileCheck(check).test(args, self, undefined, { left });

function run(fn: () => unknown): 'ran' | 'blocked' {
  try {
    runInProbeRequest({ method: 'POST', path: '/' }, fn);
    return 'ran';
  } catch (err: any) {
    if (err?.code === 'PATCHSTACK_PROBE_BLOCKED') return 'blocked';
    throw err;
  }
}

let events: any[];
beforeEach(() => {
  resetProbeGlobals();
  deactivateProbeRules();
  events = [];
  configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false, trustProxy: false, site: mergeSite({}) });
});

describe('an AbortSignal read through the platform getters', () => {
  it('reads aborted and reason of a real signal, and nothing of a look-alike', () => {
    const live = new AbortController();
    const done = new AbortController();
    done.abort(new Error('stop'));
    const aborted = { on: 'arg:0.aborted', type: 'truthy' };
    expect(checkProblem(aborted)).toBeNull();
    expect(t(aborted, [live.signal])).toBe(false);
    expect(t(aborted, [done.signal])).toBe(true);
    expect(t({ on: 'arg:0.reason.message', type: 'equals', value: 'stop' }, [done.signal])).toBe(true);
    expect(t({ on: 'this.signal.aborted', type: 'truthy' }, [], { signal: done.signal })).toBe(true);
    // Something that only claims to be a signal: the platform getter refuses it, and nothing else runs.
    let ran = 0;
    const claim = Object.create(AbortSignal.prototype);
    expect(t(aborted, [claim])).toBeUndefined();
    const getter = { get aborted() { ran++; return true; } };
    expect(t(aborted, [getter])).toBeUndefined();
    expect(t(aborted, [new Proxy(done.signal, { get() { ran++; return true; } })])).toBeUndefined();
    expect(ran).toBe(0);
  });

  it('reads a signal only as the platform made it: its own state keys as data, its prototype the platform one', () => {
    const aborted = { on: 'arg:0.aborted', type: 'truthy' };
    const done = new AbortController();
    done.abort('stop');
    // Every kind of signal the platform makes is read.
    expect(t(aborted, [AbortSignal.abort()])).toBe(true);
    expect(t(aborted, [AbortSignal.timeout(60_000)])).toBe(false);
    expect(t(aborted, [AbortSignal.any([done.signal])])).toBe(true);
    expect(t({ on: 'arg:0.reason', type: 'equals', value: 'stop' }, [done.signal])).toBe(true);
    // The platform getter reads the signal's state under symbol keys: an object that puts getters there
    // would have them run by the platform's own getter. It is not read, and nothing of it runs.
    let ran = 0;
    const real = new AbortController().signal;
    for (const symbols of [Object.getOwnPropertySymbols(real), Object.getOwnPropertySymbols(real).slice(-3)]) {
      const lookalike = Object.create(AbortSignal.prototype);
      for (const symbol of symbols) Object.defineProperty(lookalike, symbol, { get() { ran++; return true; } });
      expect(t(aborted, [lookalike])).toBeUndefined();
      expect(t({ on: 'arg:0.reason', type: 'present' }, [lookalike])).toBeUndefined();
    }
    // A real signal whose state key was replaced by a getter, or one with a prototype of its own.
    const changed = new AbortController().signal;
    for (const symbol of Object.getOwnPropertySymbols(changed)) Object.defineProperty(changed, symbol, { get() { ran++; return true; } });
    expect(t(aborted, [changed])).toBeUndefined();
    const reparented = new AbortController().signal;
    Object.setPrototypeOf(reparented, Object.create(AbortSignal.prototype, { aborted: { get() { ran++; return true; } } }));
    expect(t(aborted, [reparented])).toBeUndefined();
    // A proxy on the prototype chain is never asked.
    const traps = { getPrototypeOf() { ran++; return AbortSignal.prototype; }, getOwnPropertyDescriptor() { ran++; return undefined; }, get() { ran++; return true; } };
    expect(t(aborted, [Object.create(new Proxy(AbortSignal.prototype, traps))])).toBeUndefined();
    expect(ran).toBe(0);
  });

  it('a poller handed an aborted signal returns through its callback before it polls', () => {
    const { name, exports: m } = load(`
      exports.Poller = class Poller {
        constructor(signal) { this.signal = signal; this.polled = 0; }
        tick(sources, done) {
          for (const s of sources) this.polled++;
          return 'polled';
        }
      };
    `);
    const rule = { id: 'poll-abort', probe: { package: name, versions: '1.0.0', function: 'Poller.tick' }, action: 'patch', mode: 'block',
      check: { on: 'this.signal.aborted', type: 'truthy' }, patch: [{ op: 'return', call: 'arg:1' }] };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    const done = new AbortController();
    done.abort();
    const stopped = new m.Poller(done.signal);
    let called = 0;
    run(() => stopped.tick([1, 2, 3], () => { called++; return 'stopped'; }));
    expect(stopped.polled).toBe(0);
    expect(called).toBe(1);
    const going = new m.Poller(new AbortController().signal);
    run(() => going.tick([1, 2, 3], () => {}));
    expect(going.polled).toBe(3);
  });
});

describe('reset: a count another call clears', () => {
  // State leaves outside the runtime: one store per scope owner, as the runtime keeps them.
  const context = () => {
    const stores = new Map<unknown, Map<string, unknown>>();
    return {
      stores,
      store: (scope: string, self: unknown, create = true) => {
        const owner = scope === 'request' ? 'request' : self;
        if (!stores.has(owner) && create) stores.set(owner, new Map());
        return stores.get(owner) ?? null;
      },
      marks: (scope: string, self: unknown, key: string) => stores.get(scope === 'request' ? 'request' : self)?.get(key) ?? null,
    };
  };
  const test = (ctx: object, check: unknown, self: unknown, args: unknown[] = []) => compileCheck(check).test(args, self, undefined, { left: 100_000, context: ctx });
  const count = { on: 'this', type: 'calls', key: 'parts', scope: 'instance', value: 2 };
  const reset = { on: 'this', type: 'reset', key: 'parts', scope: 'instance' };

  it('is a state leaf with a key and a scope, and no value', () => {
    expect(checkProblem(reset)).toBeNull();
    expect(checkProblem({ any: [reset, { on: 'arg:0', type: 'present' }] })).toBeNull();
    expect(checkProblem({ ...reset, value: 1 })).toMatch(/takes no value/);
    expect(checkProblem({ on: 'this', type: 'reset', scope: 'instance' })).toMatch(/needs a key/);
    expect(checkProblem({ on: 'this', type: 'reset', key: 'parts' })).toMatch(/needs scope/);
    expect(checkProblem({ all: [reset, { on: 'arg:0', type: 'present' }] })).toMatch(/goes at the top/);
    expect(checkProblem({ not: reset })).toMatch(/goes at the top/);
    expect(checkProblem({ ...reset, on: 'arg:0.*' })).toMatch(/no \* or \*\*/);
    expect(checkProblem({ ...reset, ref: 'arg:0' })).toMatch(/takes no ref/);
    expect(checkProblem({ ...reset, view: 'text' })).toMatch(/takes no view/);
  });

  it('starts the count again for that object only, and never holds', () => {
    const ctx = context();
    const a = {};
    const b = {};
    expect(test(ctx, count, a)).toBe(false);
    expect(test(ctx, count, a)).toBe(false);
    expect(test(ctx, count, b)).toBe(false);
    expect(test(ctx, count, b)).toBe(false);
    expect(test(ctx, reset, a)).toBe(false);
    expect(test(ctx, count, a)).toBe(false);
    expect(test(ctx, count, a)).toBe(false);
    expect(test(ctx, count, a)).toBe(true);
    // The other object's count was not cleared.
    expect(test(ctx, count, b)).toBe(true);
    // A reset with nothing kept makes no state; one with no object to keep state on decides nothing.
    const c = {};
    expect(test(ctx, reset, c)).toBe(false);
    expect(ctx.stores.has(c)).toBe(false);
    expect(test(ctx, reset, undefined)).toBe(false);
    expect(test({}, reset, a)).toBe(false);
  });

  it('clears a sum, a kept value and marks too, and only under its own key', () => {
    const ctx = context();
    const self = {};
    test(ctx, { on: 'arg:0', type: 'total', key: 'sum', scope: 'instance', value: 10 }, self, [8]);
    test(ctx, { on: 'arg:0', type: 'remember', key: 'kind', scope: 'instance' }, self, ['open']);
    test(ctx, { on: 'arg:0', type: 'mark', key: 'seen', scope: 'instance' }, self, ['id-1']);
    const store = ctx.stores.get(self)!;
    expect([...store.keys()].sort()).toEqual(['kind', 'seen', 'sum']);
    test(ctx, { on: 'this', type: 'reset', key: 'sum', scope: 'instance' }, self);
    test(ctx, { on: 'this', type: 'reset', key: 'seen', scope: 'instance' }, self);
    expect([...store.keys()]).toEqual(['kind']);
    expect(test(ctx, { on: 'arg:0', type: 'total', key: 'sum', scope: 'instance', value: 10 }, self, [8])).toBe(false);
    expect(test(ctx, { on: 'arg:0', type: 'marked', key: 'seen', scope: 'instance' }, self, ['id-1'])).toBe(false);
  });

  it('a batcher limits the items of one batch, not of the whole queue', () => {
    const { name, exports: m } = load(`
      exports.Batcher = class Batcher {
        constructor() { this.items = []; this.batches = 0; }
        add(item) { this.items.push(item); }
        close() { this.batches++; this.items = []; }
        push(items) { for (const i of items) { if (i === ';') this.close(); else this.add(i); } return this.batches; }
      };
    `);
    const target = (fn: string) => ({ package: name, versions: '1.0.0', function: fn });
    const rules = [
      { id: 'count', probe: target('Batcher.add'), mode: 'block', check: { on: 'this', type: 'calls', key: 'batchItems', scope: 'instance' } },
      { id: 'clear', probe: target('Batcher.close'), mode: 'block', check: { on: 'this', type: 'reset', key: 'batchItems', scope: 'instance' } },
      { id: 'limit', probe: target('Batcher.push'), mode: 'block', check: { on: '$instance.batchItems', type: 'greaterThan', value: 100 } },
    ];
    expect(activateProbeRules(rules).rejected).toEqual([]);
    const b = new m.Batcher();
    // Fifty batches of 90 items each, pushed one batch at a time: never more than 100 in one batch.
    for (let i = 0; i < 50; i++) expect(run(() => b.push([...'x'.repeat(90), ';']))).toBe('ran');
    expect(b.batches).toBe(50);
    // One batch of 150 items, in two pushes: the second is refused.
    expect(run(() => b.push([...'x'.repeat(150)]))).toBe('ran');
    expect(run(() => b.push(['x', ';']))).toBe('blocked');
  });
});

describe('use once: marked before mark in one check', () => {
  const context = () => {
    const store = new Map<unknown, unknown>();
    return { store: () => store, marks: (_scope: string, _self: unknown, key: string) => store.get(key) ?? null };
  };
  const test = (ctx: object, check: unknown, args: unknown[], left = 100_000) => compileCheck(check).test(args, undefined, undefined, { left, context: ctx });
  const mark = { on: 'arg:0', type: 'mark', key: 'claimed', scope: 'request' };
  const marked = { on: 'arg:0', type: 'marked', key: 'claimed', scope: 'request' };
  const once = { any: [mark, marked] };

  it('passes a value the first time and holds every time after, by identity or by scalar value', () => {
    expect(checkProblem(once)).toBeNull();
    const ctx = context();
    const value = {};
    expect(test(ctx, once, [value])).toBe(false);
    expect(test(ctx, once, [value])).toBe(true);
    expect(test(ctx, once, [value])).toBe(true);
    // Another object, even an equal one, is its own first use.
    expect(test(ctx, once, [{}])).toBe(false);
    expect(test(ctx, once, ['id-1'])).toBe(false);
    expect(test(ctx, once, ['id-1'])).toBe(true);
    expect(test(ctx, once, ['id-2'])).toBe(false);
  });

  it('keeps the marks after the check, in the order reached, whatever the order written', () => {
    const ctx = context();
    const value = {};
    // marked written first: on a first use it finds nothing, and the mark after it still keeps the value.
    const reversed = { any: [{ ...mark }, { all: [{ on: 'arg:1', type: 'equals', value: 'reuse' }, marked] }] };
    expect(checkProblem(reversed)).toBeNull();
    expect(test(ctx, reversed, [value, 'reuse'])).toBe(false);
    expect(test(ctx, reversed, [value, 'other'])).toBe(false);
    expect(test(ctx, reversed, [value, 'reuse'])).toBe(true);
  });

  it('a mark cut short or out of budget is recorded after the check too, and leaves a later miss unknown', () => {
    const ctx = context();
    // Out of budget: this call's own marked is decided by what earlier calls kept, not by its own mark.
    expect(test(ctx, once, [{}], 0)).toBeUndefined();
    expect(test(ctx, marked, [{}])).toBeUndefined();
    const other = context();
    expect(test(other, { any: [{ on: 'arg:1', type: 'present' }, mark] }, [{}, 1])).toBe(true);
    expect(test(other, marked, [{}])).toBeUndefined();
  });

  it('counters still change as they are reached: a later leaf of the same check reads the new count', () => {
    const ctx = context();
    const check = { any: [{ on: 'arg:0', type: 'calls', key: 'n', scope: 'request' }, { on: '$request.n', type: 'greaterThan', value: 1 }] };
    const kept = { ...ctx, kept: (_kind: string, name: string) => (ctx.store().has(name) ? ctx.store().get(name) : undefined) };
    expect(test(kept, check, [1])).toBe(false);
    expect(test(kept, check, [1])).toBe(true);
  });

  it('a checkout refuses a voucher two lines of one order share', () => {
    const { name, exports: m } = load(`
      exports.redeem = function redeem(voucher) { if (typeof voucher !== 'object' || voucher === null) throw new Error('not a voucher'); return voucher; };
      exports.checkout = function checkout(lines) { const vouchers = new Map(); return lines.map((n) => exports.redeem(vouchers.get(n) ?? vouchers.set(n, { code: 'v' + n }).get(n))); };
    `);
    const rule = { id: 'claim', probe: { package: name, function: 'exports.redeem' }, mode: 'block', check: once };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    expect(run(() => m.checkout([1, 2, 3]))).toBe('ran');
    expect(run(() => m.checkout([1, 2, 1]))).toBe('blocked');
    // Claims are per request: the same lines in the next request are first uses again.
    expect(run(() => m.checkout([1, 2]))).toBe('ran');
    expect(events.filter((e) => e.blocked === true)).toHaveLength(1);
  });
});

describe('$addedKeys: the keys a polluted prototype adds', () => {
  const withAdded = <T>(proto: object, keys: Record<string, PropertyDescriptor>, fn: () => T): T => {
    Object.defineProperties(proto, keys);
    try {
      return fn();
    } finally {
      for (const key of Object.keys(keys)) delete (proto as any)[key];
    }
  };
  const data = (value: unknown) => ({ value, enumerable: true, configurable: true, writable: true });
  const any = { on: '$addedKeys.Object', type: 'count', value: 0 };
  const notName = { on: '$addedKeys.Object', type: 'count', value: 0, where: { on: 'item', type: 'regex', value: '/[()=,{}\\[\\]\\/\\s]/' } };

  it('is a count, with a where on each key, and nothing else', () => {
    expect(checkProblem(any)).toBeNull();
    expect(checkProblem(notName)).toBeNull();
    expect(checkProblem({ on: '$addedKeys.Array', type: 'count', value: 2 })).toBeNull();
    expect(checkProblem({ on: '$addedKeys.Object', type: 'present' })).toMatch(/is a count/);
    expect(checkProblem({ on: '$addedKeys.Function', type: 'count', value: 0 })).toMatch(/\$request.<key> or \$instance.<key>/);
    expect(checkProblem({ ...any, key: 'k' })).toMatch(/takes no key/);
    expect(checkProblem({ on: 'arg:0', type: 'equals', ref: '$addedKeys.Object' })).toMatch(/only as on/);
  });

  it('lists the enumerable keys added since load, without reading them', () => {
    expect(t(any, [])).toBe(false);
    expect(t({ on: '$addedKeys.Array', type: 'count', value: 0 }, [])).toBe(false);
    let read = 0;
    // Answers are taken while the prototype is changed and compared after, so the test's own code does not
    // meet the added keys.
    const answers = withAdded(Object.prototype, { plain: data(1), 'a b': { get() { read++; return 1; }, enumerable: true, configurable: true }, hidden: { value: 1, enumerable: false, configurable: true } }, () => [
      t(any, []), t({ ...any, value: 1 }, []), t({ ...any, value: 2 }, []), t(notName, []),
      t({ on: '$addedKeys.Array', type: 'count', value: 0 }, []),
      // A step of budget per key: unknown when it runs out.
      t(any, [], undefined, 1),
    ]);
    expect(answers).toEqual([true, true, false, true, false, undefined]);
    expect(read).toBe(0);
    expect(withAdded(Array.prototype, { extra: data(1) }, () => t({ on: '$addedKeys.Array', type: 'count', value: 0 }, []))).toBe(true);
    expect(t(any, [])).toBe(false);
  });

  it('stops at a bound past 1024 keys on the prototype, which a block rule blocks on', () => {
    const keys = Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`k${i}`, data(i)]));
    const answer = withAdded(Array.prototype, keys, () => {
      const budget: any = { left: 100_000 };
      const verdict = compileCheck({ on: '$addedKeys.Array', type: 'count', value: 0 }).test([], undefined, undefined, budget);
      return { verdict, bound: stoppedAtLimit(budget) };
    });
    expect(answer).toEqual({ verdict: undefined, bound: true });
  });

  it('a query builder that copies inherited column keys refuses a key that is not a name', () => {
    const { name, exports: m } = load(`
      exports.select = function select(table, options) {
        const columns = {};
        for (const key in options.columns) columns[key] = options.columns[key];
        return table + ':' + Object.keys(columns).join(',');
      };
    `);
    const rule = { id: 'columns', probe: { package: name, function: 'exports.select' }, mode: 'block', check: notName };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    expect(run(() => m.select('t', { columns: { a: 1 } }))).toBe('ran');
    expect(withAdded(Object.prototype, { total: data(1) }, () => run(() => m.select('t', { columns: {} })))).toBe('ran');
    expect(withAdded(Object.prototype, { 'a){': data(1) }, () => run(() => m.select('t', { columns: {} })))).toBe('blocked');
    expect(run(() => m.select('t', { columns: {} }))).toBe('ran');
  });
});

describe('delete and append on a fetch Headers', () => {
  const entry = { entry: true, exit: false };
  const exit = { entry: false, exit: true };

  it('validates append and keeps it in place', () => {
    expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'vary', value: 'Accept', in_place: true }], entry)).toBeNull();
    expect(patchProblem([{ op: 'append', at: 'return.headers', name: 'vary', from: 'return.status', in_place: true }], exit)).toBeNull();
    expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'vary', value: 'Accept' }], entry)).toMatch(/in place/);
    expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'a b', value: 'x', in_place: true }], entry)).toMatch(/header name/);
    expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'a', value: 'x\r\ny', in_place: true }], entry)).toMatch(/header value/);
    expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'a', in_place: true }], entry)).toMatch(/exactly one/);
    expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'a', value: 'x', from: 'arg:1', in_place: true }], entry)).toMatch(/exactly one/);
    expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'a', value: 'x', in_place: true, keys: ['a'] }], entry)).toMatch(/unknown field/);
  });

  const runOps = (ops: unknown[], args: unknown[]) => {
    try {
      return compilePatch(ops).run({ args, self: undefined, ret: undefined, site: 'R1', budget: { left: 10_000 } });
    } catch (error: any) {
      return error.message as string;
    }
  };

  it('never asks a proxy whether it is a Headers, on the value or on its prototype chain', () => {
    let traps = 0;
    const handler = {
      getPrototypeOf(target: object) { traps++; return Reflect.getPrototypeOf(target); },
      get(target: object, key: PropertyKey, receiver: unknown) { traps++; return Reflect.get(target, key, receiver); },
    };
    const append = [{ op: 'append', at: 'arg:0', name: 'x', value: 'y', in_place: true }];
    const remove = [{ op: 'delete', at: 'arg:0', keys: ['a'], in_place: true }];
    for (const make of [() => new Proxy(new Headers({ a: '1' }), handler), () => Object.create(new Proxy(Headers.prototype, handler))]) {
      // A proxy itself is never changed; a value with one on its chain is not a Headers.
      expect(runOps(append, [make()])).toMatch(/not a Headers|is a proxy/);
      runOps(remove, [make()]);
    }
    expect(traps).toBe(0);
    // A subclass of the platform's Headers is one, changed through the platform's methods, not its own.
    class Own extends Headers {
      override has(n: string) { traps++; return super.has(n); }
      override delete(n: string) { traps++; super.delete(n); }
    }
    const own = new Own({ a: '1' });
    const result = runOps(remove, [own]) as any;
    result.commit();
    expect(Headers.prototype.has.call(own, 'a')).toBe(false);
    expect(traps).toBe(0);
  });

  it('a delete patch on an ordinary object does not test it as a Headers by a thrown error', () => {
    // A brand check that throws builds its error through the global TypeError, which an application may
    // have replaced: an ordinary object is told apart by its prototype chain, with nothing thrown.
    const Platform = globalThis.TypeError;
    let built = 0;
    globalThis.TypeError = class extends Platform { constructor(...args: any[]) { super(...args); built++; } } as any;
    let results: any[];
    try {
      results = [{ a: 1, b: 2 }, { b: 1 }, Object.create(null), [1, 2], new Map()].map((o) => runOps([{ op: 'delete', at: 'arg:0', keys: ['a'], in_place: true }], [o]));
    } finally {
      globalThis.TypeError = Platform;
    }
    expect(built).toBe(0);
    expect(results[0].changes).toMatchObject([{ op: 'delete', after: '(removed)' }]);
    expect(results[1].changes).toEqual([]);
  });

  it('appends only a value the platform keeps as it is, checked at load and on each call', () => {
    for (const value of ['caf\u20ac', 'a\u0100', 'x\u007f', ' lead', 'trail\t', 'nbsp\u00a0']) {
      expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'x', value, in_place: true }], entry)).toMatch(/header value/);
    }
    for (const value of ['', 'caf\u00e9', 'a\tb c', '\u0080\u00ff']) {
      expect(patchProblem([{ op: 'append', at: 'arg:0', name: 'x', value, in_place: true }], entry)).toBeNull();
    }
    // A value from the call that the platform would refuse fails the patch before anything changes.
    const h = new Headers({ a: '1' });
    const ops = [{ op: 'delete', at: 'arg:0', keys: ['a'], in_place: true }, { op: 'append', at: 'arg:0', name: 'x', from: 'arg:1', in_place: true }];
    expect(runOps(ops, [h, 'caf\u20ac'])).toMatch(/not a header value/);
    expect(h.get('a')).toBe('1');
    const done = runOps(ops, [h, 'caf\u00e9']) as any;
    done.commit();
    expect([h.get('a'), h.has('x')]).toEqual([null, true]);
  });

  it('a change the platform still refuses at commit fails the patch, and none of its changes is made', async () => {
    // A platform append that refuses everything, taken at load by a fresh copy of the module.
    const append = Headers.prototype.append;
    let fresh: typeof import('../../src/protect/probes/patch.js');
    Headers.prototype.append = function () { throw new TypeError('refused'); };
    try {
      vi.resetModules();
      fresh = await import('../../src/protect/probes/patch.js');
    } finally {
      Headers.prototype.append = append;
      vi.resetModules();
    }
    const h = new Headers({ a: '1' });
    const target = { b: 1 };
    const result = fresh.compilePatch([
      { op: 'set', at: 'arg:1.b', value: 2, in_place: true },
      { op: 'delete', at: 'arg:0', keys: ['a'], in_place: true },
      { op: 'append', at: 'arg:0', name: 'x', value: 'y', in_place: true },
    ]).run({ args: [h, target], self: undefined, ret: undefined, site: 'R1', budget: { left: 1000 } });
    expect(() => result.commit()).toThrow(/refuse/);
    expect([h.get('a'), h.has('x'), target.b]).toEqual(['1', false, 1]);
  });

  const relay = `
    exports.relay = function relay(headers) { return [...headers.keys()].join(','); };
    exports.reply = function reply(res) { return res; };
  `;

  it('removes the entries an X-Omit value names, through the platform methods taken at load', () => {
    const { name, exports: m } = load(relay);
    const rule = { id: 'omit', probe: { package: name, versions: '1.0.0', function: 'exports.relay' }, action: 'patch', mode: 'block',
      check: { on: 'arg:0.x-omit', type: 'present' },
      patch: [{ op: 'delete', at: 'arg:0', keys: ['x-omit'], keys_from: 'arg:0.x-omit', in_place: true }] };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    const original = Headers.prototype.delete;
    let replaced = 0;
    Headers.prototype.delete = function (this: Headers, n: string) { replaced++; return original.call(this, n); };
    try {
      const h = new Headers({ 'x-omit': 'X-Draft, X-Trace, not a name', 'x-draft': '1', 'x-trace': 't', accept: '*/*' });
      let seen = '';
      runInProbeRequest({ method: 'GET', path: '/' }, () => { seen = m.relay(h); });
      expect(seen).toBe('accept');
      expect(replaced).toBe(0);
      expect(events.at(-1)).toMatchObject({ patched: true });
      const plain = new Headers({ accept: '*/*', 'x-draft': '1' });
      runInProbeRequest({ method: 'GET', path: '/' }, () => { seen = m.relay(plain); });
      expect(seen).toBe('accept,x-draft');
    } finally {
      Headers.prototype.delete = original;
    }
  });

  it('appends to a response Headers, and leaves an immutable or look-alike one as it is', () => {
    const { name, exports: m } = load(relay, true);
    const rule = { id: 'robots', probe: { package: name, versions: '1.0.0', function: 'exports.reply' }, action: 'patch', mode: 'block',
      check: { not: { on: 'return.headers.x-robots-tag', type: 'regex', value: '/noindex|none/i' } },
      patch: [{ op: 'append', at: 'return.headers', name: 'X-Robots-Tag', value: 'noindex', in_place: true }] };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    const res = new Response('x', { headers: { 'x-robots-tag': 'nofollow' } });
    runInProbeRequest({ method: 'GET', path: '/' }, () => m.reply(res));
    expect(res.headers.get('x-robots-tag')).toBe('nofollow, noindex');
    runInProbeRequest({ method: 'GET', path: '/' }, () => m.reply(res));
    expect(res.headers.get('x-robots-tag')).toBe('nofollow, noindex');
    // A Response.error() keeps its Headers immutable: the patch fails before anything changes.
    const frozen = Response.error();
    runInProbeRequest({ method: 'GET', path: '/' }, () => m.reply(frozen));
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('cannot be changed') });
    expect(frozen.headers.get('x-robots-tag')).toBeNull();
    const lookalike = { headers: { 'x-robots-tag': 'nofollow', append() { throw new Error('ran'); }, has() { return false; } } };
    runInProbeRequest({ method: 'GET', path: '/' }, () => m.reply(lookalike));
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('not a Headers') });
  });
});

describe('copy and merge: a new object in place of a shared one', () => {
  const entry = { entry: true, exit: false };

  it('validates copy and merge', () => {
    expect(patchProblem([{ op: 'copy', at: 'arg:0.headers' }], entry)).toBeNull();
    expect(patchProblem([{ op: 'merge', at: 'arg:0.a', from: 'arg:0.b', keep: 'from' }], entry)).toBeNull();
    expect(patchProblem([{ op: 'merge', at: 'arg:0.a' }], entry)).toMatch(/from/);
    expect(patchProblem([{ op: 'merge', at: 'arg:0.a', from: 'arg:0.b', keep: 'both' }], entry)).toMatch(/keep must be/);
    expect(patchProblem([{ op: 'merge', at: 'arg:0.a', from: 'arg:0.__proto__' }], entry)).not.toBeNull();
    expect(patchProblem([{ op: 'copy', at: 'arg:0', from: 'arg:1' }], entry)).toMatch(/unknown field/);
  });

  it('a mailer that writes into the metadata it was given writes into a copy', () => {
    const { name, exports: m } = load(`
      exports.Mailer = class Mailer {
        constructor(opts) { this.meta = opts.meta || {}; if (opts.sign) this.meta['x-signature'] = opts.sign; }
      };
    `);
    const rule = { id: 'own-meta', probe: { package: name, versions: '1.0.0', function: 'Mailer.constructor' }, action: 'patch', mode: 'block',
      check: { on: 'arg:0.meta', type: 'present' }, patch: [{ op: 'copy', at: 'arg:0.meta' }] };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    const shared = { opts: { meta: { 'x-trace': '1' }, sign: 's1' } };
    let mailer: any;
    runInProbeRequest({ method: 'GET', path: '/' }, () => { mailer = new m.Mailer(shared.opts); });
    expect(mailer.meta).toEqual({ 'x-trace': '1', 'x-signature': 's1' });
    expect(shared.opts.meta).toEqual({ 'x-trace': '1' });
    expect(events.at(-1)).toMatchObject({ patched: true });
    // A proxy or an accessor is not copied: the patch fails and the call runs as it was.
    let trapped = 0;
    const proxied = new Proxy({ a: 1 }, { ownKeys(t) { trapped++; return Reflect.ownKeys(t); } });
    runInProbeRequest({ method: 'GET', path: '/' }, () => { mailer = new m.Mailer({ meta: proxied }); });
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('not a plain object') });
    expect(trapped).toBe(0);
    let read = 0;
    runInProbeRequest({ method: 'GET', path: '/' }, () => { mailer = new m.Mailer({ meta: { get a() { read++; return 1; } } }); });
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('accessor') });
    expect(read).toBe(0);
  });

  it('keeps an object without a prototype without one: a copy, or a merge into it', () => {
    const run1 = (ops: unknown[], args: unknown[]) => compilePatch(ops).run({ args, self: undefined, ret: undefined, site: 'R1', budget: { left: 1000 } });
    const bare = (o: object) => Object.assign(Object.create(null), o);
    const copied = run1([{ op: 'copy', at: 'arg:0' }], [bare({ a: 1 })]).args[0];
    expect(Object.getPrototypeOf(copied)).toBeNull();
    expect('toString' in copied).toBe(false);
    expect({ ...copied }).toEqual({ a: 1 });
    // A merge takes the prototype kind of the object at at, and of from where at holds none.
    const intoBare = run1([{ op: 'merge', at: 'arg:0', from: 'arg:1' }], [bare({ a: 1 }), { b: 2 }]).args[0];
    expect(Object.getPrototypeOf(intoBare)).toBeNull();
    expect({ ...intoBare }).toEqual({ b: 2, a: 1 });
    const intoPlain = run1([{ op: 'merge', at: 'arg:0', from: 'arg:1' }], [{ a: 1 }, bare({ b: 2 })]).args[0];
    expect(Object.getPrototypeOf(intoPlain)).toBe(Object.prototype);
    const fromBare = run1([{ op: 'merge', at: 'arg:0.opts', from: 'arg:1' }], [{}, bare({ b: 2 })]).args[0].opts;
    expect(Object.getPrototypeOf(fromBare)).toBeNull();
  });

  it('merges three option objects field by field in a fixed order', () => {
    const { name, exports: m } = load(`
      exports.layout = function layout(opts) { return { screen: opts.screen, print: opts.print }; };
    `);
    const rule = { id: 'print-styles', probe: { package: name, versions: '1.0.0', function: 'exports.layout' }, action: 'patch', mode: 'block',
      // A screen that is a function is a custom renderer, left as it is.
      check: { on: 'arg:0.screen', type: 'typeof', value: 'function' },
      patch: [
        { op: 'merge', at: 'arg:0.screen', from: 'arg:0.print' },
        { op: 'merge', at: 'arg:0.print', from: 'arg:0.screen', keep: 'from' },
        { op: 'merge', at: 'arg:0.print', from: 'arg:0.base' },
      ] };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    // The three merges as the table above describes them, one after the other.
    const merged = (at: any, from: any, keepFrom = false) => (from === undefined ? at : at === undefined ? { ...from } : keepFrom ? { ...at, ...from } : { ...from, ...at });
    const expected = ({ screen, base, print }: any) => {
      if (typeof screen === 'function') return { screen, print };
      const s = merged(screen, print);
      return { screen: s, print: merged(merged(print, s, true), base) };
    };
    const inputs = [
      { base: { font: 'B', margin: 0 }, print: { font: 'P', color: 'gray' }, screen: { font: 'S' } },
      { print: { font: 'P' } },
      { screen: { font: 'S' } },
      { base: { font: 'B' } },
      {},
      { screen: () => 'canvas', print: { font: 'P' } },
    ];
    for (const input of inputs) {
      const given = { ...input };
      const before = JSON.stringify(input);
      let out: any;
      runInProbeRequest({ method: 'GET', path: '/' }, () => { out = m.layout(given); });
      expect(out).toEqual(expected(input));
      // The caller's options are left as they were: the patch works on copies.
      expect(JSON.stringify(given)).toBe(before);
    }
  });
});

describe('filter: an array without the elements a check holds for', () => {
  const entry = { entry: true, exit: false };
  const privateField = { on: 'item.0', type: 'regex', value: '/^(?:ssn|pin)$/i' };

  it('validates filter and its where', () => {
    expect(patchProblem([{ op: 'filter', at: 'arg:0', where: privateField }], entry)).toBeNull();
    expect(patchProblem([{ op: 'filter', at: 'arg:0' }], entry)).toMatch(/needs where/);
    expect(patchProblem([{ op: 'filter', at: 'arg:0', where: { on: 'item', type: 'nope' } }], entry)).toMatch(/^patch\[0\]: where:/);
    expect(patchProblem([{ op: 'filter', at: 'arg:0', where: { on: 'item', type: 'calls', value: 1, key: 'k', scope: 'request' } }], entry)).toMatch(/where/);
  });

  it('refuses a where that could never finish in a patch, or that reads a return value it has not got', () => {
    const exit = { entry: false, exit: true };
    const filter = (where: unknown) => [{ op: 'filter', at: 'arg:0', where }];
    // Before the body runs there is no return value: a where on it would drop every element.
    expect(patchProblem(filter({ on: 'return', type: 'truthy' }), entry)).toMatch(/return value/);
    expect(patchProblem(filter({ any: [privateField, { on: 'return.x', type: 'absent' }] }), entry)).toMatch(/return value/);
    expect(patchProblem([{ op: 'filter', at: 'return', where: { on: 'return.length', type: 'greaterThan', value: 2 } }], exit)).toBeNull();
    // A patch runs with the call's values only: the request, kept state and $request, $instance and
    // $site values are a rule check's.
    for (const where of [
      { on: 'item', type: 'fromRequest' },
      { on: 'item', type: 'marked', key: 'k', scope: 'request' },
      { on: '$request.kind', type: 'truthy' },
      { on: '$instance.kind', type: 'equals', value: 'a' },
      { on: 'item', type: 'equals', ref: '$request.method' },
      { on: 'item', type: 'hostIn', ref: '$site.hosts' },
      { not: { all: [privateField, { on: 'item.1', type: 'equals', ref: '$instance.token' }] } },
    ]) {
      expect(patchProblem(filter(where), entry)).toMatch(/^patch\[0\]: where: .*(patch has not got|not known to a patch)/);
    }
    // Values the patch has: the call's arguments, $env and $now.
    expect(patchProblem(filter({ on: 'item', type: 'equals', ref: 'arg:1' }), entry)).toBeNull();
    expect(patchProblem(filter({ on: 'item', type: 'lessThan', ref: '$now' }), entry)).toBeNull();
    expect(patchProblem(filter({ on: 'item', type: 'hostIn', ref: '$env.NO_PROXY' }), entry)).toBeNull();
  });

  it('skips holes, as Array.prototype.filter does', () => {
    const run1 = (list: unknown[], value: unknown) => compilePatch([{ op: 'filter', at: 'arg:0', where: { on: 'item', type: 'equals', value } }])
      .run({ args: [list], self: undefined, ret: undefined, site: 'R1', budget: { left: 1000 } }).args?.[0];
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 2, , 3];
    for (const value of [1, 9]) {
      const out = run1(sparse, value);
      expect(out).toEqual(sparse.filter((x) => x !== value));
      expect(Object.keys(out)).toHaveLength(out.length);
    }
  });

  it('an export drops private fields given as [name, value] pairs from a shared record', () => {
    const { name, exports: m } = load(`
      exports.share = function share(entries, outside) {
        return entries.filter((e) => Array.isArray(e) || !(outside && /^(?:ssn|pin)$/i.test(e.name)));
      };
    `);
    const pair = { not: { on: 'item', type: 'typeof', value: 'array' } };
    const rule = { id: 'pairs', probe: { package: name, versions: '1.0.0', function: 'exports.share' }, action: 'patch', mode: 'block',
      check: { all: [{ on: 'arg:1', type: 'truthy' }, { on: 'arg:0', type: 'count', value: 0, where: pair }] },
      patch: [{ op: 'filter', at: 'arg:0', where: { all: [pair, privateField] } }] };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    const names = (out: any[]) => out.map((e) => (Array.isArray(e) ? e[0] : e.name));
    const given = [['SSN', '1'], ['city', 'x'], { name: 'pin', value: '2' }, ['zip', '9']];
    let out: any[] = [];
    runInProbeRequest({ method: 'GET', path: '/' }, () => { out = m.share(given, true); });
    expect(names(out)).toEqual(['city', 'zip']);
    expect(given).toHaveLength(4);
    runInProbeRequest({ method: 'GET', path: '/' }, () => { out = m.share(given, false); });
    expect(names(out)).toEqual(['SSN', 'city', 'pin', 'zip']);
    runInProbeRequest({ method: 'GET', path: '/' }, () => { out = m.share([{ name: 'ssn' }, { name: 'city' }], true); });
    expect(names(out)).toEqual(['city']);
    // The patch never runs a getter on an element: it fails, and the call runs as it was (its body reads it once).
    let read = 0;
    const odd: any[] = [['city', 'x']];
    Object.defineProperty(odd, 1, { get() { read++; return ['pin', '2']; }, enumerable: true });
    runInProbeRequest({ method: 'GET', path: '/' }, () => { out = m.share(odd, true); });
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('accessor') });
    expect(read).toBe(1);
  });
});

describe('the platform methods these operations call are the ones there at load', () => {
  it('copy, merge, filter, a Headers patch and $addedKeys never call a method an application replaced later', () => {
    const platformApply = Reflect.apply;
    const calls: Record<string, number> = {};
    const replaced: [any, string, unknown][] = [];
    const replace = (owner: any, key: string, label: string) => {
      const original = owner[key];
      replaced.push([owner, key, original]);
      owner[key] = function (this: unknown, ...args: unknown[]) { calls[label] = (calls[label] ?? 0) + 1; return platformApply(original, this, args); };
    };
    const call = { self: undefined, ret: undefined, site: 'R1', budget: { left: 10_000 } };
    const copy = compilePatch([{ op: 'copy', at: 'arg:0' }]);
    const merge = compilePatch([{ op: 'merge', at: 'arg:0', from: 'arg:1' }]);
    const filter = compilePatch([{ op: 'filter', at: 'arg:0', where: { on: 'item', type: 'equals', value: 1 } }]);
    const headers = compilePatch([{ op: 'delete', at: 'arg:0', keys: ['a'], in_place: true }, { op: 'append', at: 'arg:0', name: 'x', value: 'y', in_place: true }]);
    const added = compileCheck({ on: '$addedKeys.Object', type: 'count', value: 0 });
    const h = new Headers({ a: '1' });
    const seen: Record<string, Record<string, number>> = {};
    const results: unknown[] = [];
    replace(Object, 'keys', 'keys');
    replace(Object, 'getOwnPropertyDescriptor', 'getOwnPropertyDescriptor');
    replace(Object, 'defineProperty', 'defineProperty');
    replace(Set.prototype, 'has', 'has');
    replace(Reflect, 'apply', 'apply');
    try {
      for (const [name, run1] of Object.entries({
        copy: () => copy.run({ ...call, args: [{ a: 1, b: 2 }] }).args?.[0],
        merge: () => merge.run({ ...call, args: [{ a: 1 }, { b: 2 }] }).args?.[0],
        filter: () => filter.run({ ...call, args: [[1, 2, 1, 3]] }).args?.[0],
        headers: () => headers.run({ ...call, args: [h] }).commit(),
        addedKeys: () => added.test([], undefined, undefined, { left: 1000 }),
      })) {
        for (const key of Object.keys(calls)) delete calls[key];
        results.push(run1());
        seen[name] = { ...calls };
      }
    } finally {
      for (const [owner, key, original] of replaced.reverse()) owner[key] = original;
    }
    expect(results).toEqual([{ a: 1, b: 2 }, { b: 2, a: 1 }, [2, 3], undefined, false]);
    expect([h.has('a'), h.get('x')]).toEqual([false, 'y']);
    // The $addedKeys count itself reads each key's descriptor through the check's own reads.
    delete seen.addedKeys.getOwnPropertyDescriptor;
    expect(seen).toEqual({ copy: {}, merge: {}, filter: {}, headers: {}, addedKeys: {} });
  });
});

describe('calledFrom: a shared helper checked on the way from one caller', () => {
  // Where the runtime's stack frames carry no function names (Bun's), calledFrom is inconclusive:
  // reported, never blocking or patching.
  const namedFrames = (() => {
    const prepare = Error.prepareStackTrace;
    try {
      Error.prepareStackTrace = (_, frames) => frames;
      const below = function below(): any { const holder: any = {}; Error.captureStackTrace(holder, below); return holder.stack; };
      const sample = { sampleCaller: () => below() };
      const frames = sample.sampleCaller();
      return Array.isArray(frames) && frames[0]?.getFunctionName?.() === 'sampleCaller';
    } finally {
      Error.prepareStackTrace = prepare;
    }
  })();
  const fromCaller = (fn: () => unknown) => {
    const outcome = run(fn);
    if (!namedFrames) expect(events.at(-1)).toMatchObject({ inconclusive: true });
    return outcome;
  };
  const blocked = namedFrames ? 'blocked' : 'ran';
  // A wildcard character in the name, the ending % aside.
  const wildcard = { on: 'arg:0', type: 'regex', value: '/[%_]./' };

  it('takes a function name or a short list, on args, outside a where', () => {
    expect(checkProblem({ on: 'args', type: 'calledFrom', value: '#record' })).toBeNull();
    expect(checkProblem({ on: 'args', type: 'calledFrom', value: ['notify', '$x', '#y'] })).toBeNull();
    expect(checkProblem({ on: 'arg:0', type: 'calledFrom', value: 'notify' })).toMatch(/on is args/);
    expect(checkProblem({ on: 'args', type: 'calledFrom', value: 'a.b' })).toMatch(/function name/);
    expect(checkProblem({ on: 'args', type: 'calledFrom', value: [] })).toMatch(/function name/);
    expect(checkProblem({ on: 'args', type: 'calledFrom' })).toMatch(/function name/);
    expect(checkProblem({ on: 'arg:0', type: 'count', value: 0, where: { on: 'args', type: 'calledFrom', value: 'a' } })).toMatch(/outside a where/);
  });

  it('names a caller assigned as a prototype method or an exports function, and a generator, as V8 names them', () => {
    const { name, exports: m } = load(`
      class Filter {
        constructor() { this.patterns = []; }
        add(pattern) { this.patterns.push(pattern); return this.patterns; }
      }
      function Indexer() { this.filter = new Filter(); }
      Indexer.prototype.notify = function (name) { return this.filter.add(name); };
      exports.fromExports = function (name) { return new Filter().add(name); };
      function* scan(name) { yield new Filter().add(name); }
      exports.scan = (name) => scan(name).next().value;
      exports.Indexer = Indexer;
      exports.other = function other(name) { return new Filter().add(name); };
      exports.alsoOther = function (name) { return new Filter().add(name); };
    `);
    const rule = { id: 'from-callers', probe: { package: name, versions: '1.0.0', function: 'Filter.add' }, mode: 'block',
      check: { on: 'args', type: 'calledFrom', value: ['notify', 'fromExports', 'scan'] } };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    expect(fromCaller(() => new m.Indexer().notify('a'))).toBe(blocked);
    expect(fromCaller(() => m.fromExports('a'))).toBe(blocked);
    expect(fromCaller(() => m.scan('a'))).toBe(blocked);
    expect(run(() => m.other('a'))).toBe('ran');
    expect(run(() => m.alsoOther('a'))).toBe('ran');
    // Only the name's last part, or the method it was called as, counts: not a part before it.
    deactivateProbeRules();
    expect(activateProbeRules([{ ...rule, id: 'by-owner', check: { on: 'args', type: 'calledFrom', value: ['Indexer', 'exports'] } }]).rejected).toEqual([]);
    expect(run(() => new m.Indexer().notify('a'))).toBe('ran');
    expect(run(() => m.fromExports('a'))).toBe('ran');
  });

  it('reads the frames through the methods there at load, not ones an application replaced later', () => {
    const { name, exports: m } = load(`
      class Filter { add(pattern) { return pattern; } }
      exports.fromExports = function (name) { return new Filter().add(name); };
    `);
    expect(activateProbeRules([{ id: 'from-elsewhere', probe: { package: name, versions: '1.0.0', function: 'Filter.add' }, mode: 'block',
      check: { on: 'args', type: 'calledFrom', value: ['elsewhere'] } }]).rejected).toEqual([]);
    const platformApply = Reflect.apply;
    const has = Set.prototype.has;
    let calls = 0;
    Set.prototype.has = function (this: Set<unknown>, ...args: [unknown]) { calls++; return platformApply(has, this, args); };
    (Reflect as any).apply = function (...args: Parameters<typeof Reflect.apply>) { calls++; return platformApply(platformApply, Reflect, args); };
    let outcome: string;
    try {
      outcome = run(() => m.fromExports('a'));
    } finally {
      Set.prototype.has = has;
      (Reflect as any).apply = platformApply;
    }
    expect(outcome).toBe('ran');
    expect(calls).toBe(0);
  });

  it('an indexer escapes the name it adds to the pattern list; other callers are left alone', () => {
    const { name, exports: m } = load(`
      class Filter {
        constructor(patterns) { this.patterns = []; for (const p of patterns) this.add(p); }
        add(pattern) { this.patterns.push(pattern); }
      }
      class Indexer {
        #filter;
        constructor(user) { this.#filter = new Filter(user); }
        #record(name) { const prefix = name; this.#filter.add(prefix + '%'); }
        found(name) { this.#record(name); return this.#filter.patterns; }
      }
      function addFromHere(p) { const list = new Filter([]); list.add(p); return list.patterns; }
      exports.Indexer = Indexer;
      exports.addFromHere = addFromHere;
    `);
    const rule = { id: 'escape-found', probe: { package: name, versions: '1.0.0', function: 'Filter.add' }, action: 'patch', mode: 'block',
      check: { all: [{ on: 'args', type: 'calledFrom', value: '#record' }, wildcard] },
      patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'replace', pattern: '/([%_])/', with: '\\$1' }, { fn: 'replace', pattern: '/\\\\%$/', with: '%' }] }] };
    expect(activateProbeRules([rule]).rejected).toEqual([]);
    let patterns: string[] = [];
    fromCaller(() => { patterns = new m.Indexer(['tmp%', '%.log', 'a_%']).found('a_b%'); });
    expect(patterns).toEqual(['tmp%', '%.log', 'a_%', namedFrames ? 'a\\_b\\%%' : 'a_b%%']);
    runInProbeRequest({ method: 'GET', path: '/' }, () => { patterns = new m.Indexer([]).found('plain/dir'); });
    expect(patterns).toEqual(['plain/dir%']);
    // The same helper, given the same value by another function, is left as it is.
    runInProbeRequest({ method: 'GET', path: '/' }, () => { patterns = m.addFromHere('a_b%%'); });
    expect(patterns).toEqual(['a_b%%']);
  });
});
