import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createContext, runInContext, runInThisContext } from 'node:vm';
import { flagName, transformProbes, type ProbePlan } from '../../src/probes/transform.js';
import {
  activateProbeRules,
  configureProbes,
  deactivateProbeRules,
  findProbes,
  installProbeRuntime,
  probeStatus,
  runInProbeRequest,
  ProbeBlockedError,
  PROBE_BLOCKED_CODE,
} from '../../src/protect/probes/runtime.js';
import { STUB_SOURCE } from '../../src/protect/probes/stub.js';
import { IncomingMessage } from 'node:http';
import { probeFileMatches, probeRuleProblem, probeRuleWarnings, validateProbeRules } from '../../src/protect/probes/rules.js';
import { checkProblem, compileCheck } from '../../src/protect/probes/checks.js';
import { satisfies } from '../../src/protect/probes/semver.js';
import { resetProbeGlobals } from './helpers.js';

let lastPlan: ProbePlan;
/** The global of probe `k` in the module loaded last. */
const flag = (k = 0) => flagName(lastPlan.key, k);

/** Instrument a CommonJS module of a named package and evaluate it in this realm. */
function load(
  source: string,
  opts: { name?: string; version?: string; file?: string; returnProbes?: boolean; names?: 'inline' | 'manifest' } = {},
): any {
  const name = opts.name ?? 'lib';
  const dir = `/app/node_modules/${name}`;
  const out = transformProbes(source, {
    file: `${dir}/${opts.file ?? 'index.js'}`,
    package: { name, version: opts.version ?? '1.0.0', dir },
    prelude: 'inline',
    names: opts.names,
    returnProbes: opts.returnProbes,
    trivialFunctions: true,
  })!;
  lastPlan = out.plan;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'R1',
  probe: { package: 'lib', function: 'exports.parse' },
  check: { on: 'arg:0', type: 'maxLength', value: 5 },
  action: 'block',
  mode: 'block',
  ...over,
});

describe('probe runtime', () => {
  beforeEach(() => {
    resetProbeGlobals();
    // Most tests call instrumented functions directly, outside any request.
    configureProbes({ report: () => {}, blockOutsideRequests: true });
  });
  afterEach(() => {
    delete process.env.PATCHSTACK_PROBES;
    vi.restoreAllMocks();
  });

  it('leaves every probe dormant until a rule turns one on', () => {
    const lib = load('exports.parse = function parse(s) { return s.length; };');
    expect(lib.parse('long input')).toBe(10);
    expect((globalThis as any)[flag()]).toBe(0);
  });

  it('turns a probe on and off live, without reloading the module', () => {
    const lib = load('exports.parse = function parse(s) { return s.length; };');
    const result = activateProbeRules([rule()]);
    expect(result.active).toEqual([{ id: 'R1', probes: ['lib@1.0.0:index.js:exports.parse'] }]);
    expect(() => lib.parse('long input')).toThrow(ProbeBlockedError);
    expect(lib.parse('ok')).toBe(2);
    deactivateProbeRules();
    expect(lib.parse('long input')).toBe(10);
    expect((globalThis as any)[flag()]).toBe(0);
  });

  it('activates a rule for a package that has not loaded yet the moment it registers', () => {
    const result = activateProbeRules([rule({ probe: { package: 'later', function: 'parse' } })]);
    expect(result.uninstrumented).toEqual(['R1']);
    const lib = load('function parse(s) { return s; } module.exports = { parse };', { name: 'later' });
    expect(() => lib.parse('too long')).toThrow(expect.objectContaining({ ruleId: 'R1' }));
  });

  it('throws an error frameworks map to a 403', () => {
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule()]);
    try {
      lib.parse('too long');
      expect.unreachable();
    } catch (error: any) {
      expect(error).toMatchObject({ code: PROBE_BLOCKED_CODE, status: 403, statusCode: 403, expose: true });
      expect(error.ruleId).toBe('R1');
      expect(error.probe).toBe('lib@1.0.0:index.js:exports.parse');
    }
  });

  it('exposes nothing about the dependency in what a framework sends to the client', () => {
    const lib = load('exports.parse = function parse(s) { return s; };', { version: '4.17.20' });
    activateProbeRules([rule()]);
    try {
      lib.parse('too long');
      expect.unreachable();
    } catch (error: any) {
      const sent = JSON.stringify({ message: error.message, ...error });
      expect(sent).not.toMatch(/lib|4\.17\.20|R1|parse/);
      // Development error pages print the stack: it carries no frame, so no path or package name.
      expect(error.stack).toBe('ProbeBlockedError: Blocked by Patchstack');
      expect(String(error.stack)).not.toMatch(/\bat\b|\/|\\|node_modules/);
      expect(Object.keys(error)).not.toContain('probe');
    }
  });

  it('rejects instead of throwing in an async function', async () => {
    const lib = load('exports.parse = async function parse(s) { return s; };');
    activateProbeRules([rule()]);
    const pending = lib.parse('too long');
    await expect(pending).rejects.toMatchObject({ code: PROBE_BLOCKED_CODE });
  });

  it('only reports in monitor mode, the default', () => {
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule({ mode: undefined })]);
    expect(lib.parse('too long')).toBe('too long');
    expect(events).toEqual([expect.objectContaining({ ruleId: 'R1', blocked: false, mode: 'monitor', action: 'block', phase: 'entry' })]);
  });

  it('never blocks a log rule, and never blocks while forced to monitor', () => {
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule({ action: 'log' })]);
    expect(lib.parse('too long')).toBe('too long');
    activateProbeRules([rule()]);
    configureProbes({ forceMonitor: true });
    expect(lib.parse('too long')).toBe('too long');
    configureProbes({ forceMonitor: false });
    expect(() => lib.parse('too long')).toThrow();
  });

  it('targets by version range, file, and fingerprint', () => {
    const v1 = load('exports.parse = function parse(s) { return s; };', { name: 'pkg', version: '1.4.0' });
    const v2 = load('exports.parse = function parse(s) { return s; };', { name: 'pkg', version: '2.0.0', file: 'other.js' });
    activateProbeRules([rule({ probe: { package: 'pkg', versions: '<2.0.0', function: 'exports.parse' } })]);
    expect(() => v1.parse('too long')).toThrow();
    expect(v2.parse('too long')).toBe('too long');

    const [found] = findProbes('pkg@2.0.0:other.js:exports.parse');
    expect(found!.probe).toMatch(/^\$ps_[0-9a-z]{11}$/);
    activateProbeRules([rule({ probe: { package: 'pkg', fingerprint: found!.fingerprint } })]);
    expect(() => v1.parse('too long')).toThrow();
    expect(() => v2.parse('too long')).toThrow();

    activateProbeRules([rule({ probe: { package: 'pkg', file: 'other.js', fingerprint: found!.fingerprint } })]);
    expect(v1.parse('too long')).toBe('too long');
  });

  it('checks return values where return probes were compiled in', () => {
    const lib = load('exports.render = function render(s) { return "<p>" + s + "</p>"; };', { returnProbes: true });
    activateProbeRules([rule({ probe: { package: 'lib', function: 'exports.render' }, check: { on: 'return', type: 'regex', value: '/<script/i' } })]);
    expect(lib.render('hi')).toBe('<p>hi</p>');
    expect(() => lib.render('<script>')).toThrow(ProbeBlockedError);
  });

  it('says a return check is unsupported where return probes were not compiled in', () => {
    load('exports.render = function render(s) { return s; };');
    const result = activateProbeRules([rule({ probe: { package: 'lib', function: 'exports.render' }, check: { on: 'return', type: 'maxLength', value: 1 } })]);
    expect(result.unsupported).toEqual([{ id: 'R1', reason: expect.stringContaining('return probes'), rebuild: true }]);
  });

  it('reports and rejects malformed rules instead of throwing', () => {
    const result = activateProbeRules([{ id: 'bad', probe: { package: 'lib' }, check: {} }, rule()]);
    expect(result.rejected).toEqual([{ id: 'bad', reason: 'probe needs a function, a fingerprint, or both' }]);
    expect(result.uninstrumented).toEqual(['R1']);
  });

  it('can be switched off with PATCHSTACK_PROBES=off', () => {
    process.env.PATCHSTACK_PROBES = 'off';
    const lib = load('exports.parse = function parse(s) { return s; };');
    const result = activateProbeRules([rule()]);
    expect(result.active).toEqual([]);
    expect(result.rejected[0]!.reason).toMatch(/switched off/);
    expect(lib.parse('too long')).toBe('too long');
  });

  it('installs once per realm, however many copies of the module load', async () => {
    const first = installProbeRuntime();
    const copy = await import('../../src/protect/probes/runtime.js?second-copy' as string);
    expect(copy.installProbeRuntime()).toBe(first);
    load('exports.parse = function parse(s) { return s; };');
    copy.activateProbeRules([rule()]);
    expect(probeStatus()!.rules).toEqual([{ id: 'R1', action: 'block', mode: 'block', phase: 'entry', probes: 1 }]);
  });

  it('fails open when a check throws, and reports the error once', () => {
    const errors: Error[] = [];
    configureProbes({ onError: (e) => errors.push(e) });
    const lib = load('exports.parse = function parse(o) { return 1; };');
    activateProbeRules([rule({ check: { on: 'arg:0.x', type: 'maxLength', value: 1 } })]);
    const hostile = { get x() { throw new Error('getter'); } };
    expect(lib.parse(hostile)).toBe(1); // a throwing read counts as undefined
    expect(errors).toEqual([]);
  });

  it('does not re-enter probes while it evaluates a check', () => {
    const lib = load(`
      exports.helper = function helper(v) { return v; };
      exports.parse = function parse(o) { return 'ran'; };`);
    activateProbeRules([
      rule({ check: { on: 'arg:0.value', type: 'maxLength', value: 5 } }),
      rule({ id: 'R2', probe: { package: 'lib', function: 'exports.helper' }, check: { on: 'arg:0', type: 'present' } }),
    ]);
    // A check reads own data only, but a Proxy's trap still runs: reading `value` here calls helper, whose
    // rule would block it; inside a check it runs unprobed.
    const input = new Proxy({ value: 'x'.repeat(10) }, {
      getOwnPropertyDescriptor(target, key) {
        lib.helper('y');
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(() => lib.parse(input)).toThrow(expect.objectContaining({ ruleId: 'R1' }));
    expect(() => lib.helper('y')).toThrow(expect.objectContaining({ ruleId: 'R2' }));
  });

  it('leaves flags that stay on untouched when rules are refreshed', () => {
    load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule()]);
    const q = flag();
    const current = Object.getOwnPropertyDescriptor(globalThis, q)!;
    expect(typeof current.value).toBe('function');
    let writes = 0;
    let value = current.value;
    Object.defineProperty(globalThis, q, {
      configurable: true,
      get: () => value,
      set: (v) => { writes++; value = v; },
    });
    try {
      activateProbeRules([rule()]);
      expect(writes).toBe(0);
      deactivateProbeRules();
      expect(writes).toBe(1);
      expect(value).toBe(0);
    } finally {
      Object.defineProperty(globalThis, q, { value, writable: true, configurable: true });
    }
  });

  it('repairs a probe global something else overwrote on the next refresh', () => {
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule()]);
    (globalThis as any)[flag()] = 0;
    expect(lib.parse('too long')).toBe('too long');
    activateProbeRules([rule()]);
    expect(() => lib.parse('too long')).toThrow(ProbeBlockedError);
  });

  it('keeps probes off where two files claim one key', () => {
    const errors: Error[] = [];
    configureProbes({ onError: (e) => errors.push(e) });
    const first = load('exports.parse = function parse(s) { return s; };');
    // Another file under the same key (a hash collision, or a registration that does not belong).
    (globalThis as any).__patchstack_probes.r(lastPlan.key, 1, 'other@1.0.0:index.js:', 0, ['exports.parse'], 'aaaaaaaa');
    expect(errors[0]?.message).toMatch(/lib@1.0.0:index.js: and other@1.0.0:index.js: share the key/);
    activateProbeRules([rule()]);
    expect(first.parse('too long')).toBe('too long');
    expect(probeStatus()!.conflicts).toBe(1);
  });

  it('shares probes between two copies of the same file, as two builds bundling it do', () => {
    const source = 'exports.parse = function parse(s) { return s; };';
    const a = load(source);
    const b = load(source);
    expect(probeStatus()!.modules).toBe(1);
    activateProbeRules([rule()]);
    expect(() => a.parse('too long')).toThrow(ProbeBlockedError);
    expect(() => b.parse('too long')).toThrow(ProbeBlockedError);
  });

  it('keeps probe names exact when they contain line breaks', () => {
    const lib = load('module.exports = { "a\\nb": function (s) { return s; }, parse: function (s) { return s; } };');
    const result = activateProbeRules([rule({ probe: { package: 'lib', function: 'module.exports.parse' } })]);
    expect(result.active).toEqual([{ id: 'R1', probes: ['lib@1.0.0:index.js:module.exports.parse'] }]);
    expect(lib['a\nb']('too long')).toBe('too long');
    expect(() => lib.parse('too long')).toThrow(ProbeBlockedError);
  });

  it('refuses names that do not match the probe count rather than misplace rules', () => {
    const errors: Error[] = [];
    configureProbes({ onError: (e) => errors.push(e) });
    installProbeRuntime()!.r('zzzzzzzzzz', 2, 'lib@1.0.0:x.js:', 0, ['only-one'], 'aaaaaaaa');
    expect(errors[0]?.message).toMatch(/do not match its 2 probes/);
    const result = activateProbeRules([rule({ probe: { package: 'lib', function: 'only-one' } })]);
    expect(result.unsupported[0]?.reason).toMatch(/not available/);
  });

  it('learns probe names from a probe map when the build left them out', () => {
    const lib = load('exports.parse = function parse(s) { return s; };', { names: 'manifest' });
    const without = activateProbeRules([rule()]);
    expect(without.unsupported).toEqual([{ id: 'R1', reason: expect.stringMatching(/names .* are not available/) }]);
    configureProbes({
      manifest: {
        version: 2,
        modules: { [lastPlan.key]: { names: ['exports.parse'], fingerprints: lastPlan.probes[0]!.fingerprint } },
      },
    });
    expect(activateProbeRules([rule()]).active).toHaveLength(1);
    expect(() => lib.parse('too long')).toThrow(ProbeBlockedError);
  });

  it('applies the rules of every owner together and replaces each owner separately', () => {
    const lib = load('exports.parse = function parse(s) { return s; }; exports.other = function other(s) { return s; };');
    activateProbeRules([rule()], { owner: 'one' });
    activateProbeRules([rule({ id: 'R2', probe: { package: 'lib', function: 'exports.other' } })], { owner: 'two' });
    expect(() => lib.parse('too long')).toThrow(ProbeBlockedError);
    expect(() => lib.other('too long')).toThrow(ProbeBlockedError);
    deactivateProbeRules({ owner: 'one' });
    expect(lib.parse('too long')).toBe('too long');
    expect(() => lib.other('too long')).toThrow(ProbeBlockedError);
    activateProbeRules([rule()], { owner: 'one', forceMonitor: true });
    expect(lib.parse('too long')).toBe('too long');
    deactivateProbeRules({ owner: 'two' });
    deactivateProbeRules({ owner: 'one' });
  });

  it('resolves a refresh of the largest rule set over many modules quickly', () => {
    for (let i = 0; i < 400; i++) {
      load(`exports.f${i} = function f(s) { return s; }; exports.g = function g(s) { return s; };`, { name: `p${i % 40}`, file: `f${i}.js` });
    }
    const rules = Array.from({ length: 256 }, (_, i) => rule({ id: `R${i}`, probe: { package: `p${i % 40}`, function: `exports.f${i}` } }));
    activateProbeRules(rules);
    const started = performance.now();
    for (let i = 0; i < 5; i++) activateProbeRules(rules);
    expect((performance.now() - started) / 5).toBeLessThan(25);
  });

  it('blocks only inside a request; outside one a blocking rule reports instead of throwing', async () => {
    configureProbes({ blockOutsideRequests: false });
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule()]);
    // A listener on a socket or stream runs outside any request: a throw there would end the process.
    const socket = new EventEmitter();
    const seen: string[] = [];
    socket.on('data', (chunk: string) => seen.push(lib.parse(chunk)));
    expect(() => socket.emit('data', 'too long')).not.toThrow();
    expect(seen).toEqual(['too long']);
    expect(events.at(-1)).toMatchObject({ ruleId: 'R1', blocked: false, outsideRequest: true });
    // Inside a request — and in what it awaits — the rule blocks.
    const request = { method: 'POST', path: '/upload' };
    expect(() => runInProbeRequest(request, () => lib.parse('too long'))).toThrow(ProbeBlockedError);
    await expect(runInProbeRequest(request, async () => {
      await Promise.resolve();
      return lib.parse('too long');
    })).rejects.toBeInstanceOf(ProbeBlockedError);
    expect(events.at(-1)).toMatchObject({ blocked: true, request });
    expect(probeStatus()!.stats.notBlockedOutsideRequest).toBe(1);
  });

  it('throws outside a request for a rule whose callers catch, and tells the request that blocks', async () => {
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    const result = activateProbeRules([rule({ scope: 'caller' })]);
    expect(result.active).toHaveLength(1);
    // Outside any request, the caller's own try/catch receives the block.
    expect(() => lib.parse('too long')).toThrow(ProbeBlockedError);
    expect(events.at(-1)).toMatchObject({ ruleId: 'R1', blocked: true });
    expect(events.at(-1).outsideRequest).toBeUndefined();
    // A server that catches errors itself hears of the block first, from the request it is part of.
    const told: unknown[] = [];
    await expect(runInProbeRequest({ method: 'GET', path: '/', onBlock: (e: unknown) => told.push(e) }, async () => {
      await Promise.resolve();
      return lib.parse('too long');
    })).rejects.toBeInstanceOf(ProbeBlockedError);
    expect(told).toHaveLength(1);
    expect(told[0]).toBeInstanceOf(ProbeBlockedError);
    expect(events.at(-1).request).toEqual({ method: 'GET', path: '/' });
    expect(activateProbeRules([rule({ scope: 'anywhere' })]).rejected[0]?.reason).toMatch(/scope must be request or caller/);
  });

  it('is not switched off by properties added to Object.prototype', () => {
    const proto = Object.prototype as any;
    proto.not = 1;
    proto.all = [];
    proto.match = 1;
    try {
      const lib = load('exports.parse = function parse(s) { return s; };');
      const result = activateProbeRules([rule()]);
      expect(result.rejected).toEqual([]);
      expect(() => lib.parse('too long')).toThrow(ProbeBlockedError);
    } finally {
      delete proto.not;
      delete proto.all;
      delete proto.match;
    }
  });

  it('reports a check it could not finish as inconclusive, and never blocks on it', () => {
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule({ check: { not: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] } } })]);
    const wide = Object.fromEntries(Array.from({ length: 150_000 }, (_, i) => [`k${i}`, i]));
    expect(lib.parse(wide)).toBe(wide);
    expect(events).toEqual([expect.objectContaining({ ruleId: 'R1', blocked: false, inconclusive: true })]);
    expect(probeStatus()!.stats).toMatchObject({ inconclusive: 1, blocked: 0 });
  });

  it('stays dormant where the global scope refuses new properties', () => {
    const out = transformProbes('module.exports = function parse(s) { return s.trim(); };', {
      file: '/app/node_modules/lib/index.js',
      package: { name: 'lib', version: '1.0.0', dir: '/app/node_modules/lib' },
      prelude: 'inline',
    })!;
    // A locked-down global (frozen, as under SES): the stub's own definitions throw and are caught, so
    // nothing is registered and every probe reads as absent.
    const context = createContext({});
    const parse = runInContext(
      `(function (globalThis) { var module = { exports: {} }; ${out.code}\n return module.exports; })(Object.freeze({}))`,
      context,
    );
    expect(parse(' x ')).toBe('x');
    expect(runInContext('typeof __patchstack_probes', context)).toBe('undefined');
  });

  it('takes no notice of a page element that has the registry name', () => {
    // Named elements are properties of the window's prototype chain, never own properties of the global.
    const context = createContext({});
    runInContext('Object.setPrototypeOf(globalThis, { __patchstack_probes: { nodeName: "DIV" }, $psaaaaaaaa0: { nodeName: "DIV" } })', context);
    runInContext(STUB_SOURCE, context);
    expect(runInContext('Object.prototype.hasOwnProperty.call(globalThis, "__patchstack_probes") && __patchstack_probes.v', context)).toBe(2);
    runInContext('__patchstack_probes.r("aaaaaaaa", 1, "x@1.0.0:i.js:", 0)', context);
    expect(runInContext('$psaaaaaaaa0', context)).toBe(0);
  });

  it('reads `arguments` without changing it in sloppy-mode functions', () => {
    const lib = load("exports.parse = function parse(a, b) { arguments[0] = 'changed'; return [a, b, arguments.length]; };");
    activateProbeRules([rule({ check: { on: 'args', type: 'maxKeys', value: 10 } })]);
    expect(lib.parse(1, 2, 3)).toEqual(['changed', 2, 3]);
  });
});

describe('probe checks', () => {
  const violates = (check: any, args: unknown[] = [], self?: unknown, ret?: unknown) => {
    expect(checkProblem(check)).toBeNull();
    return compileCheck(check).test(args, self, ret, { left: 100_000 });
  };

  it('reads the source of a regular expression and the size of a map or set, and nothing that only looks like one', () => {
    const regex = { on: 'arg:0.source', type: 'regex', value: '/</' };
    expect(violates(regex, [/<b>/])).toBe(true);
    expect(violates(regex, [/b/])).toBe(false);
    expect(violates(regex, [Object.create(RegExp.prototype)])).not.toBe(true);
    const size = { on: 'arg:0.size', type: 'equals', value: 2 };
    expect(violates(size, [new Map([[1, 1], [2, 2]])])).toBe(true);
    expect(violates(size, [new Set([1, 2])])).toBe(true);
    expect(violates(size, [Object.create(Map.prototype)])).not.toBe(true);
  });

  it('maxLength measures strings, arrays and byte buffers', () => {
    expect(violates({ on: 'arg:0', type: 'maxLength', value: 3 }, ['abcd'])).toBe(true);
    expect(violates({ on: 'arg:0', type: 'maxLength', value: 3 }, [[1, 2]])).toBe(false);
    expect(violates({ on: 'arg:0', type: 'maxLength', value: 3 }, [new Uint8Array(4)])).toBe(true);
    expect(violates({ on: 'arg:0', type: 'maxLength', value: 3 }, [{ length: 99 }])).toBe(false);
  });

  it('maxDepth and maxKeys bound parsed structures', () => {
    const deep = { a: { b: { c: { d: 1 } } } };
    expect(violates({ on: 'arg:0', type: 'maxDepth', value: 3 }, [deep])).toBe(true);
    expect(violates({ on: 'arg:0', type: 'maxDepth', value: 4 }, [deep])).toBe(false);
    expect(violates({ on: 'arg:0', type: 'maxKeys', value: 2 }, [{ a: 1, b: 2, c: 3 }])).toBe(true);
  });

  it('deniedKeys finds keys anywhere: own keys, path arrays and path strings', () => {
    const check = { on: 'arg:0', type: 'deniedKeys', value: ['__proto__', 'constructor'] };
    expect(violates(check, [JSON.parse('{"a":{"__proto__":{"x":1}}}')])).toBe(true);
    expect(violates(check, [['a', 'constructor', 'prototype']])).toBe(true);
    expect(violates(check, ['a.__proto__.b'])).toBe(true);
    expect(violates(check, ['a[constructor][prototype]'])).toBe(true);
    expect(violates(check, [{ safe: { nested: true } }])).toBe(false);
    expect(violates(check, ['proto.constructors'])).toBe(false);
  });

  it('reads nested paths, `this`, the return value and every element with *', () => {
    expect(violates({ on: 'arg:1.options.depth', type: 'typeof', value: 'number' }, [0, { options: { depth: '9' } }])).toBe(true);
    expect(violates({ on: 'this.limit', type: 'absent' }, [], {})).toBe(true);
    expect(violates({ on: 'return', type: 'regex', value: '/<script/i' }, [], undefined, '<SCRIPT>')).toBe(true);
    expect(violates({ on: 'arg:0.*.path', type: 'regex', value: '/\\.\\./' }, [[{ path: 'a' }, { path: '../x' }]])).toBe(true);
    expect(violates({ on: 'arg:0.*.path', type: 'regex', value: '/\\.\\./' }, [[{ path: 'a' }]])).toBe(false);
  });

  it('never coerces an object for a scalar comparison, and counts a cycle once', () => {
    let calls = 0;
    const object = { toString: () => { calls++; return 'match'; } };
    expect(violates({ on: 'arg:0', type: 'regex', value: '/match/' }, [object])).toBe(false);
    expect(violates({ on: 'arg:0', match: { type: 'contains', value: 'match' } }, [object])).toBe(false);
    expect(calls).toBe(0);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(violates({ on: 'arg:0', type: 'maxDepth', value: 5 }, [cyclic])).toBe(false);
    expect(violates({ on: 'arg:0', type: 'maxDepth', value: 2 }, [{ a: { b: { c: 1 } } }])).toBe(true);
  });

  it('never runs an application getter or reads data through a prototype, and calls a getter unknown', () => {
    let calls = 0;
    const input = { get value() { calls++; return 'x'.repeat(100); } };
    expect(violates({ on: 'arg:0.value', type: 'maxLength', value: 5 }, [input])).toBeUndefined();
    class Inherits { get value() { calls++; return ''; } }
    for (const type of ['absent', 'falsy', 'present', 'truthy']) {
      expect(violates({ on: 'arg:0.value', type }, [new Inherits()]), type).toBeUndefined();
      expect(violates({ on: 'arg:0.value', type }, [input]), type).toBeUndefined();
    }
    expect(violates({ on: 'arg:0.value.length', type: 'equals', value: 0 }, [new Inherits()])).toBeUndefined();
    expect(violates({ on: 'arg:0.missing', type: 'absent' }, [new Inherits()])).toBe(true);
    expect(violates({ on: 'arg:0', type: 'maxDepth', value: 0 }, [input])).toBe(true);
    expect(violates({ on: 'arg:0.inherited', type: 'present' }, [Object.create({ inherited: 1 })])).toBe(false);
    expect(calls).toBe(0);
  });

  it("reads a Node request's headers as Node computes them, without running its getter", () => {
    const message = (raw: string[], method = 'GET') => {
      const m = new IncomingMessage(null as never);
      (m as unknown as { _addHeaderLines(h: string[], n: number): void })._addHeaderLines(raw, raw.length);
      m.method = method;
      return m;
    };
    // The coverage rule for ws GHSA-3h5v-q93c-6h6q: a normal handshake passes, a missing Upgrade header is flagged.
    const ws = { all: [{ on: 'arg:0.method', type: 'equals', value: 'GET' }, { on: 'arg:0.headers.upgrade', type: 'absent' }] };
    expect(violates(ws, [message(['Host', 'a', 'Connection', 'Upgrade', 'Upgrade', 'websocket'])])).toBe(false);
    expect(violates(ws, [message(['Host', 'a', 'Connection', 'Upgrade'])])).toBe(true);
    // Every way Node combines a repeated name, against Node's own getter.
    const names = ['Host', 'Content-Type', 'Content-Length', 'Authorization', 'Set-Cookie', 'Cookie', 'X-Forwarded-For', 'Transfer-Encoding', 'Upgrade', '__proto__', 'constructor'];
    const raw = names.flatMap((n) => [n, 'a', n.toUpperCase(), 'b']);
    const expected = message(raw).headers;
    for (const name of Object.keys(expected)) {
      const value = expected[name];
      const check = Array.isArray(value)
        ? { on: `arg:0.headers.${name}.1`, type: 'equals', value: value[1] }
        : { on: `arg:0.headers.${name}`, type: 'equals', value };
      expect(violates(check as never, [message(raw)]), name).toBe(true);
    }
    expect(violates({ on: 'arg:0.headers.__proto__', type: 'present' }, [message(raw)])).toBe(false);
    expect(violates({ on: 'arg:0.headersDistinct.content-type.1', type: 'equals', value: 'b' }, [message(raw)])).toBe(true);
    // A server created with `joinDuplicateHeaders` joins the names that otherwise keep their first value.
    const joined = () => {
      const m = new IncomingMessage(null as never);
      m.joinDuplicateHeaders = true;
      (m as unknown as { _addHeaderLines(h: string[], n: number): void })._addHeaderLines(['Content-Type', 'a', 'content-type', 'b'], 4);
      return m;
    };
    // Read before Node's getter has run, then compared with what the getter makes.
    const fresh = joined();
    expect(joined().headers['content-type']).toBe('a, b');
    expect(violates({ on: 'arg:0.headers.content-type', type: 'equals', value: 'a, b' }, [fresh])).toBe(true);
    // Once the getter has run, the object the application sees is the one read, changes included.
    const seen = message(['Host', 'a']);
    seen.headers['x-added'] = '1';
    expect(violates({ on: 'arg:0.headers.x-added', type: 'equals', value: '1' }, [seen])).toBe(true);
  });

  it('reads the fields of a fetch Request, Response, URL and Headers', () => {
    const request = new Request('https://example.test/a/b?q=1', { method: 'POST', headers: { Upgrade: 'websocket', 'X-Two': 'b' }, body: 'x' });
    expect(violates({ on: 'arg:0.method', type: 'equals', value: 'POST' }, [request])).toBe(true);
    expect(violates({ on: 'arg:0.url', type: 'regex', value: '/\\/a\\/b\\?q=1$/' }, [request])).toBe(true);
    expect(violates({ on: 'arg:0.headers.upgrade', type: 'equals', value: 'websocket' }, [request])).toBe(true);
    expect(violates({ on: 'arg:0.headers.missing', type: 'absent' }, [request])).toBe(true);
    expect(violates({ on: 'arg:0.headers.*', type: 'equals', value: 'b' }, [request])).toBe(true);
    expect(violates({ on: 'arg:0.headers.*', type: 'equals', value: 'c' }, [request])).toBe(false);
    const url = new URL('https://example.test/p?x=y');
    expect(violates({ on: 'arg:0.pathname', type: 'equals', value: '/p' }, [url])).toBe(true);
    expect(violates({ on: 'arg:0.searchParams.x', type: 'equals', value: 'y' }, [url])).toBe(true);
    expect(violates({ on: 'arg:0.status', type: 'equals', value: 404 }, [new Response(null, { status: 404 })])).toBe(true);
    // Something shaped like one is not read through the built-in's getter.
    const lookalike = Object.create(Request.prototype);
    expect(violates({ on: 'arg:0.url', type: 'present' }, [lookalike])).not.toBe(true);
  });

  it('stays within one budget for the whole evaluation, whatever the input', () => {
    const leaf = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i]));
    const fan = Array.from({ length: 1000 }, () => leaf); // what a YAML alias builds from a short document
    const huge = new Array(5_000_000).fill('a');
    // [check, arguments, verdict]: undefined where the input is past what a check reads.
    const cases: Array<[unknown, unknown[], boolean | undefined]> = [
      [{ on: 'arg:0.*', type: 'deniedKeys', value: ['__proto__'] }, [fan], undefined],
      [{ on: 'arg:0.*', match: { type: 'deep_key', key: '__proto__' } }, [fan], undefined],
      [{ on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] }, [huge], undefined],
      [{ on: 'arg:0', type: 'maxKeys', value: 10 }, [Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [i, i]))], true],
      [{ on: 'arg:0', type: 'maxDepth', value: 64 }, [fan], false], // the shared leaf is visited once
      [{ on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] }, ['a.'.repeat(200_000)], undefined],
      [{ on: 'arg:0', type: 'regex', value: '/x$/' }, ['a'.repeat(1024 * 1024 + 1)], undefined],
      // Up to 1 MiB, a regex reads the whole value.
      [{ on: 'arg:0', type: 'regex', value: '/x$/' }, ['a'.repeat(1_000_000)], false],
      [{ on: 'arg:0', type: 'regex', value: '/x$/' }, ['a'.repeat(1_000_000) + 'x'], true],
    ];
    for (const [check, args, verdict] of cases) {
      const started = performance.now();
      const result = violates(check, args);
      expect(performance.now() - started, JSON.stringify(check)).toBeLessThan(250);
      expect(result, JSON.stringify(check)).toBe(verdict);
    }
  });

  it('carries an unfinished check through combinators as unknown, never as a pass or a violation', () => {
    const wide = Object.fromEntries(Array.from({ length: 150_000 }, (_, i) => [`k${i}`, i]));
    const denied = { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] };
    expect(violates(denied, [wide])).toBeUndefined();
    expect(violates({ not: denied }, [wide])).toBeUndefined();
    expect(violates({ any: [denied, { on: 'arg:1', type: 'present' }] }, [wide, 1])).toBe(true);
    expect(violates({ all: [denied, { on: 'arg:1', type: 'present' }] }, [wide])).toBe(false);
  });

  it('matches denied key paths written as one key, as nested keys, or as a path string', () => {
    const check = { on: 'arg:0', type: 'deniedKeys', value: ['constructor.prototype'] };
    expect(violates(check, [{ 'a[constructor][prototype]': 1 }])).toBe(true);
    expect(violates(check, [{ a: { constructor: { prototype: { x: 1 } } } }])).toBe(true);
    expect(violates(check, [{ 'constructor.prototype': 1 }])).toBe(true);
    expect(violates(check, ['x.constructor.prototype.y'])).toBe(true);
    expect(violates(check, [{ constructor: 1, prototype: 2 }])).toBe(false);
  });

  it('combines checks with all, any and not', () => {
    const check = { all: [{ on: 'arg:1', type: 'falsy' }, { on: 'arg:2.algorithms', type: 'absent' }] };
    expect(violates(check, ['t', '', {}])).toBe(true);
    expect(violates(check, ['t', 'secret', {}])).toBe(false);
    expect(violates({ not: { on: 'arg:0', type: 'regex', value: '/^[a-z]+$/' } }, ['ABC'])).toBe(true);
    expect(violates({ any: [{ on: 'arg:0', type: 'equals', value: 'x' }, { on: 'arg:0', type: 'equals', value: 'y' }] }, ['y'])).toBe(true);
  });

  it('runs request-engine matchers on probe values', () => {
    expect(violates({ on: 'arg:0', match: { type: 'internal_host' } }, ['http://127.0.0.1/'])).toBe(true);
    expect(violates({ on: 'arg:0', match: { type: 'in_array', value: ['none', 'NONE'] } }, ['none'])).toBe(true);
    expect(violates({ on: 'arg:0', match: { type: 'deep_key', key: '__proto__' } }, [JSON.parse('{"__proto__":{}}')])).toBe(true);
  });

  it('refuses shapes it cannot run safely', () => {
    expect(checkProblem({ on: 'arg:0', type: 'regex', value: '/(a+)+$/' })).toMatch(/not a linear-time pattern: a repetition inside a repeated group/);
    expect(checkProblem({ on: 'arg:0', match: { type: 'cross_origin' } })).toMatch(/not usable/);
    expect(checkProblem({ on: 'arg:0', match: { type: 'deep_key', key_regex: '/x/' } })).toMatch(/single key/);
    expect(checkProblem({ on: 'argument', type: 'present' })).toMatch(/must name/);
    expect(checkProblem({ all: [{ on: 'arg:0', type: 'present' }, { on: 'return', type: 'present' }] })).toMatch(/both/);
    expect(checkProblem({ on: 'arg:0', type: 'eval', value: 'x' })).toMatch(/not supported/);
    expect(checkProblem({ on: 'arg:0', type: 'present', code: 'x' })).toMatch(/unknown check field/);
  });
});

describe('probe rules for packages that ship hashed chunks', () => {
  it('match a hashed chunk under any hash and either module format, and warn about naming one', () => {
    expect(probeFileMatches('dist/development/chunk-OE4NN4TA.mjs', 'dist/development/chunk-YMKMFAYZ.js')).toBe(true);
    expect(probeFileMatches('dist/development/chunk-OE4NN4TA.mjs', 'dist/production/chunk-YMKMFAYZ.js')).toBe(false);
    expect(probeFileMatches('dist/node/chunks/dep-D-7EWmUD.js', 'dist/node/chunks/dep-BK3b2jBa.js')).toBe(true);
    expect(probeFileMatches('lib/parse.js', 'lib/parse.js')).toBe(true);
    expect(probeFileMatches('lib/index-browser.js', 'lib/index-whatever.js')).toBe(false);
    const target = (probe: object) => ({ id: 'W', probe: { package: 'react-router', function: 'matchPath', ...probe }, check: { on: 'arg:0', type: 'present' } });
    expect(probeRuleWarnings(target({ file: 'dist/development/chunk-OE4NN4TA.mjs' }))[0]).toMatch(/content hash/);
    expect(probeRuleWarnings(target({ file: 'dist/development/index.mjs' }))[0]).toMatch(/leave probe.file out/);
    expect(probeRuleWarnings(target({}))).toEqual([]);
    expect(probeRuleWarnings({ id: 'Q', probe: { package: 'qs', file: 'lib/parse.js', function: 'parseObject' } })).toEqual([]);
  });

  it('warn about a target named by its line and column without a fingerprint', () => {
    const rule = (probe: object) => ({ id: 'A', probe: { package: 'jsonata', ...probe }, check: { on: 'arg:1', type: 'present' } });
    for (const name of ['anon@1:323.anon@1369:19.lookup', 'anon@12:4', 'Parser.anon@3:10']) {
      expect(probeRuleWarnings(rule({ function: name }))).toEqual([expect.stringMatching(/line and column.*probe\.fingerprint/)]);
      expect(probeRuleWarnings(rule({ function: name, fingerprint: '1a2b3c4d' }))).toEqual([]);
    }
    expect(probeRuleWarnings(rule({ function: 'anonymous.lookup' }))).toEqual([]);
    expect(probeRuleWarnings(rule({ fingerprint: '1a2b3c4d' }))).toEqual([]);
  });

  it('resolve a rule naming one build of a chunk in the next build, and say so once', () => {
    resetProbeGlobals();
    const errors: string[] = [];
    configureProbes({ report: () => {}, onError: (e) => errors.push(e.message) });
    const dir = '/app/node_modules/react-router';
    const out = transformProbes('exports.matchPath = function matchPath(p) { return p; };', { file: `${dir}/dist/development/chunk-YMKMFAYZ.js`, package: { name: 'react-router', version: '7.14.1', dir }, prelude: 'inline', trivialFunctions: true })!;
    runInThisContext(`(function (module, exports) {${out.code}\n})`)({ exports: {} }, {});
    const rule = { id: 'RR', kind: 'probe', probe: { package: 'react-router', file: 'dist/development/chunk-OE4NN4TA.mjs', function: 'exports.matchPath' }, check: { on: 'arg:0', type: 'present' }, action: 'log' };
    expect(activateProbeRules([rule]).active).toHaveLength(1);
    activateProbeRules([rule]);
    expect(errors.filter((m) => /content hash/.test(m))).toHaveLength(1);
  });
});

describe('probe rules', () => {
  it('validate targets and ids', () => {
    expect(probeRuleProblem(rule())).toBeNull();
    expect(probeRuleProblem({ ...rule(), probe: { package: 'x', function: 'f', fingerprint: 'nothex!!' } })).toMatch(/fingerprint/);
    expect(probeRuleProblem({ ...rule(), probe: { package: 'x', function: 'f', versions: 'not a range' } })).toMatch(/versions/);
    expect(probeRuleProblem({ ...rule(), action: 'eval' })).toMatch(/action/);
    expect(probeRuleProblem({ ...rule(), extra: 1 })).toMatch(/unknown probe rule field/);
    const { accepted, rejected } = validateProbeRules([rule(), rule()]);
    expect(accepted).toHaveLength(1);
    expect(rejected).toEqual([{ id: 'R1', reason: 'duplicate probe rule id' }]);
  });

  it('match npm and advisory version ranges', () => {
    expect(satisfies('6.10.2', '>= 6.10.0, < 6.10.3')).toBe(true);
    expect(satisfies('1.2.6', '>= 1.0.0, < 1.2.6 || < 0.2.4')).toBe(false);
    expect(satisfies('0.2.3', '>= 1.0.0, < 1.2.6 || < 0.2.4')).toBe(true);
    expect(satisfies('1.3.0', '^1.2.3')).toBe(true);
    expect(satisfies('2.0.0-beta.1', '<2.0.0')).toBe(false);
    expect(satisfies('1.4.9', '1.2.0 - 1.4')).toBe(true);
  });
});
