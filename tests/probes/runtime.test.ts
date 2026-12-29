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
import { trackResources } from '../../src/protect/probes/runtime.js';
import { satisfies } from '../../src/protect/probes/semver.js';
import { resetProbeGlobals } from './helpers.js';

let lastPlan: ProbePlan;
/** The global of probe `k` in the module loaded last. */
const flag = (k = 0) => flagName(lastPlan.key, k);

/** Instrument a CommonJS module of a named package and evaluate it in this realm. */
function load(
  source: string,
  opts: { name?: string; version?: string; file?: string; returnProbes?: boolean; names?: 'inline' | 'manifest'; trivial?: boolean } = {},
): any {
  const name = opts.name ?? 'lib';
  const dir = `/app/node_modules/${name}`;
  const out = transformProbes(source, {
    file: `${dir}/${opts.file ?? 'index.js'}`,
    package: { name, version: opts.version ?? '1.0.0', dir },
    prelude: 'inline',
    names: opts.names,
    returnProbes: opts.returnProbes,
    trivialFunctions: opts.trivial ?? true,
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

  it('blocks in block mode, the default, and only reports in monitor mode', () => {
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule({ mode: undefined })]);
    expect(() => lib.parse('too long')).toThrow();
    expect(events).toEqual([expect.objectContaining({ ruleId: 'R1', blocked: true, mode: 'block', action: 'block', phase: 'entry' })]);
    events.length = 0;
    activateProbeRules([rule({ mode: 'monitor' })]);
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

  it('say a rule is active on some copies only, where a copy in range cannot take it or too many functions match', () => {
    const named = load('exports.parse = function parse(s) { return s; };', { name: 'twice', file: 'a.js' });
    load('exports.parse = function parse(s) { return s; };', { name: 'twice', file: 'b.js', names: 'manifest' });
    const result = activateProbeRules([rule({ probe: { package: 'twice', function: 'exports.parse' } })]);
    expect(result.active.map((r: any) => r.id)).toEqual(['R1']);
    expect(result.partial).toEqual([{ id: 'R1', reason: expect.stringMatching(/names of the probes/) }]);
    expect(() => named.parse('too long')).toThrow(ProbeBlockedError);

    const many = load(Array.from({ length: 70 }, (_, i) => `exports.f${i} = function (s) { return s; };`).join('\n'), { name: 'many' });
    const capped = activateProbeRules([rule({ probe: { package: 'many', fingerprint: lastPlan.probes[0]!.fingerprint } })]);
    expect(capped.active[0].probes).toHaveLength(64);
    expect(capped.partial).toEqual([{ id: 'R1', reason: expect.stringMatching(/more than 64 functions match/) }]);
    expect(() => many.f0('too long')).toThrow(ProbeBlockedError);
    // A rule that every copy takes is not partial.
    expect(activateProbeRules([rule({ probe: { package: 'many', function: 'exports.f1' } })]).partial).toEqual([]);
  });

  it('say a rule is active on some copies only, where another copy in range has no function it matches', () => {
    const a = load('exports.parse = function parse(s) { var n = s.length; return n; };', { name: 'split', version: '1.0.0' });
    const b = load('exports.parseInput = function parseInput(s) { var n = s.length; return n; };', { name: 'split', version: '1.5.0' });
    load('exports.other = function other(s) { var n = s.length; return n; };', { name: 'split', version: '2.0.0' });
    const result = activateProbeRules([rule({ probe: { package: 'split', function: 'exports.parse', versions: '<2.0.0' } })]);
    expect(result.active.map((r: any) => r.id)).toEqual(['R1']);
    // 2.0.0 is out of range: not a copy the rule leaves out.
    expect(result.partial).toEqual([{ id: 'R1', reason: 'a loaded copy of the package in range has no probe the rule matches' }]);
    expect(() => a.parse('long input')).toThrow(ProbeBlockedError);
    expect(b.parseInput('long input')).toBe(10);

    // Once every copy in range has the function, the rule is active on all of them.
    load('exports.parse = function parse(s) { var n = s.length; return n; };', { name: 'split', version: '1.5.0', file: 'lib/parse.js' });
    expect(activateProbeRules([rule({ probe: { package: 'split', function: 'exports.parse', versions: '<2.0.0' } })]).partial).toEqual([]);

    // A rule naming a file reads only that file of each copy.
    load('exports.parse = function parse(s) { var n = s.length; return n; };', { name: 'split', version: '1.6.0', file: 'other.js' });
    const named = activateProbeRules([rule({ probe: { package: 'split', file: 'index.js', function: 'exports.parse', versions: '<2.0.0' } })]);
    expect(named.partial).toEqual([{ id: 'R1', reason: 'a loaded copy of the package in range has no probe the rule matches' }]);
  });

  it('say a rule aims at a function the build left without a probe, where the probe map lists it', () => {
    const source = 'exports.other = function other(s) { var n = s; return n; }; exports.parse = function parse(s) { return s.length; };';
    const lib = load(source, { name: 'small', trivial: false });
    const target = rule({ probe: { package: 'small', function: 'exports.parse' } });
    // Names carried inline come without the list: the function may still be in a file not loaded yet.
    expect(activateProbeRules([target]).pending).toEqual(['R1']);
    configureProbes({
      manifest: {
        version: 2,
        modules: { [lastPlan.key]: { names: lastPlan.probes.map((p) => p.name), fingerprints: lastPlan.probes.map((p) => p.fingerprint).join(''), skipped: lastPlan.skipped } },
      },
    });
    const result = activateProbeRules([target]);
    expect(result.pending).toEqual([]);
    expect(result.unsupported).toEqual([{ id: 'R1', reason: expect.stringMatching(/^the build left the function it names without a probe.*: target its caller/) }]);
    expect(lib.parse('long input')).toBe(10);

    // Another copy in range that has the function takes the rule; it is active there only.
    const full = load(source, { name: 'small', version: '1.1.0' });
    const partly = activateProbeRules([target]);
    expect(partly.active.map((r: any) => r.id)).toEqual(['R1']);
    expect(partly.partial).toEqual([{ id: 'R1', reason: 'a loaded copy of the package in range has no probe the rule matches' }]);
    expect(() => full.parse('long input')).toThrow(ProbeBlockedError);
  });

  it('match a function named by position by its fingerprint in a release that moved it', () => {
    const body = 'function (s) { return s.trim(); }';
    const v1 = load(`exports.list = [${body}];`, { name: 'moved', version: '1.0.0' });
    const old = lastPlan.probes[0]!;
    const v2 = load(`var pad = 1;\n\n  exports.list = [${body}];`, { name: 'moved', version: '1.1.0', file: 'other.js' });
    expect(old.name).toMatch(/^anon@/);
    expect(lastPlan.probes[0]!.name).not.toBe(old.name);
    expect(lastPlan.probes[0]!.fingerprint).toBe(old.fingerprint);
    activateProbeRules([rule({ probe: { package: 'moved', function: old.name, fingerprint: old.fingerprint } })]);
    expect(() => v1.list[0]('too long')).toThrow(ProbeBlockedError);
    expect(() => v2.list[0]('too long')).toThrow(ProbeBlockedError);
    // With a fingerprint, the fingerprint alone decides: a name, positional or not, neither narrows nor widens it.
    activateProbeRules([rule({ probe: { package: 'moved', function: 'exports.other', fingerprint: old.fingerprint } })]);
    expect(() => v2.list[0]('too long')).toThrow(ProbeBlockedError);
    activateProbeRules([rule({ probe: { package: 'moved', function: lastPlan.probes[0]!.name, fingerprint: 'ffffffff' } })]);
    expect(v2.list[0]('too long')).toBe('too long');
    // Without one, the name decides.
    activateProbeRules([rule({ probe: { package: 'moved', function: lastPlan.probes[0]!.name } })]);
    expect(() => v2.list[0]('too long')).toThrow(ProbeBlockedError);
    expect(v1.list[0]('too long')).toBe('too long');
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

  it('can be switched off with PATCHSTACK_PROBES=0 among the environment a Worker hands each request', async () => {
    const { noteHostEnvironment } = await import('../../src/protect/probes/switch.js');
    const key = Symbol.for('patchstack.connect.host-environment');
    try {
      const lib = load('exports.parse = function parse(s) { return s; };');
      expect(noteHostEnvironment({ PATCHSTACK_PROBES: '0' })).toBe(true);
      expect(activateProbeRules([rule()]).rejected[0]!.reason).toMatch(/switched off/);
      expect(lib.parse('too long')).toBe('too long');
      // process.env, where it holds the setting, wins.
      process.env.PATCHSTACK_PROBES = '1';
      expect(activateProbeRules([rule()]).active.map((r: { id: string }) => r.id)).toEqual(['R1']);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[key];
    }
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

  it('runs no code of the value it checks, so no probe is reached while it evaluates a check', () => {
    const lib = load(`
      exports.helper = function helper(v) { return v; };
      exports.parse = function parse(o) { return 'ran'; };`);
    activateProbeRules([
      rule({ check: { on: 'arg:0.value', type: 'maxLength', value: 5 }, inconclusive: 'block' }),
      rule({ id: 'R2', probe: { package: 'lib', function: 'exports.helper' }, check: { on: 'arg:0', type: 'present' } }),
    ]);
    // A check reads own data only, and never asks a Proxy: its trap, which calls helper, does not run, and
    // what the proxy holds is unknown, which this rule blocks on.
    let trapped = 0;
    const input = new Proxy({ value: 'x'.repeat(10) }, {
      getOwnPropertyDescriptor(target, key) {
        trapped++;
        lib.helper('y');
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(() => lib.parse(input)).toThrow(expect.objectContaining({ ruleId: 'R1' }));
    expect(trapped).toBe(0);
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

  it('blocks in a scope a router entered with runInAsyncScope, as Nest runs a route handler', async () => {
    configureProbes({ blockOutsideRequests: false });
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule()]);
    const { AsyncResource } = await import('node:async_hooks');
    const request = { method: 'GET', path: '/cap' };
    const run = () => runInProbeRequest(request, async () => {
      await Promise.resolve();
      return new AsyncResource('nest-route').runInAsyncScope(() => lib.parse('too long'));
    });
    // The test runner's own uncaughtException listener stands in for an application's: a throw that
    // escaped could end the process there, so it reports.
    await expect(run()).resolves.toBe('too long');
    expect(events.at(-1)).toMatchObject({ blocked: false, outsideRequest: true });
    // Where only the runtime's listeners would hear it, the block stands.
    const listeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    try {
      // Nest's router: `new AsyncResource('nest-route').runInAsyncScope(handler, …)`, after the awaits of its guards and pipes.
      await expect(run()).rejects.toBeInstanceOf(ProbeBlockedError);
    } finally {
      for (const listener of listeners) process.on('uncaughtException', listener);
    }
    expect(events.at(-1)).toMatchObject({ blocked: true, request });
  });

  it('blocks in a continuation that resumes while a batch of timers or immediates runs', async () => {
    configureProbes({ blockOutsideRequests: false });
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    activateProbeRules([rule()]);
    const request = { method: 'POST', path: '/upload' };
    // Another timer due with the handler's: its continuation runs between the two callbacks. Under load,
    // timers of many requests come due together, so this is most continuations after a timer.
    await expect(runInProbeRequest(request, async () => {
      const due = new Promise((r) => setTimeout(r, 1));
      setTimeout(() => {}, 1);
      await due;
      return lib.parse('too long');
    })).rejects.toBeInstanceOf(ProbeBlockedError);
    expect(events.at(-1)).toMatchObject({ blocked: true, request });
    await expect(runInProbeRequest(request, async () => {
      const due = new Promise((r) => setImmediate(r));
      setImmediate(() => {});
      await due;
      return lib.parse('too long');
    })).rejects.toBeInstanceOf(ProbeBlockedError);
    expect(events.at(-1)).toMatchObject({ blocked: true, request });
    // The callbacks of that batch themselves still report: nothing would catch a throw there.
    const seen: unknown[] = [];
    await runInProbeRequest(request, async () => {
      await new Promise<void>((resolve) => {
        setTimeout(() => seen.push(lib.parse('too long')), 1);
        setTimeout(() => { process.nextTick(() => seen.push(lib.parse('too long'))); queueMicrotask(() => seen.push(lib.parse('too long'))); }, 1);
        setTimeout(resolve, 5);
      });
    });
    expect(seen).toEqual(['too long', 'too long', 'too long']);
    expect(events.slice(-3).map((e) => [e.blocked, e.outsideRequest])).toEqual([[false, true], [false, true], [false, true]]);
  });

  it('learns the resource a continuation shows even when it starts inside a batch of immediates', async () => {
    // A continuation that runs between two due immediates shows `process` on Node 24; most continuations
    // show the top-level resource. Started there, the runtime asks again from a later turn.
    const { executionAsyncResource } = await import('node:async_hooks');
    const state: any = { tracking: null, continuation: null, drainResource: null };
    await new Promise<void>((resolve) => {
      setImmediate(() => void Promise.resolve().then(() => {
        trackResources(state, executionAsyncResource);
        resolve();
      }));
      setImmediate(() => {});
    });
    await new Promise((r) => setTimeout(r, 50));
    const lone = await new Promise((resolve) => setImmediate(() => void Promise.resolve().then(() => resolve(executionAsyncResource()))));
    expect(state.drainResource).toBe(process);
    if (lone !== null && typeof lone === 'object' && !(lone instanceof Promise)) expect(state.continuation).toBe(lone);
    expect(state.continuation).not.toBe(process);
  });

  it('costs a module registered while rules are active its own probes, not every probe so far', () => {
    const count = 96;
    activateProbeRules(Array.from({ length: count }, (_, i) => rule({ id: `R${i}`, probe: { package: `lib${i}`, function: 'exports.parse' } })));
    // Each installed probe global turns into an accessor that counts how often the runtime reads it.
    let reads = 0;
    const counted: number[] = [];
    for (let i = 0; i < count; i++) {
      const before = reads;
      load('exports.parse = function parse(s) { return s; };', { name: `lib${i}` });
      counted.push(reads - before);
      const q = flag();
      let value = (globalThis as any)[q];
      expect(typeof value).toBe('function');
      Object.defineProperty(globalThis, q, {
        configurable: true,
        get: () => {
          reads++;
          return value;
        },
        set: (v) => {
          value = v;
        },
      });
    }
    // Reconciling every probe on each registration read all the earlier ones: 4,560 reads for 96 modules.
    expect(counted.reduce((a, b) => a + b, 0)).toBe(0);
    // A rule change still reconciles every probe.
    activateProbeRules([rule({ id: 'R0', probe: { package: 'lib0', function: 'exports.parse' } })]);
    expect(reads).toBeGreaterThanOrEqual(count - 1);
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

  it('blocks on a check stopped at a bound on its input, unless the rule says inconclusive: report', () => {
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    const denied = { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] };
    const eachDenied = { on: 'arg:0.*', type: 'deniedKeys', value: ['__proto__'] };
    // One long text behind every item of a list, written out as one text: far more than any body holds.
    const wide = new Array(10_000).fill('a'.repeat(300_000));
    // Seventeen million values, past the most a 10 MiB body holds three times over.
    const many = Array.from({ length: 3400 }, () => new Array(5000).fill(0));
    // Past the step budget: the input is larger than the check reads, so a block rule blocks on it.
    activateProbeRules([rule({ check: eachDenied })]);
    expect(() => lib.parse(many)).toThrow();
    activateProbeRules([rule({ check: denied })]);
    expect(() => lib.parse(['x'.repeat(1024 * 1024 + 1)])).not.toThrow();
    // Text of any length a body holds is read to the end; the same text read through every item of a list
    // (written out as String() writes the list) is past the budget.
    activateProbeRules([rule({ check: { on: 'arg:0', type: 'regex', value: '/x$/' } })]);
    expect(lib.parse('a'.repeat(10 * 1024 * 1024))).toHaveLength(10 * 1024 * 1024);
    expect(() => lib.parse(wide)).toThrow();
    expect(events.filter((e) => e.blocked)).toEqual([
      expect.objectContaining({ ruleId: 'R1', blocked: true, inconclusive: true }),
      expect.objectContaining({ ruleId: 'R1', blocked: true, inconclusive: true }),
    ]);
    // `inconclusive: "report"` never blocks on it.
    events.length = 0;
    activateProbeRules([rule({ check: { not: eachDenied }, inconclusive: 'report' })]);
    expect(lib.parse(many)).toBe(many);
    expect(events).toEqual([expect.objectContaining({ ruleId: 'R1', blocked: false, inconclusive: true })]);
  });

  it('only reports a check that could not read a value, unless the rule says inconclusive: block', () => {
    const events: any[] = [];
    configureProbes({ report: (e) => events.push(e) });
    const lib = load('exports.parse = function parse(s) { return s; };');
    const guarded = { get secret() { return 'x'; } };
    activateProbeRules([rule({ check: { on: 'arg:0.secret', type: 'maxLength', value: 0 } })]);
    expect(lib.parse(guarded)).toBe(guarded);
    expect(events).toEqual([expect.objectContaining({ ruleId: 'R1', blocked: false, inconclusive: true })]);
    expect(probeStatus()!.stats).toMatchObject({ inconclusive: 1, blocked: 0 });
    activateProbeRules([rule({ check: { on: 'arg:0.secret', type: 'maxLength', value: 0 }, inconclusive: 'block' })]);
    expect(() => lib.parse(guarded)).toThrow();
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

  it('keep a rule first applied before its package loaded through refreshes under its id', () => {
    const config = (over: Record<string, unknown> = {}) => rule({ id: 'C1', action: 'configuration', mode: 'monitor', ...over });
    // Applied before the package loads: nothing built before it.
    activateProbeRules([config()]);
    load('exports.parse = function parse(s) { return s.length; };');
    expect(activateProbeRules([config()]).restart).toEqual([]);
    // The same rule, refreshed with its fields in another order and a new title: still the first application.
    const { id, ...rest } = config({ title: 'renamed' });
    expect(activateProbeRules([{ ...rest, id }]).restart).toEqual([]);
    // Keyed by its id: another check under the same id keeps the first application.
    expect(activateProbeRules([config({ check: { on: 'arg:0', type: 'maxLength', value: 9 } })]).restart).toEqual([]);
  });

  it('keep a configuration rule\'s first application when only its mode changes, as it does the same in either', () => {
    const config = (over: Record<string, unknown> = {}) => rule({ id: 'C2', action: 'configuration', mode: 'monitor', ...over });
    activateProbeRules([config()]);
    load('exports.parse = function parse(s) { return s.length; };');
    expect(activateProbeRules([config({ mode: 'block' })]).restart).toEqual([]);
    expect(activateProbeRules([config({ mode: 'block' })], { forceMonitor: true }).restart).toEqual([]);
  });

  it('count rules the process started with as applied from the start', () => {
    const config = (over: Record<string, unknown> = {}) => rule({ id: 'C4', action: 'configuration', ...over });
    // Delivered after its package loaded, in this process: what the package built before missed it.
    load('exports.parse = function parse(s) { return s.length; };');
    expect(activateProbeRules([config()]).restart).toEqual(['C4']);
    // A new process holds the rule and applies it as the guard loads, after the package was required.
    resetProbeGlobals();
    configureProbes({ report: () => {}, blockOutsideRequests: true });
    load('exports.parse = function parse(s) { return s.length; };');
    expect(activateProbeRules([config()], { owner: 'startup', heldAtStart: true }).restart).toEqual([]);
    // Delivered as held: nothing to restart for; the startup owner handing over keeps that.
    expect(activateProbeRules([config()]).restart).toEqual([]);
    activateProbeRules([], { owner: 'startup' });
    expect(activateProbeRules([config()]).restart).toEqual([]);
  });

  it('apply a rule anew when it comes back after no owner held it, and keep it through a hand-over without a break', () => {
    const config = (over: Record<string, unknown> = {}) => rule({ id: 'C5', action: 'configuration', mode: 'monitor', ...over });
    // Applied before the package loads: nothing to restart for.
    activateProbeRules([config()]);
    load('exports.parse = function parse(s) { return s.length; };');
    expect(activateProbeRules([config()]).restart).toEqual([]);
    // Handed to another owner, which applies it before the first lets go: still the first application.
    expect(activateProbeRules([config()], { owner: 'other' }).restart).toEqual([]);
    activateProbeRules([]);
    expect(activateProbeRules([config()], { owner: 'other' }).restart).toEqual([]);
    // Withdrawn by every owner, then delivered again unchanged: what the package built while it was off
    // never had it.
    activateProbeRules([], { owner: 'other' });
    expect(activateProbeRules([config()]).restart).toEqual(['C5']);
    expect(activateProbeRules([config()]).restart).toEqual(['C5']);
    // A rule the process held from its start, withdrawn and delivered again, needs a restart as well ...
    resetProbeGlobals();
    configureProbes({ report: () => {}, blockOutsideRequests: true });
    load('exports.parse = function parse(s) { return s.length; };');
    expect(activateProbeRules([config()], { owner: 'startup', heldAtStart: true }).restart).toEqual([]);
    activateProbeRules([], { owner: 'startup' });
    expect(activateProbeRules([config()]).restart).toEqual(['C5']);
    // ... until a new process starts with it held.
    resetProbeGlobals();
    configureProbes({ report: () => {}, blockOutsideRequests: true });
    load('exports.parse = function parse(s) { return s.length; };');
    expect(activateProbeRules([config()], { owner: 'startup', heldAtStart: true }).restart).toEqual([]);
    expect(activateProbeRules([config()]).restart).toEqual([]);
    activateProbeRules([], { owner: 'startup' });
    expect(activateProbeRules([config()]).restart).toEqual([]);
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

  it('reads a list inside a list as String() writes it, up to a depth', () => {
    const dots = { on: 'arg:0', type: 'regex', value: '/\\.\\.\\//' };
    expect(violates(dots, [[['../etc/passwd']]])).toBe(true);
    expect(violates(dots, [[[['x'], '../etc']]])).toBe(true);
    expect(violates(dots, [['x', { a: 1 }, ['../a']]])).toBe(true);
    expect(violates(dots, [[['x'], ['y']]])).toBe(false);
    const cycle: unknown[] = ['../b'];
    cycle.push(cycle);
    expect(violates(dots, [cycle])).toBe(true);
    let deep: unknown[] = ['../x'];
    for (let i = 0; i < 40; i++) deep = [deep];
    const budget = { left: 100_000, limited: false };
    expect(compileCheck(dots).test([deep], undefined, undefined, budget)).toBeUndefined();
    expect(budget.limited).toBe(true);
  });

  it('finish ordinary large bodies well inside the budget: long lists of numbers or strings, many rows', () => {
    const shapes = {
      numbers: JSON.parse(JSON.stringify({ samples: Array.from({ length: 450_000 }, (_, i) => i) })),
      strings: JSON.parse(JSON.stringify({ tags: Array.from({ length: 160_000 }, (_, i) => `t${i % 997}`) })),
      rows: JSON.parse(JSON.stringify({ rows: Array.from({ length: 10_000 }, (_, i) => ({ id: i, name: `row ${i}`, tags: ['a', 'b'], meta: { a: { b: { c: i } } }, vals: [1, 2, 3, 4] })) })),
    };
    const checks = [
      { on: 'arg:0', type: 'deniedKeys', value: ['__proto__', 'constructor.prototype'] },
      { on: 'arg:0', type: 'maxDepth', value: 32 },
      { on: 'arg:0.*.*', type: 'regex', value: '/\\.\\.\\//' },
    ];
    for (const [name, body] of Object.entries(shapes)) {
      for (const check of checks) {
        const budget = { left: 100_000, limited: false };
        expect({ name, type: check.type, verdict: compileCheck(check).test([body], undefined, undefined, budget) }).toEqual({ name, type: check.type, verdict: false });
        expect({ name, type: check.type, left: budget.left > 30_000 }).toEqual({ name, type: check.type, left: true });
      }
    }
    // A denied key among them is still found, and a list far past any ordinary body still stops at a bound.
    const budget = { left: 100_000, limited: false };
    expect(compileCheck(checks[0]).test([{ ...shapes.numbers, x: [JSON.parse('{"__proto__":{"a":1}}')] }], undefined, undefined, budget)).toBe(true);
    const huge = { left: 100_000, limited: false };
    // Twenty million values: far past the most a 10 MiB body holds.
    const many = Array.from({ length: 4000 }, () => new Array(5000).fill(1));
    expect(compileCheck(checks[0]).test([{ samples: many }], undefined, undefined, huge)).toBeUndefined();
    expect(huge.limited).toBe(true);
  });

  it('reads one long string shared by every item of a list once, and stops where the list is written out as one text', () => {
    const long = 'a'.repeat(500_000);
    const shared = new Array(10_000).fill(long);
    const budget = { left: 100_000, limited: false };
    const started = performance.now();
    // Each item reached after the first is answered as the first was: the leaf scans the text once.
    expect(compileCheck({ on: 'arg:0.*', type: 'regex', value: '/zz/' }).test([shared], undefined, undefined, budget)).toBe(false);
    expect(compileCheck({ on: 'arg:0.*', type: 'regex', value: '/zz/' }).test([[...shared, `${long}zz`]], undefined, undefined, { left: 100_000 })).toBe(true);
    expect(performance.now() - started).toBeLessThan(250);
    expect(budget.limited).toBe(false);
    // Written out as String() writes the list: five billion characters, past the budget.
    const joined = { left: 100_000, limited: false };
    expect(compileCheck({ on: 'arg:0', type: 'regex', value: '/zz/' }).test([shared], undefined, undefined, joined)).toBeUndefined();
    expect(joined.limited).toBe(true);
    // One string at 1 MiB is still read whole, at a fraction of the budget.
    const one = { left: 100_000, limited: false };
    expect(compileCheck({ on: 'arg:0', type: 'regex', value: '/zz$/' }).test(['a'.repeat(1024 * 1024 - 2) + 'zz'], undefined, undefined, one)).toBe(true);
    expect(one.left).toBeGreaterThan(80_000);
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
    // A rule on an upload: one that names its type passes, a PUT with no Content-Type is flagged.
    const untyped = { all: [{ on: 'arg:0.method', type: 'equals', value: 'PUT' }, { on: 'arg:0.headers.content-type', type: 'absent' }] };
    expect(violates(untyped, [message(['Host', 'b', 'Content-Type', 'image/png', 'Content-Length', '3'], 'PUT')])).toBe(false);
    expect(violates(untyped, [message(['Host', 'b', 'Content-Length', '3'], 'PUT')])).toBe(true);
    expect(violates(untyped, [message(['Host', 'b'])])).toBe(false);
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

  it('stays within each leaf\'s budget, whatever the input', () => {
    const leaf = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i]));
    const fan = Array.from({ length: 20_000 }, () => leaf); // what a YAML alias builds from a short document
    // As many items as a 10 MiB body can hold: read to the end.
    const huge = new Array(5_000_000).fill('a');
    // Seventeen million values: past what a check reads.
    const many = Array.from({ length: 3400 }, () => new Array(5000).fill(0));
    // [check, arguments, verdict]: undefined where the input is past what a check reads.
    const cases: Array<[unknown, unknown[], boolean | undefined]> = [
      // The object behind every item is read once by each leaf, however many items reach it.
      [{ on: 'arg:0.*', type: 'deniedKeys', value: ['__proto__'] }, [fan], false],
      [{ on: 'arg:0.*', match: { type: 'deep_key', key: '__proto__' } }, [fan], false],
      [{ on: 'arg:0.*', type: 'deniedKeys', value: ['__proto__'] }, [many], undefined],
      [{ on: 'arg:0.*', match: { type: 'deep_key', key: '__proto__' } }, [many], undefined],
      [{ on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] }, [huge], false],
      [{ on: 'arg:0', type: 'maxKeys', value: 10 }, [Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [i, i]))], true],
      [{ on: 'arg:0', type: 'maxDepth', value: 64 }, [fan], false], // the shared leaf is visited once
      // Text is read to its end at any length a body holds; read again through every item of a list, it
      // is past the budget.
      [{ on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] }, ['a.'.repeat(5_000_000)], false],
      [{ on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] }, ['a.'.repeat(5_000_000) + '__proto__'], true],
      [{ on: 'arg:0', type: 'regex', value: '/x$/' }, ['a'.repeat(10 * 1024 * 1024)], false],
      [{ on: 'arg:0', type: 'regex', value: '/x$/' }, ['a'.repeat(10 * 1024 * 1024) + 'x'], true],
      [{ on: 'arg:0', type: 'regex', value: '/x$/' }, [new Array(10_000).fill('a'.repeat(300_000))], undefined],
    ];
    for (const [check, args, verdict] of cases) {
      const started = performance.now();
      const result = violates(check, args);
      // Bounded, not instant: the fan holds 100 million keys, which a walk with no bound takes many seconds
      // to read; the budget stops it at 16 million (under a second here, a few times that on a busy
      // CI runner).
      expect(performance.now() - started, JSON.stringify(check)).toBeLessThan(5000);
      expect(result, JSON.stringify(check)).toBe(verdict);
    }
    // Each case is timed on its own above; together they run past the default test timeout on a busy runner.
  }, 60_000);

  it('carries an unfinished check through combinators as unknown, never as a pass or a violation', () => {
    const wide = Array.from({ length: 3400 }, () => new Array(5000).fill(0));
    const denied = { on: 'arg:0.*', type: 'deniedKeys', value: ['__proto__'] };
    expect(violates(denied, [wide])).toBeUndefined();
    expect(violates({ not: denied }, [wide])).toBeUndefined();
    expect(violates({ any: [denied, { on: 'arg:1', type: 'present' }] }, [wide, 1])).toBe(true);
    expect(violates({ all: [denied, { on: 'arg:1', type: 'present' }] }, [wide])).toBe(false);
    // Seventeen million values, read to the bound: room for a busy machine.
  }, 60_000);

  it('does not list the bytes of binary data for deniedKeys, so an upload never stops it at a bound', () => {
    const check = compileCheck({ on: 'arg:0', type: 'deniedKeys', value: ['__proto__', 'constructor.prototype'] });
    const budget: any = { left: 100_000 };
    expect(check.test([{ name: 'photo.png', body: Buffer.alloc(900_000, 7) }], undefined, undefined, budget)).toBe(false);
    expect(budget.limited).not.toBe(true);
    expect(budget.left).toBeGreaterThan(99_000);
    expect(check.test([{ body: Buffer.alloc(8), meta: JSON.parse('{"__proto__":{"x":1}}') }], undefined, undefined, { left: 100_000 })).toBe(true);
  });

  it('runs every accepted pattern over a 10 MiB run of the character its repetition steps through', () => {
    const run = (pattern: string, text: string) => {
      const budget: any = { left: 100_000 };
      const verdict = compileCheck({ on: 'arg:0', type: 'regex', value: pattern }).test([text], undefined, undefined, budget);
      return verdict === undefined ? (budget.limited === true ? 'bound' : 'unknown') : verdict;
    };
    const mib = 10 * 1024 * 1024;
    // A counted lower bound, a group that captures, and an alternation of single characters, each repeated:
    // as written, the platform keeps backtracking state for each iteration and throws past about 6 million.
    expect(run('/(?:^|\\S)\\s{64,}\\S/', ' '.repeat(mib))).toBe(false);
    expect(run('/(?:^|\\S)\\s{64,}\\S/', `x${' '.repeat(mib)}y`)).toBe(true);
    expect(run('/^(a)+b/', 'a'.repeat(mib))).toBe(false);
    expect(run('/^(a)+b/', `${'a'.repeat(mib)}b`)).toBe(true);
    expect(run('/^(?:[a-z]|\\d)+!/', 'a1'.repeat(mib / 2))).toBe(false);
    expect(run('/^(?:x|[^x])*$/', 'a'.repeat(mib))).toBe(true);
    expect(run('/^a{8,}?b/', `${'a'.repeat(mib)}b`)).toBe(true);
    const count = (pattern: string, max: number, text: string) =>
      compileCheck({ on: 'arg:0', type: 'countMatches', value: { pattern, max } }).test([text], undefined, undefined, { left: 100_000 });
    expect(count('/(?:^|\\S)\\s{64,}\\S/', 0, ' '.repeat(mib))).toBe(false);
    expect(count('/x(?:a|\\d)+y/', 1, `${'xa1y'.repeat(4)}x${'a'.repeat(mib)}y`)).toBe(true);
  });

  it('reads binary data and strings of any length a body holds, and stops only where the budget does', () => {
    const check = compileCheck({ on: 'arg:0', type: 'regex', value: '/zz/' });
    const upload: any = { left: 100_000 };
    expect(check.test([Buffer.alloc(10 * 1024 * 1024, 7)], undefined, undefined, upload)).toBe(false);
    expect(upload.limited).not.toBe(true);
    const text: any = { left: 100_000 };
    expect(check.test(['a'.repeat(10 * 1024 * 1024)], undefined, undefined, text)).toBe(false);
    expect(text.limited).not.toBe(true);
    // A step reads 4096 characters: ten steps do not read 100,000 of them.
    const small: any = { left: 10 };
    expect(check.test(['a'.repeat(100_000)], undefined, undefined, small)).toBeUndefined();
    expect(small.limited).toBe(true);
  });

  it('lists a large object\'s keys once for the walks that share a list, and walks only as far as the budget', () => {
    const check = compileCheck({ on: 'arg:0', type: 'deniedKeys', value: ['late'] });
    const wide: Record<string, number> = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`k${i}`, i]));
    const lists = new WeakMap();
    const context = { keyLists: () => lists };
    expect(check.test([wide], undefined, undefined, { left: 100_000, context })).toBe(false);
    expect(lists.get(wide)).toHaveLength(50_000);
    // Walks given the same lists read the kept one (the runtime gives them only to the rules of one probe hit).
    wide.late = 1;
    expect(check.test([wide], undefined, undefined, { left: 100_000, context })).toBe(false);
    expect(check.test([wide], undefined, undefined, { left: 100_000, context: { keyLists: () => new WeakMap() } })).toBe(true);
    // A walk past the budget stops at a bound.
    const budget: any = { left: 100, context };
    expect(check.test([wide], undefined, undefined, budget)).toBeUndefined();
    expect(budget.limited).toBe(true);
  });

  it('reads only the length of a prefix for startsWith, stops at a bound on ** depth, and counts a long string\'s bytes cheaply', () => {
    const stopped = (check: any, args: unknown[]) => {
      const budget: any = { left: 100_000 };
      const verdict = compileCheck(check).test(args, undefined, undefined, budget);
      return verdict === undefined ? (budget.limited === true ? 'bound' : 'unknown') : verdict;
    };
    expect(stopped({ on: 'arg:0', type: 'startsWith', value: '//' }, [['//x']])).toBe(true);
    expect(stopped({ on: 'arg:0', type: 'startsWith', value: '//' }, [Buffer.from('//x')])).toBe(true);
    // A prefix reads only its own length: a string, list or binary value of any length answers.
    expect(stopped({ on: 'arg:0', type: 'startsWith', value: '//' }, ['/'.repeat(10 * 1024 * 1024)])).toBe(true);
    expect(stopped({ on: 'arg:0', type: 'startsWith', value: '//' }, [['/'.repeat(10 * 1024 * 1024)]])).toBe(true);
    expect(stopped({ on: 'arg:0', type: 'startsWith', value: '//' }, [Buffer.alloc(10 * 1024 * 1024, 0x2f)])).toBe(true);
    expect(stopped({ on: 'arg:0', type: 'startsWith', value: '//' }, [Buffer.from('/\u00e9')])).toBe(false);
    expect(stopped({ on: 'arg:0', type: 'startsWith', value: '/\u00e9' }, [Buffer.from('/\u00e9'.repeat(1000))])).toBe(true);
    let deep: any = { leaf: 1 };
    for (let i = 0; i < 80; i++) deep = { a: deep };
    expect(stopped({ on: 'arg:0.**', type: 'regex', value: '/zz/' }, [deep])).toBe('bound');
    // deniedKeys at ** reads every key under the value in one pass, at any depth.
    expect(stopped({ on: 'arg:0.**', type: 'deniedKeys', value: ['__proto__'] }, [deep])).toBe(false);
    let deeper: any = JSON.parse('{"__proto__":{"x":1}}');
    for (let i = 0; i < 80; i++) deeper = { a: deeper };
    expect(stopped({ on: 'arg:0.**', type: 'deniedKeys', value: ['__proto__'] }, [deeper])).toBe(true);
    const big = 'x'.repeat(10 * 1024 * 1024);
    const spent = (check: any, args: unknown[]) => {
      const budget: any = { left: 100_000 };
      compileCheck(check).test(args, undefined, undefined, budget);
      return 100_000 - budget.left;
    };
    expect(stopped({ on: 'arg:0', type: 'maxBytes', value: 1024 }, [big])).toBe(true);
    // Its bytes are counted as its text is read: 10 MiB is within the budget, so the total answers, and so
    // it does with the same text behind ten thousand references, counted once and added for each.
    expect(stopped({ on: 'arg:0', type: 'maxBytes', value: 1e12 }, [big])).toBe(false);
    expect(stopped({ on: 'arg:0', type: 'maxBytes', value: 1e12 }, [new Array(10_000).fill(big)])).toBe(false);
    expect(stopped({ on: 'arg:0', type: 'maxBytes', value: 1e11 }, [new Array(10_000).fill(big)])).toBe(true);
    // Read once: ten thousand references cost what one does, and a node each.
    const once = spent({ on: 'arg:0', type: 'maxBytes', value: 1e12 }, [[big]]);
    expect(once).toBeGreaterThan(1000);
    expect(spent({ on: 'arg:0', type: 'maxBytes', value: 1e12 }, [new Array(10_000).fill(big)])).toBeLessThanOrEqual(once + 100);
    expect(stopped({ on: 'arg:0', type: 'maxBytes', value: 3 }, ['\u00e9\u00e9'])).toBe(true);
    expect(stopped({ on: 'arg:0', type: 'maxBytes', value: 4 }, ['\u00e9\u00e9'])).toBe(false);
  });

  it('sees a key added to a large object in the next request, and not again in the one that passed it', () => {
    const lib = load('exports.parse = function parse(o) { return Object.keys(o).length; };');
    activateProbeRules([
      rule({ check: { on: 'arg:0', type: 'deniedKeys', value: ['late'] } }),
      rule({ id: 'R2', check: { on: 'arg:0', type: 'deniedKeys', value: ['late', 'other'] } }),
    ]);
    const wide: Record<string, number> = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`k${i}`, i]));
    runInProbeRequest({ method: 'POST', path: '/' }, () => {
      expect(lib.parse(wide)).toBe(5_000);
      wide.late = 1;
      // An object a check that reads it alone passed is not checked again in the same request.
      expect(lib.parse(wide)).toBe(5_001);
    });
    expect(() => runInProbeRequest({ method: 'POST', path: '/' }, () => lib.parse(wide))).toThrow(expect.objectContaining({ ruleId: 'R1' }));
  });

  it('reads an array of scalars and binary data as the text a converting target sees', () => {
    const regex = { on: 'arg:0', type: 'regex', value: '/^\\/\\//' };
    const match = { on: 'arg:0', match: { type: 'contains', value: 'admin' } };
    expect(violates(regex, [['//elsewhere']])).toBe(true);
    expect(violates(regex, [['/home']])).toBe(false);
    expect(violates(regex, [Buffer.from('//elsewhere')])).toBe(true);
    expect(violates(regex, [new TextEncoder().encode('//x').buffer])).toBe(true);
    expect(violates(match, [['x', 'admin']])).toBe(true);
    expect(violates(match, [new Uint8Array(Buffer.from('role=admin'))])).toBe(true);
    // An object, or an array holding one, never matches: no application toString runs.
    expect(violates(regex, [[{ toString: () => '//x' }]])).toBe(false);
    expect(violates(regex, [{ toString: () => '//x' }])).toBe(false);
    // Of any length a body holds it is read; past the budget (one long text behind every item) it is
    // unknown, never a pass.
    expect(violates(regex, [Buffer.alloc(1024 * 1024 + 1)])).toBe(false);
    expect(violates(regex, [new Array(1024 * 1024 + 1).fill('')])).toBe(false);
    expect(violates(regex, [new Array(10_000).fill('a'.repeat(300_000))])).toBeUndefined();
    // equals compares identity: an array or binary data the target may compare as text is unknown.
    expect(violates({ on: 'arg:0', type: 'equals', value: 'admin' }, [['admin']])).toBeUndefined();
    expect(violates({ on: 'arg:0', type: 'equals', value: 'admin' }, ['admin'])).toBe(true);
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
    expect(probeFileMatches('dist/development/chunk-K2M9QX4B.mjs', 'dist/development/chunk-T8WZ3NPA.js')).toBe(true);
    expect(probeFileMatches('dist/development/chunk-K2M9QX4B.mjs', 'dist/production/chunk-T8WZ3NPA.js')).toBe(false);
    expect(probeFileMatches('dist/server/chunks/dep-Hq3_r9Zt.js', 'dist/server/chunks/dep-Pw7xL2aC.js')).toBe(true);
    expect(probeFileMatches('lib/parse.js', 'lib/parse.js')).toBe(true);
    expect(probeFileMatches('lib/main-browser.js', 'lib/main-other.js')).toBe(false);
    const target = (probe: object) => ({ id: 'W', probe: { package: '@tanstack/router-core', function: 'matchRoute', ...probe }, check: { on: 'arg:0', type: 'present' } });
    expect(probeRuleWarnings(target({ file: 'dist/development/chunk-K2M9QX4B.mjs' }))[0]).toMatch(/content hash/);
    expect(probeRuleWarnings(target({ file: 'dist/development/index.mjs' }))[0]).toMatch(/leave probe.file out/);
    expect(probeRuleWarnings(target({}))).toEqual([]);
    expect(probeRuleWarnings({ id: 'Q', probe: { package: 'form-reader', file: 'lib/fields.js', function: 'readFields' } })).toEqual([]);
  });

  it('warn about a target named by its line and column without a fingerprint', () => {
    const rule = (probe: object) => ({ id: 'A', probe: { package: 'calc-kit', ...probe }, check: { on: 'arg:1', type: 'present' } });
    for (const name of ['anon@2:41.anon@880:7.resolve', 'anon@9:15', 'Lexer.anon@6:2']) {
      expect(probeRuleWarnings(rule({ function: name }))).toEqual([expect.stringMatching(/line and column.*probe\.fingerprint/)]);
      expect(probeRuleWarnings(rule({ function: name, fingerprint: '1a2b3c4d' }))).toEqual([]);
    }
    expect(probeRuleWarnings(rule({ function: 'anonymous.resolve' }))).toEqual([]);
    expect(probeRuleWarnings(rule({ fingerprint: '1a2b3c4d' }))).toEqual([]);
  });

  it('resolve a rule naming one build of a chunk in the next build, and say so once', () => {
    resetProbeGlobals();
    const errors: string[] = [];
    configureProbes({ report: () => {}, onError: (e) => errors.push(e.message) });
    const dir = '/app/node_modules/@tanstack/router-core';
    const out = transformProbes('exports.matchRoute = function matchRoute(p) { return p; };', { file: `${dir}/dist/development/chunk-T8WZ3NPA.js`, package: { name: '@tanstack/router-core', version: '1.120.3', dir }, prelude: 'inline', trivialFunctions: true })!;
    runInThisContext(`(function (module, exports) {${out.code}\n})`)({ exports: {} }, {});
    const rule = { id: 'RK', kind: 'probe', probe: { package: '@tanstack/router-core', file: 'dist/development/chunk-K2M9QX4B.mjs', function: 'exports.matchRoute' }, check: { on: 'arg:0', type: 'present' }, action: 'log' };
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

  it('refuse an id with half a surrogate pair, and report every id as text a header can carry', () => {
    expect(probeRuleProblem({ ...rule(), id: 'x\uD800' })).toMatch(/well-formed/);
    expect(probeRuleProblem({ ...rule(), id: 'x\u{1F600}' })).toBeNull();
    const { rejected } = validateProbeRules([{ ...rule(), id: 'x\uD800' }, { id: 'a'.repeat(127) + '\u{1F600}', probe: {} }]);
    expect(rejected.map((r) => r.id)).toEqual(['x\uFFFD', 'a'.repeat(127)]);
    for (const { id } of rejected) expect(() => encodeURIComponent(id)).not.toThrow();
  });

  it('match npm and advisory version ranges', () => {
    expect(satisfies('6.10.2', '>= 6.10.0, < 6.10.3')).toBe(true);
    expect(satisfies('1.2.6', '>= 1.0.0, < 1.2.6 || < 0.2.4')).toBe(false);
    expect(satisfies('0.2.3', '>= 1.0.0, < 1.2.6 || < 0.2.4')).toBe(true);
    expect(satisfies('1.3.0', '^1.2.3')).toBe(true);
    expect(satisfies('2.0.0-beta.1', '<2.0.0')).toBe(false);
    expect(satisfies('1.4.9', '1.2.0 - 1.4')).toBe(true);
  });

  it('count a prerelease of a version in range as affected, as that release', () => {
    expect(satisfies('15.0.0-canary.5', '>=15.0.0 <15.0.4')).toBe(true);
    expect(satisfies('15.0.3-rc.1', '<15.0.4')).toBe(true);
    // A prerelease of the fixed version, or of the next major, is read as that release: outside.
    expect(satisfies('15.0.4-canary.1', '>=15.0.0 <15.0.4')).toBe(false);
    expect(satisfies('16.0.0-canary.1', '>=15.0.0 <16')).toBe(false);
    // A range that names a prerelease of the version reads it in npm's order.
    expect(satisfies('2.0.0-beta.1', '>=2.0.0-beta.2 <2.0.0')).toBe(false);
    expect(satisfies('2.0.0-beta.3', '>=2.0.0-beta.2 <2.0.0')).toBe(true);    load('exports.parse = function parse(s) { return s; };', { name: 'pre', version: '15.0.0-canary.5' });
    const result = activateProbeRules([rule({ probe: { package: 'pre', versions: '>=15.0.0 <15.0.4', function: 'exports.parse' } })]);
    expect(result.active.map((r: any) => r.id)).toEqual(['R1']);
    expect(result.unaffected).toEqual([]);
  });
});
