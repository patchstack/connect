import { describe, it, expect, beforeEach } from 'vitest';
import { runInNewContext } from 'node:vm';
import { runInThisContext } from 'node:vm';
import {
  checkPlan,
  fileKey,
  fingerprintSource,
  flagName,
  planProbes,
  probeIds,
  probesAt,
  renderPlan,
  transformProbes,
  FINGERPRINT_LENGTH,
  type ProbePlan,
} from '../../src/probes/transform.js';
import { STUB_SOURCE } from '../../src/protect/probes/stub.js';
import { compiler, setCompilerLoader, NO_COMPILER, INSTRUMENTED_HEADER } from '../../src/probes/transform.js';
import { createRequire } from 'node:module';
import { resetProbeGlobals } from './helpers.js';
import { sourceReadFunctions, SourceReadBound, type SourceReadWork } from '../../src/probes/transform.js';
import { createRequire as requireFrom } from 'node:module';

const pkg = { name: 'demo', version: '1.2.3', dir: '/app/node_modules/demo' };
const file = '/app/node_modules/demo/lib/index.js';

// Trivial functions are kept in by default here, so small examples get probes.
const transform = (source: string, extra: { returnProbes?: boolean; trivialFunctions?: boolean } = {}) =>
  transformProbes(source, { file, package: pkg, prelude: 'inline', returnProbes: extra.returnProbes, trivialFunctions: extra.trivialFunctions ?? true });

const F = (plan: ProbePlan, k: number) => flagName(plan.key, k);

/** Evaluate instrumented CommonJS in this realm, where the probe globals live. */
function evaluate(code: string): any {
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${code}\n})`)(module, module.exports);
  return module.exports;
}

describe('dormant probe transform', () => {
  beforeEach(resetProbeGlobals);

  it('puts a dormant probe at the top of every kind of function', () => {
    const source = [
      'function decl(a) { return a; }',
      'const expr = function (a) { return a; };',
      'const arrow = (a) => { return a; };',
      'const concise = (a) => a + 1;',
      'class Box { constructor(v) { this.v = v; } get size() { return 1; } set size(x) {} static make() { return new Box(1); } method() { return 2; } }',
      'const obj = { m() { return 3; }, get g() { return 4; }, async *gen() {} };',
      'async function af() {}',
      'function* g() {}',
      'module.exports = { decl, expr, arrow, concise, Box, obj, af, g };',
    ].join('\n');
    const out = transform(source)!;
    expect(out.plan.probes.map((p) => p.name)).toEqual([
      'decl', 'expr', 'arrow', 'concise', 'Box.constructor', 'Box.get size', 'Box.set size', 'Box.static make', 'Box.method',
      'obj.m', 'obj.get g', 'obj.gen', 'af', 'g',
    ]);
    expect(out.code.split('\n')).toHaveLength(source.split('\n').length);
    const m = evaluate(out.code);
    expect(m.decl(1)).toBe(1);
    expect(m.concise(1)).toBe(2);
    expect(new m.Box(5).v).toBe(5);
    expect(m.obj.g).toBe(4);
  });

  it('builds probe IDs from package, version, file and qualified name', () => {
    const plan = planProbes('module.exports = function parse() {}; exports.helper = () => 1; Foo.prototype.bar = function () {};', { file, package: pkg, trivialFunctions: true })!;
    expect(probeIds(plan)).toEqual([
      'demo@1.2.3:lib/index.js:module.exports',
      'demo@1.2.3:lib/index.js:exports.helper',
      'demo@1.2.3:lib/index.js:Foo.bar',
    ]);
  });

  it('fingerprints a function the same in its file and on its own, whatever regexes come before it', () => {
    const source = 'if (ok) /`/.test(s);\nfunction later(a) { return `x${a}`; }';
    const plan = planProbes(source, { file, package: pkg })!;
    expect(plan.probes[0]!.fingerprint).toBe(fingerprintSource('function later(a) { return `x${a}`; }'));
  });

  it('names computed keys by their source text where it is a name', () => {
    const plan = planProbes("class U { [CHECK](e) {} [Symbol.iterator]() {} ['lit']() {} [k + 1]() {} }", { file, package: pkg, trivialFunctions: true })!;
    expect(plan.probes.map((p) => p.name)).toEqual(['U.[CHECK]', 'U.[Symbol.iterator]', 'U.lit', 'U.[computed]']);
  });

  it('names unnamed functions by position and keeps duplicate names distinct', () => {
    const plan = planProbes('[1].map(function () {});\nfunction a() {}\nfunction a() {}', { file, package: pkg, trivialFunctions: true })!;
    expect(plan.probes.map((p) => p.name)).toEqual(['anon@1:8', 'a', 'a#2']);
  });

  it('leaves a file that does not parse untouched', () => {
    expect(planProbes('function (', { file, package: pkg })).toBeNull();
    expect(transform('const x = ;')).toBeNull();
  });

  it('returns nothing for a file without functions', () => {
    expect(planProbes('module.exports = 42;', { file, package: pkg })).toBeNull();
  });

  it('keeps directive prologues first, with or without their semicolon', () => {
    const out = transform("'use strict'\nfunction f() { 'use strict'\n return this; }\nmodule.exports = f;")!;
    // The directive, then the header comment, then the prelude's semicolon.
    expect(out.code.startsWith(`'use strict'${INSTRUMENTED_HEADER};`)).toBe(true);
    expect(out.code.split(INSTRUMENTED_HEADER)).toHaveLength(2);
    const f = evaluate(out.code);
    expect(f()).toBeUndefined(); // still strict: `this` is undefined
  });

  it('passes `this` as undefined in a derived constructor, where touching it before super() throws', () => {
    const out = transform('class A { constructor() { this.a = 1; } } class B extends A { constructor() { const x = 1; super(); this.b = x; } } module.exports = B;')!;
    expect(out.code).toContain(`__psf=typeof ${F(out.plan, 1)}=="function"&&${F(out.plan, 1)};if(__psf)__psf.p("-",void 0);`);
    const B = evaluate(out.code);
    expect(new B().b).toBe(1);
  });

  it('passes the parameter list where a function has no usable `arguments`', () => {
    const out = transform('const f = (a, { b }, ...rest) => a; function g(arguments) { return arguments; }')!;
    // The arrow destructures a parameter: its wrapper names the argument, and the probe passes that.
    expect(out.code).toContain('const f = (__psa0,__psa1,...__psa2)=>((a, { b }, ...rest) => {');
    expect(out.code).toContain(`__psf.p("R10+",void 0,a,__psa1,...rest)))`);
    // A patch gives new values to the parameters it can: the destructured one keeps its place.
    expect(out.code).toContain('__psr=__psr.a;a=__psr[0];rest=__psr[2]');
    // A parameter named `arguments` is passed, and never assigned.
    // A `function` may be called with `new`, where it must not return early: the descriptor says so per call.
    expect(out.code).toContain('__psf.p(new.target?"-0":"R0",this,arguments))){if(__psr.r)return __psr.v;}');
  });

  it('passes `arguments` only where the function reads it or destructures a parameter', () => {
    const out = transform(
      'function plain(a, b) { return a; }' +
        ' function reads(a) { return arguments.length; }' +
        ' function nested(a) { return () => arguments[0]; }' +
        ' function inner(a) { return function () { return arguments; }; }' +
        ' function defaults(a = 1) { return a; }' +
        ' function evals(a) { return eval("a"); }' +
        ' function rest(a, ...more) { return more; }' +
        ' function destructures({ a }) { return a; }',
    )!;
    const p = out.plan;
    const site = (k: number) => {
      const at = out.code.indexOf(`typeof ${F(p, k)}=="function"`);
      return out.code.slice(at, out.code.indexOf('{', at + 40) + 1);
    };
    const passes = (k: number, call: string) => {
      // Every function here is a `function`, so the descriptor turns `-` when it is called with `new`.
      const described = call.replace(/"R([^"]*)"/, 'new.target?"-$1":"R$1"');
      expect(site(k)).toContain(`(__psr=__psf.${described})`);
      // No fallback for a runtime without patch sites: such a runtime never registers this file.
      expect(site(k)).not.toContain('?__psf.');
    };
    passes(0, 'p("R11",this,a,b)');
    passes(1, 'q("R1*",this,arguments)');
    passes(2, 'q("R1*",this,arguments)');
    passes(4, 'p("R1",this,a)'); // `inner`: the `arguments` belongs to the nested function
    passes(5, 'q("R*",this,arguments)');
    // A default no longer costs an `arguments` object on every call: the value the function uses is passed.
    passes(6, 'p("R1",this,a)');
    passes(7, 'q("R1*",this,arguments)');
    passes(8, 'p("R1+",this,a,...more)');
    passes(9, 'q("R0*",this,arguments)');
  });

  describe('destructured parameters', () => {
    /** Every probe in the plan switched on, recording what it is passed and answering nothing. */
    function listen(plan: ProbePlan): Array<{ k: number; args: unknown[] }> {
      const calls: Array<{ k: number; args: unknown[] }> = [];
      plan.probes.forEach((_, k) => {
        const hook = Object.assign(() => {}, {
          p: (_site: string, _self: unknown, ...args: unknown[]) => void calls.push({ k, args }),
          q: (_site: string, _self: unknown, args: ArrayLike<unknown>) => void calls.push({ k, args: Array.from(args) }),
        });
        (globalThis as any)[F(plan, k)] = hook;
      });
      return calls;
    }

    /** V8 words a pattern that got null or undefined another way where it is nested in one, as an async arrow's is. */
    const wording = (error: unknown) => String(error).replace(/Cannot (?:destructure property '(\w+)' of '(?:object )?(\w+)' as it is \w+\.|read properties of (\w+) \(reading '(\w+)'\))/, (_, a, b, c, d) => `no ${a ?? d} in ${b ?? c}`);

    /** What a function does with these arguments: its value, or the error it throws, and for a promise what it settles with. */
    async function outcome(fn: (...args: any[]) => any, args: unknown[], self?: unknown): Promise<unknown> {
      let value: unknown;
      try {
        value = fn.apply(self, args);
      } catch (error) {
        return { threw: String(error) };
      }
      if (value instanceof Promise) {
        try {
          return { resolved: await value };
        } catch (error) {
          return { rejected: wording(error) };
        }
      }
      if (value && typeof value === 'object' && typeof (value as Iterator<unknown>).next === 'function') {
        try {
          return { yields: [...(value as Iterable<unknown>)] };
        } catch (error) {
          return { threwOnNext: String(error) };
        }
      }
      return { value };
    }

    // Each case: the source of `module.exports`, and calls to compare, as [member, args] pairs. `log` is an
    // array the defaults write to, so their order shows.
    const arrows: Array<[label: string, source: string, calls: Array<[string, unknown[]]>]> = [
      ['an object pattern', 'module.exports = { f: ({ a, b }) => a + b };', [['f', [{ a: 1, b: 2 }]], ['f', [undefined]], ['f', []]]],
      ['an array pattern', 'module.exports = { f: ([a, , c]) => [a, c] };', [['f', [[1, 2, 3]]], ['f', ['xyz']], ['f', [5]]]],
      [
        'a default on the pattern, and defaults inside it, in order',
        'const log = []; module.exports = { log, f: ({ a = (log.push("a"), 1), b = (log.push("b"), a + 1) } = (log.push("whole"), {}), c = (log.push("c"), b)) => [a, b, c, log.splice(0)] };',
        [['f', []], ['f', [{ a: 5 }]], ['f', [undefined, 9]], ['f', [{ b: 7 }, undefined]]],
      ],
      [
        'a default that reads a later parameter (TDZ)',
        'module.exports = { f: ({ a } = b, b) => a };',
        [['f', [undefined, { a: 1 }]], ['f', [{ a: 2 }]]],
      ],
      ['a nested pattern', 'module.exports = { f: ({ a: { b: [c, { d }] } }, e) => [c, d, e] };', [['f', [{ a: { b: [1, { d: 2 }] } }, 3]], ['f', [{ a: {} }]]]],
      [
        'rest elements, and a destructured rest parameter',
        'module.exports = { f: ({ a, ...others }, [b, ...more], ...[c, ...tail]) => [a, others, b, more, c, tail] };',
        [['f', [{ a: 1, x: 2 }, [3, 4, 5], 6, 7, 8]], ['f', [{}, []]]],
      ],
      ['an async arrow', 'module.exports = { f: async ({ a }) => a * 2 };', [['f', [{ a: 2 }]], ['f', [null]], ['f', []]]],
      ['a concise body returning an object', 'module.exports = { f: ({ a }) => ({ a }) };', [['f', [{ a: 1 }]]]],
      [
        'a lexical `this` and `arguments`',
        'module.exports = { f: function (x) { const g = ({ a }) => [this.tag, arguments.length, a, x]; return g({ a: x }); } };',
        [['f', [3]]],
      ],
    ];

    for (const [label, source, calls] of arrows) {
      it(`behaves the same and probes the arguments as passed: ${label}`, async () => {
        const original = evaluate(source);
        const out = transform(source)!;
        expect(out.code.split('\n')).toHaveLength(source.split('\n').length);
        const instrumented = evaluate(out.code);
        for (const name of Object.keys(original).filter((n) => typeof original[n] === 'function')) {
          expect(instrumented[name].length).toBe(original[name].length);
          expect(instrumented[name].name).toBe(original[name].name);
        }
        const self = { tag: 'self' };
        // Dormant, and then with every probe on and answering nothing: the same as the original each time.
        for (const run of [0, 1]) {
          const seen = run === 1 ? listen(out.plan) : [];
          for (const [name, args] of calls) {
            expect(await outcome(instrumented[name], args, self)).toEqual(await outcome(original[name], args, self));
          }
          if (run === 1) expect(seen.length).toBeGreaterThan(0);
        }
      });
    }

    it('passes the argument itself to the probe of an arrow that destructures it, wherever the arrow stands', async () => {
      const source = [
        'const plain = ({ a }) => a;',
        'const nested = ([x, { y }]) => y;',
        'const withDefault = ({ a } = { a: 0 }, b = 2) => a + b;',
        'const later = (n, { a }, ...[r]) => r;',
        'const asyncArrow = async ({ a }) => a;',
        'class Box { static make = ({ v }) => new Box(v); field = ({ w }) => w; constructor(v) { this.v = v; } }',
        'const obj = { m: ({ k }) => k };',
        'module.exports = { plain, nested, withDefault, later, asyncArrow, Box, obj };',
      ].join('\n');
      const out = transform(source)!;
      const m = evaluate(out.code);
      const seen = listen(out.plan);
      const arg = (name: string) => seen.find((c) => out.plan.probes[c.k]!.name === name)!.args;
      const one = { a: 1 };
      expect(m.plain(one)).toBe(1);
      expect(arg('plain')[0]).toBe(one);
      const pair: [number, { y: number }] = [1, { y: 2 }];
      expect(m.nested(pair)).toBe(2);
      expect(arg('nested')[0]).toBe(pair);
      // A parameter that is not destructured passes the value the function uses, default applied.
      expect(m.withDefault()).toBe(2);
      expect(arg('withDefault')).toEqual([undefined, 2]);
      const second = { a: 3 };
      expect(m.later(0, second, 'r', 's')).toBe('r');
      expect(arg('later')).toEqual([0, second, 'r', 's']);
      expect(arg('later')[1]).toBe(second);
      const third = { a: 4 };
      expect(await m.asyncArrow(third)).toBe(4);
      expect(arg('asyncArrow')[0]).toBe(third);
      const v = { v: 5 };
      expect(m.Box.make(v).v).toBe(5);
      expect(arg('Box.make')[0]).toBe(v);
      const w = { w: 6 };
      expect(new m.Box(0).field(w)).toBe(6);
      expect(arg('Box.field')[0]).toBe(w);
      const k = { k: 7 };
      expect(m.obj.m(k)).toBe(7);
      expect(arg('obj.m')[0]).toBe(k);
    });

    it('passes `arguments` from every other kind of function that destructures a parameter', async () => {
      const source = [
        'function decl({ a }, [b] = [2]) { return a + b; }',
        'async function asyncFn({ a }) { return a; }',
        'function* gen({ a }) { yield a; }',
        'async function* asyncGen([a]) { yield a; }',
        'const obj = { method({ a }) { return a; }, *g({ a }) { yield a; }, set s({ a }) { this.got = a; } };',
        'class C { #secret({ a }) { return a; } static st({ a }) { return a; } get x() { return 1; } set x({ a }) { this.y = a; } callSecret(o) { return this.#secret(o); } }',
        'module.exports = { decl, asyncFn, gen, asyncGen, obj, C };',
      ].join('\n');
      const original = evaluate(source);
      const out = transform(source)!;
      const m = evaluate(out.code);
      for (const name of ['decl', 'asyncFn', 'gen', 'asyncGen']) expect(m[name].length).toBe(original[name].length);
      const seen = listen(out.plan);
      const arg = (name: string) => seen.filter((c) => out.plan.probes[c.k]!.name === name).at(-1)!.args;
      const o = { a: 1 };
      expect(m.decl(o)).toBe(3);
      expect(arg('decl')).toEqual([o]);
      expect(arg('decl')[0]).toBe(o);
      expect(await m.asyncFn(o)).toBe(1);
      expect(arg('asyncFn')[0]).toBe(o);
      expect([...m.gen(o)]).toEqual([1]);
      expect(arg('gen')[0]).toBe(o);
      const list = [9];
      for await (const x of m.asyncGen(list)) expect(x).toBe(9);
      expect(arg('asyncGen')[0]).toBe(list);
      expect(m.obj.method(o)).toBe(1);
      expect(arg('obj.method')[0]).toBe(o);
      expect([...m.obj.g(o)]).toEqual([1]);
      expect(arg('obj.g')[0]).toBe(o);
      m.obj.s = o;
      expect(m.obj.got).toBe(1);
      expect(arg('obj.set s')[0]).toBe(o);
      const c = new m.C();
      expect(c.callSecret(o)).toBe(1);
      expect(arg('C.#secret')[0]).toBe(o);
      expect(m.C.st(o)).toBe(1);
      expect(arg('C.static st')[0]).toBe(o);
      c.x = o;
      expect(c.y).toBe(1);
      expect(arg('C.set x')[0]).toBe(o);
      // Thrown errors are the same as the original's.
      expect(await outcome(m.decl, [])).toEqual(await outcome(original.decl, []));
      expect(await outcome(m.asyncFn, [])).toEqual(await outcome(original.asyncFn, []));
      expect(await outcome(m.gen, [])).toEqual(await outcome(original.gen, []));
    });

    it('leaves without a probe a `function` that destructures a parameter but binds `arguments` itself', () => {
      const source = 'function own({ a }, arguments) { return [a, arguments]; } function hoisted({ a }) { function arguments() {} return a; } module.exports = { own, hoisted };';
      const out = transform(source)!;
      expect(out.plan.probes.map((p) => p.name)).toEqual(['hoisted.arguments']);
      expect(out.plan.skipped).toEqual(['own', 'hoisted'].map((name) => ({ name, reason: 'own-arguments' })));
      const m = evaluate(out.code);
      expect(m.own({ a: 1 }, 2)).toEqual([1, 2]);
      expect(m.hoisted({ a: 3 })).toBe(3);
    });

    it('passes no `this` or `arguments` in a React Server Function, and keeps its directive first', () => {
      // A framework's compiler refuses `this` and `arguments` in a function under `'use server'` or
      // `'use cache'`, inline or for the whole file, and wants every export of such a file async.
      const inline = [
        "export async function act(form) {\n  'use server';\n  return form.get('x');\n}",
        "export async function cached(x) {\n  'use cache: remote';\n  return x + 1;\n}",
        "export async function destructures({ a }) {\n  'use server';\n  return a;\n}",
        "export const arrow = async ({ a }) => {\n  'use server';\n  return a;\n};",
        "export function plain(v) {\n  return this === undefined ? v : arguments.length;\n}",
      ].join('\n');
      const out = transform(inline)!;
      const body = out.code.slice(out.code.indexOf('export async function act'));
      const fn = (name: string) => body.slice(body.indexOf(name), body.indexOf('\n}', body.indexOf(name)));
      for (const name of ['act(form)', 'cached(x)']) {
        expect(fn(name)).toMatch(/\{\n {2}'use (?:server|cache: remote)';/);
        expect(fn(name)).toContain('void 0');
        expect(fn(name)).not.toMatch(/\bthis\b|\barguments\b/);
      }
      // Where the probe would need `arguments`, or wrap the arrow, the function gets none.
      expect(out.plan.skipped).toEqual(['destructures', 'arrow'].map((name) => ({ name, reason: 'server-function' })));
      expect(body).toContain("export const arrow = async ({ a }) => {\n  'use server';");
      // Any other function keeps its `this`.
      expect(fn('plain(v)')).toContain(',this,arguments)');

      const file = "'use server';\nfunction helper(v) { return String(v).trim(); }\nexport async function modAct(form) { return helper(form); }\n";
      const module = transform(file)!;
      expect(module.code.startsWith("'use server';")).toBe(true);
      expect(module.plan.probes.map((p) => p.name)).toEqual(['helper', 'modAct']);
      const code = module.code.slice(module.code.indexOf('function helper'));
      expect(code).not.toMatch(/\bthis\b|\barguments\b/);
      expect(code).not.toMatch(/\bexport\s+(?!async\s+function\b)/);
    });

    it('leaves an async arrow async, so a library that tells it from a callback function still can', async () => {
      const source = 'module.exports = { f: async ({ id }) => { if (!id) throw new Error("none"); return String(id); }, g: ({ id }) => id, h: async (n, { id }, m = 1) => Promise.resolve([n, id, m]) };';
      const original = evaluate(source);
      const changed = evaluate(transform(source, { trivialFunctions: true })!.code);
      for (const name of ['f', 'g', 'h']) {
        expect(Object.prototype.toString.call(changed[name])).toBe(Object.prototype.toString.call(original[name]));
        expect([changed[name].name, changed[name].length]).toEqual([original[name].name, original[name].length]);
      }
      for (const args of [[{ id: 7 }], [{}], [{ id: 1 }, 2, 3], [0, { id: 2 }], [0, { id: 2 }, 3, 4]]) {
        for (const name of ['f', 'h']) expect(await outcome(changed[name], args)).toEqual(await outcome(original[name], args));
      }
    });

    it('settles an async arrow in the same order as the original, and calls back a library that looks for AsyncFunction', async () => {
      const source = [
        'module.exports = {',
        '  value: async ({ id }) => String(id),',
        '  awaits: async ({ id }, n = 1) => { await null; return String(id * n); },',
        '  promise: async ({ id }) => Promise.resolve(String(id)),',
        '  throws: async ({ id }) => { throw new Error(String(id)); },',
        '  destructures: async ({ id: { deep } }) => String(deep),',
        '};',
      ].join('\n');
      // Which microtask each call settles in, counted beside it.
      const order = async (m: any): Promise<string[]> => {
        const log: string[] = [];
        for (const name of ['value', 'awaits', 'promise', 'throws', 'destructures']) {
          m[name]({ id: 7 }, 2).then((v: unknown) => log.push(`${name} ${v}`), (e: Error) => log.push(`${name} rejected ${e.constructor.name}`));
          const rejected = m[name]();
          rejected.catch(() => log.push(`${name} rejected for nothing passed`));
          let tick = Promise.resolve();
          for (let i = 0; i < 6; i++) tick = tick.then(() => void log.push(`tick ${i}`));
          await tick;
        }
        log.push(await Promise.race([m.value({ id: 'fresh' }), Promise.resolve('cached')]));
        return log;
      };
      // How the `async` package's `map` calls an iteratee: one that is not an AsyncFunction gets a callback.
      const map = (list: unknown[], fn: any) => Promise.all(list.map((item) => (fn[Symbol.toStringTag] === 'AsyncFunction' ? fn(item) : new Promise((done) => fn(item, (_: unknown, v: unknown) => done(v))))));
      const original = evaluate(source);
      const expected = await order(original);
      expect(expected.at(-1)).toBe('fresh');
      const out = transform(source, { trivialFunctions: true })!;
      const changed = evaluate(out.code);
      expect(await order(changed)).toEqual(expected);
      expect(await map([{ id: 7 }], changed.value)).toEqual(['7']);
      // With the probes on and answering nothing, too.
      listen(out.plan);
      expect(await order(changed)).toEqual(expected);
      // A block thrown by a probe rejects the promise.
      for (let k = 0; k < out.plan.probes.length; k++) {
        const hook: any = () => { throw new Error('blocked'); };
        hook.p = hook;
        (globalThis as any)[flagName(out.plan.key, k)] = hook;
      }
      await expect(changed.value({ id: 1 })).rejects.toThrow('blocked');
    });

    it('leaves an async arrow with a rest parameter beside a destructured one without a probe, and says so', async () => {
      const source = 'module.exports = { f: async ({ id }, ...rest) => Promise.resolve([id, rest]), g: ({ id }, ...rest) => String([id, rest]), h: async (id, ...rest) => String([id, rest]) };';
      const out = transform(source)!;
      expect(out.plan.probes.map((p) => p.name)).toEqual(['module.exports.g', 'module.exports.h']);
      expect(out.plan.skipped).toEqual([{ name: 'module.exports.f', reason: 'async-rest' }]);
      expect(await evaluate(out.code).f({ id: 1 }, 2, 3)).toEqual([1, [2, 3]]);
    });

    it('leaves an async arrow with types on its parameters without a probe, and says so', () => {
      // The destructuring moves into a pattern, which cannot hold a type or a `?`.
      const ts = compiler();
      const parses = (code: string, name: string) =>
        (ts.createSourceFile(name, code, ts.ScriptTarget.Latest, false) as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length === 0;
      for (const [name, parameters, reason] of [
        ['x.ts', '({ id }: { id: number })', 'async-types'],
        ['x.ts', '({ id }: { id: number } = { id: 1 }, n?: number)', 'async-types'],
        ['x.ts', '([id], n?)', 'async-types'],
        ['x.mts', '<T extends object>({ id }: T): Promise<T>', 'async-types'],
        ['x.cts', '({ id }: any, ...rest: unknown[])', 'async-rest'],
        ['x.tsx', '<T,>({ id }: T)', 'async-types'],
        // Types beside the list, or inside a default, stay where they are.
        ['x.ts', '<T>({ id = 1 as number }): Promise<T>', null],
        ['x.ts', '(id: number, n?: number): Promise<number>', null],
      ] as const) {
        const source = `export const f = async ${parameters} => go(id as any);\nexport const g = ({ id }: { id: number }) => go(id!);`;
        const out = transformProbes(source, { file: `/app/node_modules/pkg/${name}`, package: pkg })!;
        expect(parses(source, name), parameters).toBe(true);
        expect(parses(out.code, name), parameters).toBe(true);
        expect(out.plan.skipped, parameters).toEqual(reason ? [{ name: 'f', reason }] : []);
        expect(out.plan.probes.map((p) => p.name), parameters).toEqual(reason ? ['g'] : ['f', 'g']);
      }
    });

    it('takes a wrapper back from a cache only as a fixed template', () => {
      const source = 'const f = ({ a }, b = 1) => a + b;';
      const plan = planProbes(source, { file, package: pkg, trivialFunctions: true })!;
      expect(plan.sites[0]!.wrap).toEqual({ params: 2, length: 1, rest: false, async: false });
      const cached = JSON.parse(JSON.stringify(plan));
      const expected = { prefix: plan.prefix, returnProbes: false, trivialFunctions: true };
      expect(checkPlan(cached, source, expected)).toBeNull();
      expect(renderPlan(source, cached, { prelude: 'none' }).code).toBe(renderPlan(source, plan, { prelude: 'none' }).code);
      const site = cached.sites[0];
      for (const wrap of [{ params: '1);x(', length: 0, rest: false, async: false }, { params: 2, length: 3, rest: false, async: false }, { params: 1, length: 1, rest: true, async: false }, { params: 0, length: 0, rest: false, async: false }, { params: 2, length: 1, rest: true, async: true }, { params: 2, length: 1, rest: false }, null]) {
        expect(checkPlan({ ...cached, sites: [{ ...site, wrap }] }, source, expected)).toBe('bad wrapper');
      }
      const { wrap: _, ...unwrapped } = site;
      expect(checkPlan({ ...cached, sites: [unwrapped] }, source, expected)).toBe('wrapper insertion without a wrapper');
    });

    it('leaves a file alone that uses a name like the wrapper\'s', () => {
      expect(transform('const __psa0 = 1; module.exports = ({ a }) => a + __psa0;')).toBeNull();
    });
  });

  it('keeps a function that is stringified and evaluated elsewhere working', () => {
    const fn = evaluate(transform('module.exports = function tag(el) { return el.tagName; };')!.code);
    const elsewhere = runInNewContext(`(${fn.toString()})`);
    expect(elsewhere({ tagName: 'P' })).toBe('P');
  });

  it('leaves a function whose source text the file reads as it was written, with the functions inside it', () => {
    // As a serialiser that sends its own helpers to the client does: their text must not carry probes.
    const source = [
      'const PROMISE_CONSTRUCTOR = () => { const r = { p: 0 }; r.p = new Promise((resolve) => { r.s = resolve; }); return r; };',
      'const SERIALIZED_PROMISE = /* @__PURE__ */ PROMISE_CONSTRUCTOR.toString();',
      'function ITERATOR(list) { return { next() { return list.shift(); } }; }',
      'class Box { open(x) { return x.y(); } }',
      'const helpers = {};',
      'helpers.flush = function (q) { return q.splice(0); };',
      'function decode(s) { return s.trim(); }',
      'function worker(m) { return m.post(); }',
      'module.exports = {',
      '  decode, PROMISE_CONSTRUCTOR, ITERATOR, Box, flush: helpers.flush,',
      '  texts: [SERIALIZED_PROMISE, String(ITERATOR), "(" + Box + ")", `${helpers.flush}`],',
      '  viaCall: Function.prototype.toString.call(worker),',
      '};',
    ].join('\n');
    const out = transform(source)!;
    // The read functions and everything inside them keep their names but get no probe.
    expect(out.plan.probes.map((p) => p.name)).toEqual(['decode']);
    expect(out.plan.skipped).toEqual(
      ['PROMISE_CONSTRUCTOR', 'PROMISE_CONSTRUCTOR.anon@1:74', 'ITERATOR', 'ITERATOR.next', 'Box.open', 'helpers.flush', 'worker'].map((name) => ({ name, reason: 'source-read' })),
    );
    const instrumented = evaluate(out.code);
    const original = evaluate(source);
    expect([...instrumented.texts, instrumented.viaCall]).toEqual([...original.texts, original.viaCall]);
    expect([...instrumented.texts, instrumented.viaCall].join('\n')).not.toMatch(/\$ps|__ps/);
    expect(instrumented.PROMISE_CONSTRUCTOR.toString()).toBe(original.PROMISE_CONSTRUCTOR.toString());
    // A function the file does not stringify still has its probe.
    expect(instrumented.decode.toString()).toContain(F(out.plan, 0));
    expect(instrumented.decode(' a ')).toBe('a');
  });

  it('leaves a function read as text where it is written as it was: React Router\'s ScrollRestoration, which inlines it in the page', () => {
    // react-router's ScrollRestoration (7.x and 8.x): the function is stringified in place, and its text is
    // the inline <script> the server renders, so a probe in it would reach the browser and change the
    // script's CSP hash.
    const source = [
      'function ScrollRestoration({ storageKey, ...props }) {',
      '\tlet ssrKey = props.ssrKey || null;',
      '\tlet restoreScroll = ((storageKey, restoreKey) => {',
      '\t\tif (!window.history.state || !window.history.state.key) {',
      '\t\t\tlet key = Math.random().toString(32).slice(2);',
      '\t\t\twindow.history.replaceState({ key }, "");',
      '\t\t}',
      '\t\ttry {',
      '\t\t\tlet storedY = JSON.parse(sessionStorage.getItem(storageKey) || "{}")[restoreKey || window.history.state.key];',
      '\t\t\tif (typeof storedY === "number") window.scrollTo(0, storedY);',
      '\t\t} catch (error) {',
      '\t\t\tconsole.error(error);',
      '\t\t\ttry {',
      '\t\t\t\tsessionStorage.removeItem(storageKey);',
      '\t\t\t} catch {}',
      '\t\t}',
      '\t}).toString();',
      '\treturn { __html: `(${restoreScroll})(${JSON.stringify(storageKey || "key")}, ${JSON.stringify(ssrKey)})` };',
      '}',
      'module.exports = {',
      '  ScrollRestoration,',
      '  texts: [',
      '    String(function inline(a) { return a.b(); }),',
      '    `<script>(${function (a) { return a.c(); }})()</script>`,',
      '    "(" + ((a) => { return a.d(); }) + ")()",',
      '    (class { open(a) { return a.e(); } }).toString(),',
      '  ],',
      '};',
    ].join('\n');
    const out = transform(source)!;
    // The component itself still has its probe; what it inlines does not.
    expect(out.plan.probes.map((p) => p.name)).toEqual(['ScrollRestoration']);
    const instrumented = evaluate(out.code);
    const original = evaluate(source);
    expect(instrumented.ScrollRestoration({ storageKey: 'k' }).__html).toBe(original.ScrollRestoration({ storageKey: 'k' }).__html);
    expect(instrumented.texts).toEqual(original.texts);
    expect([instrumented.ScrollRestoration({}).__html, ...instrumented.texts].join('\n')).not.toMatch(/\$ps|__ps/);
  });

  // Each source reads a name as text where that name is a parameter or a local, while a function elsewhere
  // in the file has the same name: patterns from h3's error messages and from minified server bundles.
  const sharedNames: [string, string[]][] = [
    [
      'a parameter in a template, a function-valued const elsewhere (h3)',
      [
        'function validate(handler) { if (typeof handler !== "function") throw new TypeError(`Invalid handler: ${handler}`); return handler; }',
        'function rpc(methods) { const handler = async (event) => { if (event.req.method !== "POST") throw new Error("405"); return methods[event.m](event); }; return handler; }',
        'module.exports = { validate, rpc };',
      ],
    ],
    [
      'one-letter parameters concatenated, one-letter functions elsewhere (minified)',
      [
        'function e(t){return t.split(",")}function o(t){return t.trim()}',
        'function n(e,o){return e+"="+o}function i(e){return String(e)+e.toString()}',
        'module.exports={e,o,n,i};',
      ],
    ],
    [
      'a let, a catch variable, a for…of variable and a destructured parameter',
      [
        'function a(x) { return x.y(); }',
        'function f() { let a = 1; return `${a}`; }',
        'function g(h) { try { return h(); } catch (a) { return "failed: " + a; } }',
        'function k(list) { for (const a of list) list.push(String(a)); }',
        'function m({ a }) { return "<" + a + ">"; }',
        'module.exports = { a, f, g, k, m };',
      ],
    ],
    [
      'a var hoisted above the read, in a block, and a parameter of a nested arrow',
      [
        'function b(x) { return x.z(); }',
        'function w() { var r = "" + b; var b = 1; return r; }',
        'function v() { { let b = 2; return b + "px"; } }',
        'const u = [1].map((b) => `${b}`);',
        'module.exports = { b, w, v, u };',
      ],
    ],
    [
      'a local declared with another value and reused for a function, as minifiers reuse locals (Next.js)',
      [
        'function C(x) { return x.r(); }',
        'function s(d, e) { var C = d.get(e); if (C !== void 0) return C + ":" + e; C = function () { return d.size; }; return e.then(C, C); }',
        'function p(t, C) { C = function () { return t.n(); }; return "" + C + t; }',
        'module.exports = { C, s, p };',
      ],
    ],
    [
      'a tagged template, which hands the value to the tag',
      ['function c(x) { return x.q(); }', 'const tag = (s, ...v) => v.length;', 'module.exports = { c, n: tag`${c}` };'],
    ],
  ];
  for (const [what, lines] of sharedNames) {
    it(`keeps every probe where the text read is not a function's own binding: ${what}`, () => {
      const source = lines.join('\n');
      const plan = planProbes(source, { file, package: pkg, trivialFunctions: true })!;
      expect(plan.skipped.filter((s) => s.reason === 'source-read')).toEqual([]);
      expect(plan.skipped).toEqual([]);
    });
  }

  // Each source reads a function's text through a binding or a path written more than once: the read can
  // run while any of the functions written there is held, so each of them keeps its text.
  const writtenAgain: [string, string[], string[]][] = [
    [
      'a declaration read, then the name written with something else',
      ['function helper(x) { return x.y(); }', 'const texts = [helper.toString()];', 'helper = null;'],
      ['helper'],
    ],
    [
      'a let written with a second arrow on one branch',
      ['let helper = (x) => x.a();', 'if (module.exports.flag === undefined) helper = (x) => x.b();', 'const texts = [`${helper}`];'],
      ['helper', 'helper#2'],
    ],
    [
      'a function declared twice, and a var declared again with a second function',
      [
        'function helper(x) { return x.c(); }',
        'function helper(x) { return x.d(); }',
        'var other = function (x) { return x.e(); };',
        'var other = function (x) { return x.f(); };',
        'const texts = [String(helper), "(" + other + ")"];',
      ],
      ['helper', 'helper#2', 'other', 'other#2'],
    ],
    [
      'a var declared without a value, then assigned a function on each branch',
      ['var pick;', 'if (module.exports.flag) pick = function (x) { return x.l(); };', 'else pick = function (x) { return x.m(); };', 'const texts = [String(pick)];'],
      ['pick', 'pick#2'],
    ],
    [
      'a three-part path on module.exports',
      ['module.exports.helper = function (x) { return x.g(); };', 'const texts = [String(module.exports.helper)];'],
      ['module.exports.helper'],
    ],
    [
      'a four-part path, written with dots and with a string key',
      [
        'const a = { b: { c: {} } };',
        'a.b.c.d = function (x) { return x.h(); };',
        'a["b"].c["d"] = function (x) { return x.i(); };',
        'const texts = [Function.prototype.toString.call(a.b.c.d)];',
      ],
      ['a.b.c.d', 'a[b].c[d]'],
    ],
    [
      'a binding rewritten from itself, a path whose object is assigned again, a path assigned twice',
      [
        'let d = function (x) { return x.w(); };',
        'd = d.bind(null);',
        'let holder = {};',
        'holder.fn = function (x) { return x.v(); };',
        'holder = { fn: holder.fn };',
        'const twice = {};',
        'twice.fn = function (x) { return x.u(); };',
        'twice.fn = function (x) { return x.t(); };',
        'const texts = [String(d), `${holder.fn}`, "" + twice.fn];',
      ],
      ['d', 'holder.fn', 'twice.fn', 'twice.fn#2'],
    ],
  ];
  for (const [what, lines, names] of writtenAgain) {
    it(`leaves every function a binding or path read as text can hold as written: ${what}`, () => {
      const source = [...lines, 'function keep(x) { return x.k(); }', 'module.exports.keep = keep;', 'module.exports.texts = texts;'].join('\n');
      const out = transform(source)!;
      expect(out.plan.skipped).toEqual(names.map((name) => ({ name, reason: 'source-read' })));
      expect(out.plan.probes.map((p) => p.name)).toEqual(['keep']);
      const instrumented = evaluate(out.code).texts;
      expect(instrumented).toEqual(evaluate(source).texts);
      expect(instrumented.join('\n')).not.toMatch(/\$ps|__ps/);
    });
  }

  it('finds a function read through its own binding: its own name, before its declaration, from a nested scope', () => {
    const source = [
      'exports.f = function f(x) { return f.toString() + x.y(); };',
      'exports.s = "(" + later + ")";',
      'function later(x) { return x.z(); }',
      'function outer(helper2) { return function inner() { return `${helper}` + helper2; }; }',
      'const helper = (x) => x.k();',
      'implicit = function (x) { return x.j(); };',
      'exports.t = String(implicit);',
      'class Box { open(x) { return x.o(); } }',
      'exports.box = Box.toString();',
      'exports.outer = outer;',
    ].join('\n');
    const plan = planProbes(source, { file, package: pkg, trivialFunctions: true })!;
    expect(plan.skipped.filter((s) => s.reason === 'source-read').map((s) => s.name)).toEqual(['exports.f', 'later', 'helper', 'implicit', 'Box.open']);
    expect(plan.probes.map((p) => p.name)).toEqual(['outer', 'outer.inner']);
  });

  it('turns a concise arrow into a block that returns the same value', () => {
    const out = transform('module.exports = [x => ({ x }), (a, b) => (a, b), y => z => y + z];')!;
    const [obj, seq, curried] = evaluate(out.code);
    expect(obj(1)).toEqual({ x: 1 });
    expect(seq(1, 2)).toBe(2);
    expect(curried(1)(2)).toBe(3);
  });

  it('compiles return probes in only when asked', () => {
    const plain = transform('function f(a) { return a; }')!;
    expect(plain.code).not.toContain('__psv');
    const withReturn = transform('function f(a) { return a; } module.exports = f;', { returnProbes: true })!;
    const f0 = F(withReturn.plan, 0);
    expect(withReturn.code).toContain(`var __psv,__psr,__psf=typeof ${f0}=="function"&&${f0};if(__psf&&(__psr=__psf.p(new.target?"-1":"R1",this,a))){`);
    expect(withReturn.code).toContain('__psf?__psf.r(__psv,this):__psv');
    expect(evaluate(withReturn.code)(7)).toBe(7);
  });

  it('names probe globals after a key that depends only on the file and its source', () => {
    const source = 'function a(x) { return x.y(); } function b() { return c(); }';
    const one = planProbes(source, { file, package: pkg })!;
    const again = planProbes(source, { file, package: pkg })!;
    expect(one.key).toBe(again.key);
    expect(one.key).toBe(fileKey(one.prefix, source, false));
    expect(one.key).toMatch(/^_[0-9a-z]{10}$/);
    // Another source, another version or return probes give another key.
    expect(planProbes(source + ' ', { file, package: pkg })!.key).not.toBe(one.key);
    expect(planProbes(source, { file, package: { ...pkg, version: '1.2.4' } })!.key).not.toBe(one.key);
    expect(planProbes(source, { file, package: pkg, returnProbes: true })!.key).not.toBe(one.key);
    // Trivial functions change which functions get probes, so they change the key too.
    expect(planProbes(source, { file, package: pkg, trivialFunctions: true })!.key).not.toBe(one.key);
    const out = renderPlan(source, one, { prelude: 'none' });
    expect(out.code).toContain(`__psf=typeof $ps${one.key}0=="function"`);
    expect(out.code).toContain(`__psf=typeof $ps${one.key}1=="function"`);
  });

  it('keeps probe names exact whatever characters they hold', () => {
    const source = 'module.exports = { "a\\nb": function () { return x(); }, "c\\u2028d": function () { return y(); }, e: function () { return z(); } };';
    const out = transform(source)!;
    expect(out.plan.probes.map((p) => p.name)).toEqual(['module.exports.a\nb', 'module.exports.c\u2028d', 'module.exports.e']);
    evaluate(out.code);
    const [entry] = (globalThis as any).__patchstack_probes.m;
    expect(entry[4]).toEqual(['module.exports.a\nb', 'module.exports.c\u2028d', 'module.exports.e']);
    expect(entry[5]).toHaveLength(3 * FINGERPRINT_LENGTH);
  });

  it('accepts a plan back from a cache only if it fits the file, and renders it the same', () => {
    const source = 'function a(x) { return x.y(); }';
    const plan = planProbes(source, { file, package: pkg })!;
    const cached = JSON.parse(JSON.stringify(plan));
    const expected = { prefix: plan.prefix, returnProbes: false };
    expect(checkPlan(cached, source, expected)).toBeNull();
    expect(renderPlan(source, cached, { prelude: 'none' }).code).toBe(renderPlan(source, plan, { prelude: 'none' }).code);
    // A plan carries no code: what reaches the output is an identifier or a fixed template.
    expect(checkPlan({ ...cached, sites: [{ ...cached.sites[0], args: ['x);process.exit(1'] }] }, source, expected)).toBe('bad parameter list');
    expect(checkPlan({ ...cached, ops: [[source.length + 5, 0, 0]] }, source, expected)).toBe('insertions out of order');
    expect(checkPlan({ ...cached, ops: [[3, 9, 0]] }, source, expected)).toBe('bad insertion kind');
    expect(checkPlan(cached, source + ' ', expected)).toBe('key differs');
    expect(checkPlan(cached, source, { ...expected, prefix: 'other@1.0.0:x.js:' })).toBe('prefix differs');
    expect(checkPlan({ ...cached, ops: [[20, 0, 0], [10, 0, 0]] }, source, expected)).toBe('insertions out of order');
    // A plan from before skipped functions carried a reason is planned again.
    expect(checkPlan({ ...cached, skipped: ['f'] }, source, expected)).toBe('bad skipped list');
    expect(checkPlan({ ...cached, skipped: [{ name: 'f', reason: 'other' }] }, source, expected)).toBe('bad skipped list');
    expect(checkPlan({ ...cached, skipped: [{ name: 'f', reason: 'source-read' }] }, source, expected)).toBeNull();
  });

  it('registers the module and defines its probe globals before any of its code runs', () => {
    const out = transform('module.exports = function f() { return g(); };')!;
    evaluate(out.code);
    const g = globalThis as any;
    expect(g.__patchstack_probes.m).toEqual([
      [out.plan.key, 1, 'demo@1.2.3:lib/index.js:', 2, ['module.exports'], expect.stringMatching(/^[0-9a-f]{8}$/)],
    ]);
    expect(Object.getOwnPropertyDescriptor(globalThis, F(out.plan, 0))).toMatchObject({ value: 0, enumerable: false, writable: true });
  });

  it('can leave the names to the probe map', () => {
    const out = transformProbes('function f() { return g(); }', { file, package: pkg, prelude: 'register', names: 'manifest' })!;
    expect(out.code).toContain(`.r("${out.plan.key}",1,"demo@1.2.3:lib/index.js:",2);`);
  });

  it('leaves trivial functions without a probe, names them the same, and lists them', () => {
    const source = [
      'function get(o) { return o.value; }',
      'const same = (a, b) => a === b;',
      'function noop() {}',
      'function calls(a) { return a.trim(); }',
      'function get2(o) { return o.value; }',
      'function assigns(o) { return o.x = 1; }',
      "function safeGet(o, k) { return k == '__proto__' ? undefined : o[k]; }",
      "function first(a) { return a[0] || a['x']; }",
    ].join('\n');
    const plan = planProbes(source, { file, package: pkg })!;
    expect(plan.probes.map((p) => p.name)).toEqual(['calls', 'assigns', 'safeGet']);
    expect(plan.skipped).toEqual(['get', 'same', 'noop', 'get2', 'first'].map((name) => ({ name, reason: 'trivial' })));
    const all = planProbes(source, { file, package: pkg, trivialFunctions: true })!;
    expect(all.probes.map((p) => p.name)).toEqual(['get', 'same', 'noop', 'calls', 'get2', 'assigns', 'safeGet', 'first']);
  });

  it('records where each function is, to map a line of a fix to the probe around it', () => {
    const source = 'const a = 1;\nfunction outer(x) {\n  return [x].map(function inner(y) {\n    return y.z();\n  });\n}\n';
    const plan = planProbes(source, { file, package: pkg })!;
    const outer = plan.probes.find((p) => p.name === 'outer')!;
    expect(outer).toMatchObject({ line: 2, endLine: 6, start: source.indexOf('function outer') });
    expect(probesAt(plan, { line: 4 }).map((p) => p.id)).toEqual(['demo@1.2.3:lib/index.js:outer.inner', 'demo@1.2.3:lib/index.js:outer']);
    expect(probesAt(plan, source.indexOf('return [x]')).map((p) => p.name)).toEqual(['outer']);
    expect(probesAt(plan, { line: 1 })).toEqual([]);
  });

  it('says whether a file has ES module syntax', () => {
    expect(planProbes('export function f() { return g(); }', { file, package: pkg })!.esm).toBe(true);
    expect(planProbes('function f() { return import.meta.url.x(); }', { file, package: pkg })!.esm).toBe(true);
    expect(planProbes('module.exports = function f() { return g(); };', { file, package: pkg })!.esm).toBe(false);
    // The extension decides where it can: a `.mjs` file is a module with no import or export in it.
    const plain = 'globalThis.poly = function poly(a) { return a.map((x) => x * 2); };';
    expect(planProbes(plain, { file: '/app/node_modules/demo/poly.mjs', package: pkg })!.esm).toBe(true);
    expect(planProbes(plain, { file: '/app/node_modules/demo/poly.mts', package: pkg })!.esm).toBe(true);
    expect(planProbes(plain, { file: '/app/node_modules/demo/poly.cjs', package: pkg })!.esm).toBe(false);
    expect(planProbes(plain, { file: '/app/node_modules/demo/poly.js', package: pkg })!.esm).toBe(false);
  });

  it('leaves a file that already carries probes alone', () => {
    const out = transform('module.exports = function f() { return g(); };')!;
    expect(planProbes(out.code, { file, package: pkg })).toBeNull();
  });

  it('defines the same stub whether the stub source runs or the module is evaluated with it inline', () => {
    runInThisContext(STUB_SOURCE);
    const g = globalThis as any;
    expect(typeof g.__patchstack_probes.r).toBe('function');
    expect(Object.keys(globalThis)).not.toContain('__patchstack_probes');
  });
});

describe('the source-read scan', () => {
  const ts = requireFrom(import.meta.url)('typescript');
  const work = (source: string, limit?: number): SourceReadWork => {
    const done: SourceReadWork = { steps: 0, ...(limit !== undefined ? { limit } : {}) };
    sourceReadFunctions(ts, ts.createSourceFile('/app/node_modules/demo/index.js', source, ts.ScriptTarget.Latest, true), done);
    return done;
  };
  // Minified shapes that share one-letter names: many scopes each defining and reading `e`, and one
  // global name assigned a function and read many times.
  const flat = (n: number) => Array.from({ length: n }, (_, i) => `function a${i}(t){var e=function(){return t+1};return ""+e+t}`).join('');
  const global = (n: number) => 'var e;' + Array.from({ length: n }, (_, i) => `e=function(){return ${i}};y=""+e;function g${i}(q){return q(${i})+1}`).join('');

  it('does work in proportion to the file, not to reads times definitions', () => {
    for (const shape of [flat, global]) {
      const one = work(shape(1000)).steps;
      const four = work(shape(4000)).steps;
      expect(four).toBeGreaterThan(0);
      expect(four / one).toBeLessThan(4.5);
    }
  });

  it('stops at its bound, and the file is then left without probes', () => {
    expect(() => work(flat(50), 10)).toThrow(SourceReadBound);
    expect(work(flat(50)).steps).toBeGreaterThan(10);
    // Two thousand functions read by name from 200 scopes down: every read walks every scope up.
    const names = 2000;
    const depth = 200;
    const defs = Array.from({ length: names }, (_, i) => `function r${i}(){}`).join('');
    const reads = 'x=`' + Array.from({ length: names }, (_, i) => `\${r${i}}`).join('') + '`;';
    const nested = (inner: string) => 'function keep(t){return t.k()}' + '(function(t){'.repeat(depth) + inner + '})(1);'.repeat(depth);
    const options = { file: '/app/node_modules/demo/index.js', package: { name: 'demo', version: '1.2.3', dir: '/app/node_modules/demo' } };
    expect(() => work(defs + nested(reads))).toThrow(SourceReadBound);
    expect(planProbes(defs + nested(''), options)).not.toBeNull();
    expect(planProbes(defs + nested(reads), options)).toBeNull();
  });
});

describe('plans', () => {
  it('list insertions in source order when a parameter default holds a function', () => {
    const source = 'class Batcher { constructor(key, schedule = (fn) => fn()) { this.s = schedule; } }\nexports.Batcher = Batcher;\nfunction g(a, b = (x) => x + a()) { return a(b); }\nexports.g = g;\n';
    const plan = planProbes(source, { file, package: pkg })!;
    const positions = plan.ops.map(([pos]) => pos);
    expect(positions).toEqual([...positions].sort((x, y) => x - y));
    // A fresh plan passes its own check, so the plan cache can use it.
    expect(checkPlan(JSON.parse(JSON.stringify(plan)), source, { prefix: plan.prefix, returnProbes: false })).toBeNull();
  });
});

describe('function fingerprints', () => {
  it('are the configured length of hex', () => {
    expect(fingerprintSource('function f(a) { return a + 1; }')).toMatch(new RegExp(`^[0-9a-f]{${FINGERPRINT_LENGTH}}$`));
  });

  it('ignore formatting, comments, semicolons and local names', () => {
    const readable = `function parse(input, options) {
      // split on separators
      const parts = input.split(options.delimiter);
      return parts.map(function (part) { return part.trim(); });
    }`;
    const minified = 'function n(t,e){const r=t.split(e.delimiter);return r.map(function(t){return t.trim()})}';
    expect(fingerprintSource(minified)).toBe(fingerprintSource(readable));
  });

  it('change when behaviour-relevant tokens change', () => {
    expect(fingerprintSource('function f(a) { return a.x; }')).not.toBe(fingerprintSource('function f(a) { return a.y; }'));
    expect(fingerprintSource('function f() { return "a"; }')).not.toBe(fingerprintSource('function f() { return "b"; }'));
  });

  it('match between a CommonJS and an ESM build of the same function', () => {
    const body = 'function merge(target, source) { for (const key in source) { target[key] = source[key]; } return target; }';
    const cjs = planProbes(`'use strict';\n${body}\nmodule.exports = merge;`, { file, package: pkg })!;
    const esm = planProbes(`export ${body}`, { file: '/app/node_modules/demo/esm/index.mjs', package: pkg })!;
    expect(cjs.probes[0]!.fingerprint).toBe(esm.probes[0]!.fingerprint);
  });

  it('read regular expressions and template literals as single tokens', () => {
    const a = 'function f(s) { return s.replace(/}/g, `${"{"}`) }';
    const b = 'function g(t){return t.replace(/}/g,`${"{"}`)}';
    expect(fingerprintSource(a)).toBe(fingerprintSource(b));
  });
});

describe('source maps', () => {
  it('map a megabyte on one line without quadratic cost', () => {
    const src = Array.from({ length: 20000 }, (_, i) => `function f${i}(a,b){var c=a+b;return g(c)*h(a)+k(b)}`).join(';');
    const plan = planProbes(src, { file: '/app/node_modules/x/index.js', package: { name: 'x', version: '1.0.0', dir: '/app/node_modules/x' } })!;
    const started = performance.now();
    const out = renderPlan(src, plan, { prelude: 'none', sourceMap: true, sourceName: 'index.js' });
    // Quadratic line tracking took several seconds here.
    expect(performance.now() - started).toBeLessThan(1500);
    expect(out.map!.mappings.includes(';')).toBe(false);
    // Planning a megabyte takes seconds of its own on a loaded machine; the bound above is the render's.
  }, 30_000);

  const decode = (mappings: string) => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const lines: Array<Array<[number, number, number]>> = [];
    let origLine = 0;
    let origCol = 0;
    for (const line of mappings.split(';')) {
      const out: Array<[number, number, number]> = [];
      let gen = 0;
      for (const seg of line ? line.split(',') : []) {
        const values: number[] = [];
        let shift = 0;
        let value = 0;
        for (const c of seg) {
          const digit = chars.indexOf(c);
          value += (digit & 31) << shift;
          if (digit & 32) shift += 5;
          else {
            values.push(value & 1 ? -(value >> 1) : value >> 1);
            value = 0;
            shift = 0;
          }
        }
        gen += values[0]!;
        origLine += values[2]!;
        origCol += values[3]!;
        out.push([gen, origLine, origCol]);
      }
      lines.push(out);
    }
    return lines;
  };

  it('map every original word back to its own line and column', () => {
    const source = 'const a = 1;\nfunction f(x) { return helper(x) + a; }\nconst g = (y) => y * 2;';
    const out = transformProbes(source, { file, package: pkg, prelude: 'register', sourceMap: true, trivialFunctions: true })!;
    const lines = decode(out.map!.mappings);
    const generated = out.code.split('\n');
    for (const word of ['helper', 'return helper', 'y * 2']) {
      const origLine = source.split('\n').findIndex((l) => l.includes(word));
      const genCol = generated[origLine]!.indexOf(word);
      const segment = [...lines[origLine]!].reverse().find(([gen]) => gen <= genCol)!;
      expect(segment[1]).toBe(origLine);
      expect(segment[2]).toBe(source.split('\n')[origLine]!.indexOf(word));
    }
  });
});

describe('CommonJS export forms', () => {
  it('leaves the re-export and export getter forms as written, so an ES module still imports their names', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { pathToFileURL } = await import('node:url');
    const dir = mkdtempSync(join(tmpdir(), 'ps-cjs-forms-'));
    try {
      writeFileSync(join(dir, 'inner.cjs'), 'exports.unref = function unref(v) { return v; };\nexports.ref = function ref(v) { return { value: v }; };\n');
      writeFileSync(join(dir, 'leaf.cjs'), 'exports.leaf = function leaf() { return 1; };\n');
      const source = `'use strict';
Object.defineProperty(exports, '__esModule', { value: true });
var inner = require('./inner.cjs');
var leafModule = require('./leaf.cjs');
function compile(template) { return template.trim(); }
exports.compile = compile;
Object.defineProperty(exports, 'leaf', { enumerable: true, get: function () { return leafModule.leaf; } });
Object.keys(inner).forEach(function (k) {
  if (k !== 'default' && !Object.prototype.hasOwnProperty.call(exports, k)) exports[k] = inner[k];
});
`;
      const out = transform(source)!;
      // The function the module defines still has its probe; the export forms have none, and say why.
      expect(out.plan.probes.map((p) => p.name)).toEqual(['compile']);
      expect(out.plan.skipped.map((s) => s.reason)).toEqual(['export-form', 'export-form']);
      expect(checkPlan(JSON.parse(JSON.stringify(out.plan)), source, { prefix: out.plan.prefix, returnProbes: out.plan.returnProbes, patchSites: out.plan.patchSites })).toBeNull();
      writeFileSync(join(dir, 'outer.cjs'), out.code);
      const imported = await import(pathToFileURL(join(dir, 'outer.cjs')).href);
      expect(Object.keys(imported).filter((k) => k !== 'default' && k !== 'module.exports').sort()).toEqual(['compile', 'leaf', 'ref', 'unref']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves Babel's re-export form, with the getter inside it, as written", () => {
    const form = `Object.keys(_x).forEach(function (key) {
  if (key === "default" || key === "__esModule") return;
  if (key in exports && exports[key] === _x[key]) return;
  Object.defineProperty(exports, key, { enumerable: true, get: function () { return _x[key]; } });
});`;
    const out = transform(`${form}\nfunction other(a) { return a.b(); }\n`)!;
    expect(out.plan.probes.map((p) => p.name)).toEqual(['other']);
    expect(out.code).toContain(form);
  });

  it('probes a callback of Object.keys(x).forEach that does not write the exports', () => {
    const out = transform(`var services = {};
Object.keys(raw).forEach(function normalise(key) { services[key.toLowerCase()] = raw[key]; });
`)!;
    expect(out.plan.probes.map((p) => p.name)).toEqual(['normalise']);
  });
});

describe('the TypeScript compiler the transform uses', () => {
  const real = createRequire(import.meta.url)('typescript');
  const tried: string[] = [];
  const loader = (byPlace: (from: string) => unknown) => (from: string) => {
    tried.push(from);
    return byPlace(from);
  };
  const fromApp = (from: string) => !from.startsWith('file:');
  beforeEach(() => {
    tried.length = 0;
    setCompilerLoader(null);
  });

  it("takes the app's own copy first", () => {
    setCompilerLoader(loader(() => real));
    expect(compiler()).toBe(real);
    expect(tried).toHaveLength(1);
    expect(fromApp(tried[0]!)).toBe(true);
    setCompilerLoader(null);
  });

  it("falls back to Connect's copy where the app's has no compiler API (TypeScript 7) or is missing", () => {
    setCompilerLoader(loader((from) => (fromApp(from) ? { version: '7.0.2' } : real)));
    expect(compiler()).toBe(real);
    setCompilerLoader(loader((from) => {
      if (fromApp(from)) throw new Error('Cannot find module');
      return real;
    }));
    expect(compiler()).toBe(real);
    setCompilerLoader(null);
  });

  it('plans nothing, and says why, where no usable compiler is found', () => {
    setCompilerLoader(loader(() => {
      throw new Error('Cannot find module');
    }));
    expect(compiler()).toBeNull();
    expect(planProbes('module.exports = function f() { return g(); };', { file, package: pkg })).toBeNull();
    expect(NO_COMPILER).toMatch(/probes are off.*TypeScript/);
    setCompilerLoader(loader(() => ({ ...real, version: '4.9.5' })));
    expect(compiler()).toBeNull();
    setCompilerLoader(null);
    expect(compiler()).not.toBeNull();
  });
});
