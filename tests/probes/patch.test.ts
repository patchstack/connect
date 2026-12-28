import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { renderPlan, planProbes, transformProbes, siteDescriptor } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, probeStatus, ProbeBlockedError, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { linkProbes, probeCoverage } from '../../src/protect/probes/link.js';
import { probeRuleProblem } from '../../src/protect/probes/rules.js';
import { summarise } from '../../src/protect/probes/patch.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resetProbeGlobals, scratchDir } from './helpers.js';
import { runIn } from './environments.js';

/** Instrument a CommonJS module of package `lib` and evaluate it in this realm. */
function load(source: string, opts: { name?: string; returnProbes?: boolean } = {}): any {
  const name = opts.name ?? 'lib';
  const dir = `/app/node_modules/${name}`;
  const out = transformProbes(source, {
    file: `${dir}/index.js`,
    package: { name, version: '1.0.0', dir },
    prelude: 'inline',
    returnProbes: opts.returnProbes,
    trivialFunctions: true,
  })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

let events: any[] = [];
const patchRule = (patch: unknown[], over: Record<string, unknown> = {}) => ({
  id: 'P1',
  probe: { package: 'lib', function: 'exports.f' },
  check: { on: 'arg:0', type: 'present' },
  action: 'patch',
  mode: 'block',
  patch,
  ...over,
});
const activate = (...rules: any[]) => {
  const result = activateProbeRules(rules);
  expect(result.rejected).toEqual([]);
  expect(result.unsupported).toEqual([]);
  return result;
};

describe('patch rules', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false });
  });

  it('describe what each probe site can take', () => {
    const site = (src: string) => {
      const plan = planProbes(src, { file: '/app/node_modules/lib/index.js', trivialFunctions: true })!;
      return siteDescriptor(plan.sites[0]!);
    };
    expect(site('function f(a, b) { return a + b; }')).toBe('R11');
    expect(site('function f(a, { b }, ...rest) { return a; }')).toBe('R10+*');
    expect(site('function* f(a) { yield a; }')).toBe('-1');
    expect(site('class A { constructor(a) { this.a = a; } }')).toBe('-1');
    expect(site('function f() { return arguments[0]; }')).toBe('R*');
    expect(site('async function f(a) { return a; }')).toBe('R1');
  });

  it('give a parameter a new value, and copy an argument before changing it', () => {
    const lib = load('exports.f = function f(opts, n) { return [opts.mode, opts.keep, n]; };');
    activate(patchRule([
      { op: 'clamp', at: 'arg:0.mode', mask: 0o777 },
      { op: 'set', at: 'arg:1', value: 2 },
    ]));
    const opts = { mode: 0o4755, keep: 'yes' };
    expect(lib.f(opts, 1)).toEqual([0o755, 'yes', 2]);
    // The caller's object is unchanged.
    expect(opts).toEqual({ mode: 0o4755, keep: 'yes' });
    expect(events[0]).toMatchObject({ action: 'patch', patched: true, changes: [
      { op: 'clamp', at: 'arg:0.mode', before: 'number', after: 'number' },
      { op: 'set', at: 'arg:1', before: 'number', after: 'number' },
    ] });
    expect(probeStatus()!.stats).toMatchObject({ patched: 1, patchFailed: 0 });
  });

  it('change an object the caller passed only when the operation says in_place', () => {
    const lib = load('exports.f = function f(h) { return Object.keys(h).join(","); };');
    activate(patchRule([{ op: 'delete', at: 'arg:0', keys: ['connection'], keys_from: 'arg:0.connection', in_place: true }]));
    const headers = { connection: 'keep-alive, X-Internal', 'x-internal': '1', accept: '*/*' };
    expect(lib.f(headers)).toBe('accept');
    expect(headers).toEqual({ accept: '*/*' });
  });

  it('rewrite strings through fixed steps', () => {
    const lib = load('exports.f = function f(s) { return s; };');
    const run = (steps: unknown[], input: string) => {
      deactivateProbeRules();
      activate(patchRule([{ op: 'rewrite', at: 'arg:0', steps }]));
      return lib.f(input);
    };
    expect(run([{ fn: 'lower' }, { fn: 'trim' }], '  Application/JSON ')).toBe('application/json');
    expect(run([{ fn: 'percent_decode' }, { fn: 'collapse', char: '/' }], '/a%2F%2F/b//c')).toBe('/a/b/c');
    expect(run([{ fn: 'cut_at', char: '?' }], '/@fs/x?import')).toBe('/@fs/x');
    expect(run([{ fn: 'strip', pattern: '/[\\r\\n]/' }], 'id\r\nevent: x')).toBe('idevent: x');
    expect(run([{ fn: 'replace', pattern: '/^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/i', with: '$1' }], '::ffff:10.0.0.1')).toBe('10.0.0.1');
    expect(run([{ fn: 'truncate', length: 3 }], 'abcdef')).toBe('abc');
    expect(run([{ fn: 'percent_encode' }], 'a.b/c')).toBe('a.b%2Fc');
  });

  it('return a value without running the body, and call the function\'s own callback with an error', async () => {
    const lib = load(`
      let ran = 0;
      exports.f = function f(id) { ran++; return 'body'; };
      exports.g = function g(chunk, cb) { ran++; cb(null); };
      exports.ran = () => ran;
    `);
    activate(patchRule([{ op: 'return', value: null }]));
    expect(lib.f('x')).toBeNull();
    expect(lib.ran()).toBe(0);
    deactivateProbeRules();
    activate(patchRule([{ op: 'callback_error', callback: 'arg:1', code: 'WS_ERR_TOO_MANY', message: 'too many fragments' }], { probe: { package: 'lib', function: 'exports.g' } }));
    let got: any;
    expect(lib.g('c', (e: any) => (got = e))).toBeUndefined();
    // On a later tick, as an asynchronous API calls back.
    expect(got).toBeUndefined();
    await Promise.resolve();
    expect(got).toMatchObject({ code: 'WS_ERR_TOO_MANY', message: 'too many fragments' });
    expect(lib.ran()).toBe(0);
    // A callback that throws is reported, not thrown into the caller or left uncaught.
    const errors: Error[] = [];
    configureProbes({ report: (e: any) => events.push(e), onError: (e: Error) => errors.push(e), blockOutsideRequests: false });
    expect(lib.g('c', () => { throw new Error('callback failed'); })).toBeUndefined();
    await Promise.resolve();
    expect(errors.map((e) => e.message)).toEqual([expect.stringContaining('the callback threw: callback failed')]);
  });

  it('never return early from a function called with new', () => {
    const lib = load('exports.f = function f(a) { this.a = a; return undefined; };');
    activate(patchRule([{ op: 'return', value: null }]));
    expect(lib.f('x')).toBeNull();
    const made = new lib.f('x');
    expect(made.a).toBe('x');
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('called with new') });
  });

  it('give a rest parameter its new values as one array, and an arguments site only the arguments the call has', () => {
    const lib = load(`
      exports.f = function f(a, ...rest) { return [a, rest]; };
      exports.g = function g(a) { return [a, arguments.length, arguments[1]]; };
    `);
    activate(patchRule([{ op: 'set', at: 'arg:2', value: 'z' }]));
    expect(lib.f('a', 'b', 'c')).toEqual(['a', ['b', 'z']]);
    deactivateProbeRules();
    activate(patchRule([{ op: 'set', at: 'arg:1', value: 'z' }], { probe: { package: 'lib', function: 'exports.g' } }));
    expect(lib.g('a', 'b')).toEqual(['a', 2, 'z']);
    expect(lib.g('a')).toEqual(['a', 1, undefined]);
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('has no argument 1') });
  });

  it('copy an array without running a getter on it', () => {
    const lib = load('exports.f = function f(list) { return list[0]; };');
    activate(patchRule([{ op: 'set', at: 'arg:0.0', value: 'safe' }]));
    let reads = 0;
    const list = ['a', 'b'];
    Object.defineProperty(list, 1, { get: () => (reads++, 'b'), enumerable: true });
    expect(lib.f(list)).toBe('a');
    expect(reads).toBe(0);
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('accessor') });
  });

  it('never copy or change a proxy, whose traps could keep or drop a write otherwise than they say', () => {
    const lib = load('exports.f = function f(o) { return o.mode; };');
    const asked: string[] = [];
    const proxied = () => new Proxy({ mode: 'open', nested: { mode: 'open' } }, {
      getOwnPropertyDescriptor: (t, k) => (asked.push(`describe ${String(k)}`), Reflect.getOwnPropertyDescriptor(t, k)),
      ownKeys: (t) => (asked.push('keys'), Reflect.ownKeys(t)),
      getPrototypeOf: (t) => (asked.push('prototype'), Reflect.getPrototypeOf(t)),
      deleteProperty: () => (asked.push('delete'), true),
      defineProperty: () => (asked.push('define'), true),
    });
    for (const patch of [
      [{ op: 'delete', at: 'arg:0', keys: ['mode'], in_place: true }],
      [{ op: 'set', at: 'arg:0.mode', value: 'closed', in_place: true }],
      [{ op: 'set', at: 'arg:0.mode', value: 'closed' }],
    ]) {
      deactivateProbeRules();
      activate(patchRule(patch));
      expect(lib.f(proxied())).toBe('open');
      expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('proxy') });
    }
    deactivateProbeRules();
    activate(patchRule([{ op: 'delete', at: 'arg:0.nested', keys: ['mode'], in_place: true }]));
    const holder = { nested: proxied() };
    expect(lib.f(holder)).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('proxy') });
    expect(asked).toEqual([]);
  });

  it('keep an async function returning a promise, and refuse to return early from a generator', async () => {
    const lib = load(`
      exports.f = async function f(x) { return 'body'; };
      exports.g = function* g(x) { yield 'body'; };
    `);
    activate(patchRule([{ op: 'return', value: 'fallback' }]));
    await expect(lib.f(1)).resolves.toBe('fallback');
    deactivateProbeRules();
    activate(patchRule([{ op: 'return', value: 'fallback' }], { probe: { package: 'lib', function: 'exports.g' } }));
    expect([...lib.g(1)]).toEqual(['body']);
    expect(events.at(-1)).toMatchObject({ patched: false, patchError: expect.stringContaining('cannot return early') });
  });

  it('report the change in monitor mode and make none', () => {
    const lib = load('exports.f = function f(s) { return s; };');
    activate(patchRule([{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'trim' }] }], { mode: 'monitor' }));
    expect(lib.f('  key  ')).toBe('  key  ');
    expect(events[0]).toMatchObject({ patched: false, changes: [{ op: 'rewrite', at: 'arg:0', before: 'string(7)', after: 'string(3)' }] });
    expect(events[0].patchError).toBeUndefined();
  });

  it('run the call unchanged and report it when the patch cannot be made', () => {
    const lib = load(`
      exports.f = function f(o) { return o; };
      exports.d = function d({ a }) { return a; };
    `);
    // A type that does not match, a frozen object changed in place, a class instance copied.
    for (const [patch, input, reason] of [
      [[{ op: 'rewrite', at: 'arg:0.a', steps: [{ fn: 'lower' }] }], { a: 1 }, 'not a string'],
      [[{ op: 'set', at: 'arg:0.a', value: 2, in_place: true }], Object.freeze({ a: 1 }), 'not a writable data property'],
      [[{ op: 'set', at: 'arg:0.a', value: 2 }], new (class X { a = 1; })(), 'can only be changed in place'],
      [[{ op: 'set', at: 'arg:0.a', value: 'two' }], { a: 1 }, 'not a number'],
    ] as const) {
      deactivateProbeRules();
      events = [];
      activate(patchRule(patch as unknown[]));
      expect(lib.f(input)).toBe(input);
      expect(events[0]).toMatchObject({ patched: false, patchError: expect.stringContaining(reason) });
    }
    // Nothing is written when a later operation fails.
    deactivateProbeRules();
    const o = { a: 1, b: 'x' };
    activate(patchRule([{ op: 'set', at: 'arg:0.a', value: 2, in_place: true }, { op: 'clamp', at: 'arg:0.b', max: 1, in_place: true }]));
    lib.f(o);
    expect(o).toEqual({ a: 1, b: 'x' });
    // A destructured parameter cannot be given a new value.
    deactivateProbeRules();
    events = [];
    activate(patchRule([{ op: 'set', at: 'arg:0', value: { a: 2 } }], { probe: { package: 'lib', function: 'exports.d' } }));
    expect(lib.d({ a: 1 })).toBe(1);
    expect(events[0].patchError).toContain('cannot be given a new value');
    expect(probeStatus()!.stats.patchFailed).toBeGreaterThan(0);
  });

  it('apply a patch rule anew when its effective mode changes, and keep it through identical refreshes', () => {
    const rule = (over: Record<string, unknown> = {}) => patchRule([{ op: 'delete', at: 'arg:0', keys: ['outputName'] }], { probe: { package: 'modes', function: 'exports.f' }, ...over });
    // Held to reporting, a block rule runs as a monitor one does: the same behaviour.
    activateProbeRules([rule()], { forceMonitor: true });
    load('exports.f = function f(o) { return o; };', { name: 'modes' });
    expect(activateProbeRules([rule({ mode: 'monitor' })]).restart).toEqual([]);
    expect(activateProbeRules([rule()], { forceMonitor: true }).restart).toEqual([]);
    // Let go, it patches: applied anew, after the package loaded.
    expect(activateProbeRules([rule()]).restart).toEqual(['P1']);
    expect(activateProbeRules([rule()]).restart).toEqual(['P1']);
  });

  it('block a call whose patch stopped at one of its limits inside a request, where the patch rule is the only rule', async () => {
    const lib = load('exports.f = function f(o) { return o.outputName ?? \'safe\'; };');
    const wide = (n: number) => ({ outputName: 'x', ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i])) });
    // Blocks happen only inside a request: no block rule asks for one, the patch rule must.
    activate(patchRule([{ op: 'delete', at: 'arg:0', keys: ['outputName'] }]));
    expect(probeStatus()!.requestContext).toBe(true);
    expect(await runInProbeRequest({ method: 'GET', path: '/' }, async () => lib.f(wide(10)))).toBe('safe');
    await expect(runInProbeRequest({ method: 'GET', path: '/' }, async () => lib.f(wide(1100)))).rejects.toThrow(ProbeBlockedError);
    expect(events.at(-1)).toMatchObject({ ruleId: 'P1', patched: false, blocked: true, patchError: expect.stringContaining('too many keys') });
    expect(events.at(-1).outsideRequest).toBeUndefined();
    // Outside a request it reports, and the call runs unchanged.
    expect(lib.f(wide(1100))).toBe('x');
    expect(events.at(-1)).toMatchObject({ blocked: false, outsideRequest: true });
    // In monitor mode the rule never blocks, so a request needs no context for it.
    deactivateProbeRules();
    activate(patchRule([{ op: 'delete', at: 'arg:0', keys: ['outputName'] }], { mode: 'monitor' }));
    expect(await runInProbeRequest({ method: 'GET', path: '/' }, async () => lib.f(wide(1100)))).toBe('x');
  });

  it('block a call whose patch stopped at one of its limits, in a request and in block mode', () => {
    const lib = load('exports.f = function f(o) { return o.outputName ?? \'safe\'; };');
    const wide = (n: number) => ({ outputName: 'x', ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i])) });
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: true });
    activate(patchRule([{ op: 'delete', at: 'arg:0', keys: ['outputName'] }]));
    expect(lib.f(wide(10))).toBe('safe');
    // Past the copy limit: the call does not run unchanged.
    expect(() => lib.f(wide(1100))).toThrow(ProbeBlockedError);
    expect(events.at(-1)).toMatchObject({ patched: false, blocked: true, patchError: expect.stringContaining('too many keys') });
    // A patch that does not fit the value (another type) still lets the call run.
    deactivateProbeRules();
    activate(patchRule([{ op: 'rewrite', at: 'arg:0.outputName', steps: [{ fn: 'lower' }] }]));
    expect(lib.f({ outputName: 1 })).toBe(1);
    // inconclusive: report, or monitor mode, never blocks.
    deactivateProbeRules();
    activate(patchRule([{ op: 'delete', at: 'arg:0', keys: ['outputName'] }], { inconclusive: 'report' }));
    expect(lib.f(wide(1100))).toBe('x');
    deactivateProbeRules();
    activate(patchRule([{ op: 'delete', at: 'arg:0', keys: ['outputName'] }], { mode: 'monitor' }));
    expect(lib.f(wide(1100))).toBe('x');
  });

  it('never run an application getter or setter', () => {
    const lib = load('exports.f = function f(o) { return o.x; };');
    let gets = 0;
    let sets = 0;
    const o = { get x() { gets++; return 'g'; }, set x(v) { sets++; } };
    activate(patchRule([{ op: 'rewrite', at: 'arg:0.x', steps: [{ fn: 'upper' }], in_place: true }]));
    lib.f(o);
    deactivateProbeRules();
    activate(patchRule([{ op: 'set', at: 'arg:0.x', value: 'v' }]));
    lib.f(o);
    expect(gets).toBe(2); // the function's own reads only
    expect(sets).toBe(0);
  });

  it('change the function\'s own arguments where its body reads them', () => {
    const lib = load('exports.f = function f() { return arguments[0]; };');
    activate(patchRule([{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'lower' }] }]));
    expect(lib.f('ABC')).toBe('abc');
  });

  it('change this only in place', () => {
    const lib = load('exports.F = class F { constructor() { this._boundary = "0123"; } boundary() { return this._boundary; } };');
    activate(patchRule([{ op: 'set', at: 'this._boundary', generator: 'random_hex', length: 24, in_place: true }], {
      probe: { package: 'lib', function: 'F.boundary' },
      check: { on: 'this._boundary', type: 'present' },
    }));
    const b = new lib.F().boundary();
    expect(b).toMatch(/^[0-9a-f]{24}$/);
    expect(probeRuleProblem(patchRule([{ op: 'set', at: 'this.x', value: 1 }]))).toContain('only in place');
  });

  it('fill words or bytes from a secure random source, as many as the value replaced', () => {
    // A helper that makes random words with Math.random.
    const lib = load(`
      function WordArray(words, sigBytes) { this.words = words; this.sigBytes = sigBytes; }
      exports.random = function random(nBytes) { var words = []; for (var i = 0; i < nBytes; i += 4) words.push((Math.random() * 0x100000000) | 0); return new WordArray(words, nBytes); };
      exports.salt = function salt(n) { return Buffer.alloc(n, 7); };
    `, { returnProbes: true });
    activate(
      patchRule([{ op: 'set', at: 'return.words', generator: 'random_words', in_place: true }], { id: 'w', probe: { package: 'lib', function: 'exports.random' }, check: { on: 'return.words', type: 'present' } }),
      patchRule([{ op: 'set', at: 'return', generator: 'random_bytes' }], { id: 'b', probe: { package: 'lib', function: 'exports.salt' }, check: { on: 'return', type: 'present' } }),
    );
    const random = Math.random;
    Math.random = () => 0;
    try {
      const a = lib.random(16);
      const b = lib.random(16);
      expect(a.sigBytes).toBe(16);
      expect(a.words).toHaveLength(4);
      expect(a.words.every((w: number) => Number.isInteger(w) && w >= -0x80000000 && w <= 0x7fffffff)).toBe(true);
      expect(a.words).not.toEqual([0, 0, 0, 0]);
      expect(a.words).not.toEqual(b.words);
    } finally {
      Math.random = random;
    }
    const salt = lib.salt(12);
    expect(Buffer.isBuffer(salt)).toBe(true);
    expect(salt).toHaveLength(12);
    expect([...salt].every((x) => x === 7)).toBe(false);
    expect(probeRuleProblem(patchRule([{ op: 'return', generator: 'random_bytes' }]))).toContain('needs a length');
    expect(probeRuleProblem(patchRule([{ op: 'set', at: 'arg:0', generator: 'random_words', length: 5000 }]))).toContain('from 1 to 4096');
    expect(probeRuleProblem(patchRule([{ op: 'set', at: 'arg:0', generator: 'random_bytes', length: 32 }]))).toBeNull();
  });

  it('replace a return value where return probes are compiled in', () => {
    const lib = load('exports.f = function f(s) { return { ok: s, extra: 1 }; };', { returnProbes: true });
    activate(patchRule([{ op: 'delete', at: 'return', keys: ['extra'] }], { check: { on: 'return.extra', type: 'present' } }));
    expect(lib.f('a')).toEqual({ ok: 'a' });
  });

  it('take the first patch that applies, and still let a block stop the call', () => {
    const lib = load('exports.f = function f(s) { return s; };');
    activate(
      patchRule([{ op: 'set', at: 'arg:0', value: 'first' }]),
      patchRule([{ op: 'set', at: 'arg:0', value: 'second' }], { id: 'P2' }),
    );
    expect(lib.f('x')).toBe('first');
    expect(events.find((e) => e.ruleId === 'P2')).toMatchObject({ patched: false, patchError: expect.stringContaining('another patch rule') });
    deactivateProbeRules();
    activate(
      patchRule([{ op: 'set', at: 'arg:0', value: 'patched' }]),
      { id: 'B1', probe: { package: 'lib', function: 'exports.f' }, check: { on: 'arg:0', type: 'maxLength', value: 3 }, action: 'block', mode: 'block', scope: 'caller', outsideRequest: 'block' },
    );
    const holder = { s: 'long input' };
    expect(() => lib.f(holder.s)).toThrow();
  });

  it('leave a module instrumented before patch rules to report the rule as unsupported', () => {
    const source = 'exports.f = function f(s) { return s; };';
    const file = '/app/node_modules/lib/index.js';
    const plan = planProbes(source, { file, package: { name: 'lib', version: '1.0.0', dir: '/app/node_modules/lib' }, trivialFunctions: true })!;
    // What an earlier build wrote: a key without the patch mark, flags without the patch-site bit, and a
    // probe that calls the hook itself.
    const code = renderPlan(source, plan, { prelude: 'inline' }).code
      .replace(/\$ps_/g, '$ps')
      .replace(/(\.r\(")_([0-9a-z]+",\d+,"[^"]*",)2/, '$1$20')
      .replace(/__psf\.p\(new\.target\?"-1":"R1",this,s\)/, '__psf(this,s)');
    expect(code).toContain('__psf(this,s)');
    const module = { exports: {} as any };
    runInThisContext(`(function (module, exports) {${code}\n})`)(module, module.exports);
    const result = activateProbeRules([patchRule([{ op: 'return', value: 1 }])]);
    expect(result.unsupported).toEqual([{ id: 'P1', reason: expect.stringContaining('predates patch rules'), rebuild: true }]);
    // Its probes still run block rules, and the coverage says how many such modules there are.
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: true });
    activateProbeRules([{ id: 'B1', probe: { package: 'lib', function: 'exports.f' }, check: { on: 'arg:0', type: 'maxLength', value: 3 }, action: 'block', mode: 'block' }]);
    expect(() => module.exports.f('too long')).toThrow(ProbeBlockedError);
    expect(module.exports.f('y')).toBe('y');
    expect(events).toEqual([expect.objectContaining({ ruleId: 'B1', blocked: true })]);
    expect(probeCoverage()).toMatch(/;legacy=1;/);
  });

  it('run block and report rules on block-only sites, and say a patch rule there needs a rebuild', () => {
    const source = 'exports.f = function f(s) { return s; };\nexports.g = function g(s) { return arguments.length; };';
    const pkg = { name: 'lib', version: '1.0.0', dir: '/app/node_modules/lib' };
    const out = transformProbes(source, { file: '/app/node_modules/lib/index.js', package: pkg, prelude: 'inline', trivialFunctions: true, patchSites: false, returnProbes: true })!;
    expect(out.plan.key).toMatch(/^[0-9a-z]{10}$/);
    expect(out.code).toContain(`.r("${out.plan.key}",2,"lib@1.0.0:index.js:",5,`);
    expect(out.code).not.toContain('__psf.p(');
    expect(out.code).toContain('__psf.a(this,arguments)');
    const module = { exports: {} as any };
    runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: true });
    const result = activateProbeRules([
      patchRule([{ op: 'return', value: 1 }]),
      { id: 'B1', probe: { package: 'lib', function: 'exports.f' }, check: { on: 'arg:0', type: 'maxLength', value: 3 }, action: 'block', mode: 'block' },
      { id: 'B2', probe: { package: 'lib', function: 'exports.g' }, check: { on: 'return', type: 'present' }, action: 'block', mode: 'monitor' },
    ]);
    expect(result.unsupported).toEqual([{ id: 'P1', reason: expect.stringContaining('block-only'), rebuild: true }]);
    expect(result.active.map((r: any) => r.id ?? r).sort()).toEqual(['B1', 'B2']);
    expect(() => module.exports.f('too long')).toThrow(ProbeBlockedError);
    expect(module.exports.f('ok')).toBe('ok');
    expect(module.exports.g('a', 'b')).toBe(2);
    expect(events.map((e: any) => e.ruleId)).toEqual(['B1', 'B2']);
    expect(probeCoverage()).toMatch(/;blockonly=1;/);
    expect(probeCoverage()).not.toMatch(/legacy=/);
    // The rule state a guard sends lists the patch rule as needing a rebuild.
    const linked = linkProbes(true);
    linked.apply([patchRule([{ op: 'return', value: 1 }])], 'block');
    expect(linked.activationState()).toBe('active=;uninstrumented=;unaffected=;missing=;pending=;rebuild=P1;unsupported=;rejected=');
    linked.detach();
    // A rule refused for its pattern is named apart too: it needs rewriting, not a newer client.
    const refused = linkProbes(true);
    refused.apply([{ id: 'R1', probe: { package: 'lib', function: 'exports.f' }, check: { on: 'arg:0', type: 'regex', value: '/a+b/' }, mode: 'block' }], 'block');
    expect(refused.activationState()).toBe('active=;uninstrumented=;unaffected=;missing=;pending=;rebuild=;unsupported=;nonlinear=R1;rejected=R1');
    refused.detach();
    // A patch on the return value needs return probes, not a patch site: it applies here.
    const onReturn = activateProbeRules([{ id: 'P2', probe: { package: 'lib', function: 'exports.g' }, check: { on: 'return', type: 'present' }, action: 'patch', mode: 'block', patch: [{ op: 'set', at: 'return', value: 7 }] }]);
    expect(onReturn.unsupported).toEqual([]);
    expect(module.exports.g('a')).toBe(7);
  });

  it('leave a module built for patch sites dormant under a runtime that predates them', () => {
    const source = 'exports.f = function f(s) { return s; };';
    const plan = planProbes(source, { file: '/app/node_modules/lib/index.js', package: { name: 'lib', version: '1.0.0', dir: '/app/node_modules/lib' }, trivialFunctions: true })!;
    // A runtime from before patch sites accepts only keys of ten base-36 characters.
    expect(/^[0-9a-z]{10}$/.test(plan.key)).toBe(false);
    // With only the stub (no runtime takes the module), the function runs as written.
    const code = renderPlan(source, plan, { prelude: 'inline' }).code;
    const module = { exports: {} as any };
    runInThisContext(`(function (module, exports) {${code}\n})`)(module, module.exports);
    expect(module.exports.f('x')).toBe('x');
    expect((globalThis as any)[`$ps${plan.key}0`]).toBe(0);
  });

  it('validate patch rules', () => {
    const problem = (patch: unknown, over: Record<string, unknown> = {}) => probeRuleProblem(patchRule(patch as unknown[], over));
    expect(problem([{ op: 'return', value: 1 }])).toBeNull();
    expect(problem([])).toContain('1 to 4');
    expect(problem([{ op: 'eval', at: 'arg:0' }])).toContain('is not one of');
    expect(problem([{ op: 'set', at: 'arg:0.__proto__.x', value: 1 }])).toContain('never touches');
    expect(problem([{ op: 'return' }, { op: 'set', at: 'arg:0', value: 1 }])).toContain('must be the last');
    expect(problem([{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'replace', pattern: '/(a+)+$/', with: '' }] }])).toContain('replace pattern is not a linear-time pattern');
    expect(problem([{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'replace', pattern: '/a/', with: '$&' }] }])).toContain('$1-$9');
    expect(problem([{ op: 'set', at: 'return', value: 1 }])).toContain('check on the return value');
    expect(problem([{ op: 'set', at: 'arg:0', value: 1 }], { check: { on: 'return', type: 'present' } })).toContain('return value only');
    expect(probeRuleProblem({ ...patchRule([{ op: 'return' }]), action: 'block' })).toContain('only for action "patch"');
    expect(probeRuleProblem({ ...patchRule([]), patch: undefined })).toContain('needs a patch list');
    expect(problem([{ op: 'set', at: 'arg:0', value: 'x'.repeat(2000) }])).toContain('JSON of at most');
    // One value is changed one way: an in-place write would reach the caller and not the copy.
    expect(problem([{ op: 'set', at: 'arg:0.x', value: 9, in_place: true }, { op: 'set', at: 'arg:0.y', value: 8 }])).toContain('both in place and on a copy');
    expect(problem([{ op: 'set', at: 'arg:0.x', value: 9, in_place: true }, { op: 'set', at: 'arg:1.y', value: 8 }])).toBeNull();
  });

  it('summarise values for reports and hide secrets', () => {
    // Type and size only: a value's text or digits may be a secret whatever it is called.
    expect(summarise('x'.repeat(100))).toBe('string(100)');
    expect(summarise('hunter2')).toBe('string(7)');
    expect(summarise(4321)).toBe('number');
    expect(summarise(true)).toBe('true');
    expect(summarise('hunter2', 'password')).toBe('[hidden string, 7 characters]');
    // Hidden where the value came from a field named like a secret, or reads like one.
    expect(summarise('hunter2hunter2', '', 'arg:0.password')).toBe('[hidden string, 14 characters]');
    expect(summarise('https://x/?access_token=abc')).toBe('[hidden string, 27 characters]');
    expect(summarise({ a: 1, b: 2 })).toBe('object{a,b}');
    expect(summarise([1, 2, 3])).toBe('array(3)');
    expect(summarise(Buffer.from('ab'))).toBe('bytes(2)');
  });

  it('patch on an edge runtime: no Node globals, no code generation', async () => {
    const { dir: fixture, remove } = scratchDir('patch-edge');
    try {
      const lib = join(fixture, 'node_modules', 'lib');
      mkdirSync(lib, { recursive: true });
      writeFileSync(join(lib, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'index.js' }));
      writeFileSync(join(lib, 'index.js'), [
        'exports.path = function path(p) { return String(p); };',
        'exports.bytes = function bytes(b) { return Object.prototype.toString.call(b) + b.length; };',
        'exports.Form = class Form { boundary() { this._b = "x"; return this._b; } };',
      ].join('\n'));
      writeFileSync(join(fixture, 'entry.mjs'), `
        import { activateProbeRules, configureProbes, probeStatus } from './runtime.mjs';
        const events = [];
        configureProbes({ report: (e) => events.push(e) });
        activateProbeRules(${JSON.stringify([
          { id: 'a', probe: { package: 'lib', function: 'exports.path' }, check: { on: 'arg:0', type: 'regex', value: '/[A-Z]/' }, action: 'patch', mode: 'block', patch: [{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'lower' }, { fn: 'collapse', char: '/' }] }] },
          { id: 'b', probe: { package: 'lib', function: 'exports.bytes' }, check: { not: { on: 'arg:0', type: 'typeof', value: 'array' } }, action: 'patch', mode: 'block', patch: [{ op: 'coerce', at: 'arg:0', to: 'bytes' }] },
          { id: 'c', probe: { package: 'lib', function: 'Form.boundary' }, check: { on: 'this', type: 'present' }, action: 'patch', mode: 'block', patch: [{ op: 'set', at: 'this._b', generator: 'random_hex', length: 8, in_place: true }, { op: 'return', from: 'this._b' }] },
        ])});
        import('lib').then(({ default: lib }) => console.log(JSON.stringify({ path: lib.path('//ADMIN//x'), bytes: lib.bytes([1, 2]), boundary: new lib.Form().boundary(), patched: probeStatus().stats.patched, errors: events.filter((e) => e.patchError) })));
      `);
      const out = JSON.parse((await runIn('edge', { fixture, entry: 'entry.mjs', include: ['lib'] })).trim().split('\n').pop()!);
      expect(out).toMatchObject({ path: '/admin/x', bytes: '[object Uint8Array]2', patched: 3, errors: [] });
      expect(out.boundary).toMatch(/^[0-9a-f]{8}$/);
    } finally {
      remove();
    }
  }, 60_000);
});
