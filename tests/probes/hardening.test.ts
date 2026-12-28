import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { resetProbeGlobals } from './helpers.js';

let count = 0;
function load(source: string): { name: string; exports: any } {
  const name = `hardening-${++count}`;
  const dir = `/app/node_modules/${name}`;
  const code = transformProbes(source, { file: `${dir}/index.js`, package: { name, version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true })!.code;
  const mod = { exports: {} as any };
  runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);
  return { name, exports: mod.exports };
}

describe('request context cost', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    configureProbes({ report: () => {} });
  });
  afterEach(() => vi.restoreAllMocks());

  // Before Node 24, AsyncLocalStorage slows every await once it has run; it is switched off again when no
  // rule needs to know the request.
  it('switches the request context off when the last rule that needs it goes', async () => {
    const disable = vi.spyOn(AsyncLocalStorage.prototype, 'disable');
    const { name } = load(`exports.f = function f(x) { return x; };`);
    activateProbeRules([{ id: 'b', probe: { package: name, function: 'exports.f' }, mode: 'block', check: { on: 'arg:0', type: 'maxLength', value: 5 } }]);
    await runInProbeRequest({ method: 'GET', path: '/' }, async () => {});
    disable.mockClear();
    deactivateProbeRules();
    expect(disable).toHaveBeenCalled();
    // A monitor rule that needs no request does not switch it back on.
    disable.mockClear();
    activateProbeRules([{ id: 'm', probe: { package: name, function: 'exports.f' }, mode: 'monitor', check: { on: 'arg:0', type: 'maxLength', value: 5 } }]);
    expect(disable).toHaveBeenCalled();
  });
});

describe('egress guard cost', () => {
  afterEach(() => vi.restoreAllMocks());

  // Before Node 24 a context slows every await in the process from its first use: the guarded calls in
  // flight share one record instead.
  it('runs guarded fetch calls in no AsyncLocalStorage before Node 24', async () => {
    const { installEgressGuard } = await import('../../src/protect/egress.js');
    const run = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    const release = await installEgressGuard({ shouldBlock: () => false });
    try {
      await (await fetch('data:text/plain,hi')).text();
      const major = Number(process.versions.node.split('.')[0]);
      if (major < 24) expect(run).not.toHaveBeenCalled();
      else expect(run).toHaveBeenCalled();
    } finally {
      release();
    }
  });
});

const blocks = (fn: () => unknown) => {
  try {
    fn();
    return false;
  } catch (err: any) {
    if (err?.code === 'PATCHSTACK_PROBE_BLOCKED') return true;
    throw err;
  }
};

describe('rules that cost too much, and blocks outside a request', () => {
  let events: any[];
  let errors: string[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    errors = [];
    configureProbes({ report: (e: any) => events.push(e), onError: (e: Error) => errors.push(e.message) });
  });
  afterEach(() => vi.restoreAllMocks());

  it('pauses a monitor rule whose checks use too much CPU, and says so', async () => {
    const { name, exports: lib } = load(`exports.f = function f(x) { return x; };`);
    activateProbeRules([{ id: 'walk', probe: { package: name, function: 'exports.f' }, mode: 'monitor', check: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] } }]);
    const wide = Object.fromEntries(Array.from({ length: 90_000 }, (_, i) => [`k${i}`, i]));
    const started = performance.now();
    for (let i = 0; i < 200 && performance.now() - started < 3000; i++) lib.f(wide);
    const { probeStatus } = await import('../../src/protect/probes/runtime.js');
    expect(probeStatus()!.stats.paused).toBeGreaterThan(0);
    expect(errors.join(' ')).toMatch(/walk used more than 100 ms of CPU in a second/);
  });

  it('never pauses or caps a rule that blocks: costly calls earlier in a request do not switch it off', async () => {
    const { name, exports: lib } = load(`exports.f = function f(x) { return x; };`);
    activateProbeRules([{ id: 'walkb', probe: { package: name, function: 'exports.f' }, mode: 'block', check: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] } }]);
    const wide = Object.fromEntries(Array.from({ length: 90_000 }, (_, i) => [`k${i}`, i]));
    const polluted = JSON.parse('{"a":{"__proto__":{"x":1}}}');
    let blockedLate = false;
    await runInProbeRequest({ method: 'POST', path: '/' }, async () => {
      for (let i = 0; i < 40; i++) lib.f(wide);
      try {
        lib.f(polluted);
      } catch {
        blockedLate = true;
      }
    });
    const { probeStatus } = await import('../../src/protect/probes/runtime.js');
    expect(probeStatus()!.stats.paused).toBe(0);
    expect(blockedLate).toBe(true);
  });

  it('measures no CPU for a check of fixed cost, or for a rule that blocks', () => {
    const { name, exports: lib } = load(`exports.f = function f(x) { return x; }; exports.g = function g(x) { return x; };`);
    activateProbeRules([
      { id: 'cheap', probe: { package: name, function: 'exports.f' }, mode: 'monitor', action: 'log', check: { on: 'arg:0', type: 'typeof', value: 'number' } },
      { id: 'enforced', probe: { package: name, function: 'exports.g' }, mode: 'block', check: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] } },
    ]);
    const now = performance.now;
    let reads = 0;
    performance.now = () => (reads++, now.call(performance));
    try {
      for (let i = 0; i < 100; i++) {
        lib.f('x');
        lib.g({ a: 1 });
      }
    } finally {
      performance.now = now;
    }
    expect(reads).toBe(0);
  });

  it('stops checking a request that used its share, for a rule that does not block', async () => {
    const { name, exports: lib } = load(`exports.f = function f(x) { return x; }; exports.g = function g(x) { return x; };`);
    // A rule in block mode that only logs is capped too; the blocking rule on another function gives the
    // requests their context.
    activateProbeRules([
      { id: 'walkm', probe: { package: name, function: 'exports.f' }, mode: 'block', action: 'log', check: { on: 'arg:0.**', type: 'deniedKeys', value: ['__proto__'] } },
      { id: 'other', probe: { package: name, function: 'exports.g' }, mode: 'block', check: { on: 'arg:0', type: 'present' } },
    ]);
    const wide = Object.fromEntries(Array.from({ length: 90_000 }, (_, i) => [`k${i}`, i]));
    const { probeStatus } = await import('../../src/protect/probes/runtime.js');
    // A new object each call: an object a check passed in a request is not walked again.
    // The share is time; here the clock counts work, so the test does not depend on how fast the machine
    // is: each reading of it is a millisecond later than the one before, so a check timed by two readings
    // costs one millisecond, and a request has its share after 21 of them (20 ms).
    const now = performance.now;
    let ticks = 0;
    performance.now = () => ++ticks;
    const inconclusive = () => probeStatus()!.stats.inconclusive;
    try {
      await runInProbeRequest({ method: 'POST', path: '/' }, async () => {
        for (let i = 0; i < 21; i++) lib.f([wide]);
        expect(inconclusive()).toBe(0);
        for (let i = 0; i < 19; i++) lib.f([wide]);
      });
      expect(inconclusive()).toBe(19);
      // The share is per request: the next one is checked from its first call.
      await runInProbeRequest({ method: 'POST', path: '/' }, async () => {
        lib.f([wide]);
      });
      expect(inconclusive()).toBe(19);
    } finally {
      performance.now = now;
    }
    // Every check was timed: two readings each.
    expect(ticks).toBeGreaterThanOrEqual(2 * 22);
  });

  it('blocks where a check stops at a bound unless the rule says report, and where it cannot read a value only with block', () => {
    const { name, exports: lib } = load(`exports.f = function f(x) { return x; };`);
    // One text behind 10,000 references, read as the list's text: past the budget.
    const huge = new Array(10_000).fill('a'.repeat(300_000));
    activateProbeRules([{ id: 'r', probe: { package: name, function: 'exports.f' }, mode: 'block', check: { on: 'arg:0', type: 'regex', value: '/b/' } }]);
    expect(blocks(() => runInProbeRequest({}, () => lib.f(huge)))).toBe(true);
    deactivateProbeRules();
    activateProbeRules([{ id: 'r1', probe: { package: name, function: 'exports.f' }, mode: 'block', inconclusive: 'report', check: { on: 'arg:0', type: 'regex', value: '/b/' } }]);
    expect(blocks(() => runInProbeRequest({}, () => lib.f(huge)))).toBe(false);
    expect(events.some((e) => e.inconclusive === true)).toBe(true);
    deactivateProbeRules();
    activateProbeRules([{ id: 'r3', probe: { package: name, function: 'exports.f' }, mode: 'block', check: { on: 'arg:0.deep.value', type: 'regex', value: '/b/' } }]);
    expect(blocks(() => runInProbeRequest({}, () => lib.f({ deep: new Proxy({}, {}) })))).toBe(false);
    deactivateProbeRules();
    activateProbeRules([{ id: 'r2', probe: { package: name, function: 'exports.f' }, mode: 'block', inconclusive: 'block', check: { on: 'arg:0.deep.value', type: 'regex', value: '/b/' } }]);
    const unreadable = { deep: new Proxy({}, {}) };
    expect(blocks(() => runInProbeRequest({}, () => lib.f(unreadable)))).toBe(true);
  });

  it('reports a caller-scope block outside any request, unless the rule opts in, and never ends startup silently', () => {
    const { name, exports: lib } = load(`exports.loadConfig = function loadConfig(c) { return c; };`);
    activateProbeRules([{ id: 'cfg', probe: { package: name, function: 'exports.loadConfig' }, mode: 'block', scope: 'caller', check: { on: 'arg:0.debug', type: 'present' } }]);
    expect(blocks(() => lib.loadConfig({ debug: true }))).toBe(false);
    expect(events.find((e) => e.ruleId === 'cfg')).toMatchObject({ outsideRequest: true, blocked: false });
    // Inside a request a caller-scope rule throws as before.
    expect(blocks(() => runInProbeRequest({}, () => lib.loadConfig({ debug: true })))).toBe(true);
    deactivateProbeRules();
    activateProbeRules([{ id: 'cfg2', probe: { package: name, function: 'exports.loadConfig' }, mode: 'block', scope: 'caller', outsideRequest: 'block', check: { on: 'arg:0.debug', type: 'present' } }]);
    expect(blocks(() => lib.loadConfig({ debug: true }))).toBe(true);
  });
});

describe('probes lint', () => {
  it('refuses patches on nearly every call, without versions, in place or with a fixed return, and two on one target', async () => {
    const { probeRuleLintProblems } = await import('../../src/protect/probes/rules.js');
    const base = { id: 'p', probe: { package: 'lib', function: 'f', versions: '<2' }, action: 'patch', mode: 'block' };
    const ok = { ...base, check: { on: 'arg:0', type: 'regex', value: '/x/' }, patch: [{ op: 'clamp', at: 'arg:0', max: 3 }] };
    expect(probeRuleLintProblems(ok).errors).toEqual([]);
    expect(probeRuleLintProblems({ ...ok, check: { on: 'arg:0', type: 'present' } }).errors.join()).toMatch(/nearly every call/);
    expect(probeRuleLintProblems({ ...ok, check: { not: { on: 'arg:0', type: 'absent' } } }).errors.join()).toMatch(/nearly every call/);
    expect(probeRuleLintProblems({ ...ok, probe: { package: 'lib', function: 'f' } }).errors.join()).toMatch(/probe.versions/);
    const inPlace = { ...ok, patch: [{ op: 'delete', at: 'arg:0', keys: ['email'], in_place: true }] };
    expect(probeRuleLintProblems(inPlace).errors.join()).toMatch(/in_place/);
    expect(probeRuleLintProblems(inPlace, { allowRisky: true })).toMatchObject({ errors: [], warnings: [expect.stringMatching(/in_place/)] });
    expect(probeRuleLintProblems({ ...ok, patch: [{ op: 'return', value: true }] }).errors.join()).toMatch(/fixed boolean/);
    const second = { ...ok, id: 'p2' };
    expect(probeRuleLintProblems(second, { rules: [ok, second] }).errors.join()).toMatch(/same target/);
  });

  it('refuses a caller-scope block on nearly every call and hostIn with $request.host, and warns on walking checks', async () => {
    const { probeRuleLintProblems } = await import('../../src/protect/probes/rules.js');
    const rule = { id: 'b', probe: { package: 'lib', function: 'f' }, mode: 'block' };
    expect(probeRuleLintProblems({ ...rule, scope: 'caller', check: { on: 'arg:0.debug', type: 'present' } }).errors.join()).toMatch(/caller-scope/);
    expect(probeRuleLintProblems({ ...rule, check: { on: 'arg:0.host', type: 'hostIn', ref: '$request.host' } }).errors.join()).toMatch(/\$request.host/);
    expect(probeRuleLintProblems({ ...rule, check: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] } }).warnings.join()).toMatch(/walks the value/);
    expect(probeRuleLintProblems({ ...rule, check: { on: 'arg:0', type: 'maxLength', value: 5 } })).toEqual({ errors: [], warnings: [] });
  });

  it('refuses a patch or caller block whose check only asks what kind of value it reads, however written', async () => {
    const { probeRuleLintProblems } = await import('../../src/protect/probes/rules.js');
    const patch = { id: 'p', probe: { package: 'lib', function: 'f', versions: '<2' }, action: 'patch', mode: 'block', patch: [{ op: 'set', at: 'arg:0.x', value: 1 }] };
    const caller = { id: 'c', probe: { package: 'lib', function: 'f' }, mode: 'block', scope: 'caller' };
    const kindOnly = [
      { on: 'arg:0', type: 'brand', value: 'Array' },
      { all: [{ on: 'arg:0', type: 'brand', value: 'Array' }, { not: { on: 'arg:1', type: 'typeof', value: 'function' } }] },
      { on: 'arg:0', type: 'constructorName', value: ['Object'] },
    ];
    for (const check of kindOnly) {
      expect(probeRuleLintProblems({ ...patch, check }).errors.join(), JSON.stringify(check)).toMatch(/asks only what kind of value it reads/);
      expect(probeRuleLintProblems({ ...caller, check }).errors.join(), JSON.stringify(check)).toMatch(/caller-scope block whose check asks only/);
      // Reviewed: a warning instead.
      expect(probeRuleLintProblems({ ...patch, check }, { allowRisky: true }).warnings.join()).toMatch(/kind of value/);
    }
    // A part that narrows the call (a length, a pattern, a key) is enough; a request-scope block is not affected.
    expect(probeRuleLintProblems({ ...patch, check: { all: [{ on: 'arg:0', type: 'brand', value: 'Array' }, { on: 'arg:0', type: 'maxLength', value: 100 }] } }).errors).toEqual([]);
    expect(probeRuleLintProblems({ ...caller, scope: undefined, check: kindOnly[0] }).errors).toEqual([]);
  });

  it('warns on a typeof that reads as "is" and on names objects usually inherit', async () => {
    const { probeRuleLintProblems } = await import('../../src/protect/probes/rules.js');
    const rule = { id: 'b', probe: { package: 'lib', function: 'f' }, mode: 'block' };
    const warnings = (check: unknown) => probeRuleLintProblems({ ...rule, check }).warnings.join(' | ');
    // typeof holds where the type is not one of those listed.
    expect(warnings({ on: 'arg:1', type: 'typeof', value: 'string' })).toMatch(/holds where the value is NOT a string: for "is a string", put it under not/);
    expect(warnings({ all: [{ on: 'arg:0', type: 'present' }, { on: 'arg:1', type: 'typeof', value: ['function'] }] })).toMatch(/NOT a function/);
    expect(warnings({ not: { on: 'arg:1', type: 'typeof', value: 'string' } })).toBe('');
    expect(warnings({ on: 'arg:0.constructor', type: 'typeof', value: ['object', 'string', 'number'] })).toBe('');
    // Checks read own properties only: a DOM node's nodeType is on its prototype.
    expect(warnings({ on: 'arg:0.nodeType', type: 'equals', value: 1 })).toMatch(/reads nodeType, usually inherited rather than own/);
    expect(warnings({ on: 'arg:0', type: 'equals', ref: 'this.documentElement.tagName' })).toMatch(/documentElement, tagName/);
    expect(warnings({ on: 'arg:0.type', type: 'equals', value: 1 })).toBe('');
    expect(warnings({ on: 'arg:0.nodeType', type: 'inherited' })).toBe('');
  });
});

describe('probe rules from the bundled snapshot and refused updates', () => {
  afterEach(() => vi.unstubAllGlobals());
  const store = (initial: unknown = null) => {
    let held: any = initial;
    return { read: async () => held, write: async (next: any) => { held = next; } };
  };
  const probe = (id: string, extra: Record<string, unknown>) => ({ id, kind: 'probe', probe: { package: 'lib', function: 'f', versions: '<2' }, check: { on: 'arg:0', type: 'maxLength', value: 3 }, mode: 'block', ...extra });

  it('reports only with the snapshot\'s patch and caller-scope rules where the service cannot be reached', async () => {
    const { resolveRules } = await import('../../src/protect/rules/source.js');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unreachable'); }));
    const rules = { firewall: [], whitelists: [], probes: [
      probe('plain', {}),
      probe('caller', { scope: 'caller' }),
      probe('patch', { action: 'patch', patch: [{ op: 'clamp', at: 'arg:0', max: 3 }] }),
    ] };
    const res: any = await resolveRules({ siteUuid: 's1', pulseRulesUrl: 'https://x.test/p', rules, probes: true, onError: () => {} }, store());
    expect(res.source.origin).toBe('bundled');
    expect(Object.fromEntries(res.probes.map((r: any) => [r.id, r.mode]))).toEqual({ plain: 'block', caller: 'monitor', patch: 'monitor' });
  });

  it('keeps the probe rules running where a refused update says nothing about them', async () => {
    const { resolveRules } = await import('../../src/protect/rules/source.js');
    const running = { firewall: [], whitelists: [], probes: [probe('kept', {})] };
    const refused = { firewall: [{ id: 'bad', rule_v2: 'not a rule' }], whitelists: [] };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(refused), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const res: any = await resolveRules({ siteUuid: 's1', pulseRulesUrl: 'https://x.test/p', probes: true, onError: () => {} }, store({ bundle: running, etag: '"v1"' }));
    expect(res.source.reason ?? res.source).toBeTruthy();
    expect(res.probes.map((r: any) => r.id)).toEqual(['kept']);
  });

  it('switches probe rules back on where a refused update carries them without the switch', async () => {
    const { resolveRules } = await import('../../src/protect/rules/source.js');
    const running = { firewall: [], whitelists: [], probes: [], probes_off: true };
    const refused = { firewall: [{ id: 'bad', rule_v2: 'not a rule' }], whitelists: [], probes: [probe('back', {})] };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(refused), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const res: any = await resolveRules({ siteUuid: 's1', pulseRulesUrl: 'https://x.test/p', probes: true, onError: () => {} }, store({ bundle: running, etag: '"v1"' }));
    expect(res.probes.map((r: any) => r.id)).toEqual(['back']);
    expect(res.probes_off).toBeUndefined();
  });
});

describe('checks the request can leave inconclusive', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false });
  });

  it('finds a match at the end of text far longer than 64 KB', () => {
    const { name, exports: lib } = load(`exports.f = function f(x) { return x; };`);
    activateProbeRules([{ id: 'r', probe: { package: name, function: 'exports.f' }, mode: 'block', check: { on: 'arg:0', type: 'regex', value: '/MARK$/' } }]);
    expect(blocks(() => runInProbeRequest({}, () => lib.f(`${'a'.repeat(200_000)}MARK`)))).toBe(true);
    expect(blocks(() => runInProbeRequest({}, () => lib.f(`MARK${'a'.repeat(200_000)}`)))).toBe(false);
  });

  it('tests the keys near the top before a large branch uses the budget', () => {
    const { name, exports: lib } = load(`exports.f = function f(x) { return x; };`);
    activateProbeRules([{ id: 'k', probe: { package: name, function: 'exports.f' }, mode: 'block', check: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] } }]);
    const value = { a: JSON.parse('{"__proto__":{"x":1}}'), big: Array.from({ length: 200_000 }, (_, i) => i) };
    expect(blocks(() => runInProbeRequest({}, () => lib.f(value)))).toBe(true);
  });

  it('finds the request input among hundreds of others, and a long one', () => {
    const { name, exports: lib } = load(`exports.exec = function exec(cmd) { return cmd; };`);
    const check = { all: [{ on: 'arg:0', type: 'regex', value: '/[;|&`$]/' }, { on: 'arg:0', type: 'fromRequest', value: ['query'], where: { on: 'item', type: 'regex', value: '/[;|&`$]/' } }] };
    activateProbeRules([{ id: 'sh', probe: { package: name, function: 'exports.exec' }, mode: 'block', check }]);
    const junk = Array.from({ length: 600 }, (_, i) => `filler-value-${i}`);
    const payload = 'x; id';
    const request = (values: unknown[]) => ({ method: 'GET', path: '/', inputs: (c: string) => (c === 'query' ? values : null) });
    expect(blocks(() => runInProbeRequest(request([...junk, payload]), () => lib.exec(`convert ${payload}`)))).toBe(true);
    const long = `${'p'.repeat(300)};id`;
    expect(blocks(() => runInProbeRequest(request([long]), () => lib.exec(`convert ${long} out`)))).toBe(true);
    expect(blocks(() => runInProbeRequest(request(junk), () => lib.exec('convert a; b')))).toBe(false);
  });
});

describe('reading a request\'s query for fromRequest', () => {
  it('reads a query of one key repeated thousands of times without copying it per value', async () => {
    resetProbeGlobals();
    const { createProtection } = await import('../../src/protect/runtime.js');
    const { name, exports: lib } = load(`exports.f = function f(x) { return x; };`);
    const rule = { id: 'q', kind: 'probe', probe: { package: name, function: 'exports.f' }, mode: 'block', check: { on: 'arg:0', type: 'fromRequest', value: ['query'] } };
    const protection: any = await createProtection({ rules: { firewall: [], probes: [rule] }, mode: 'block', probes: true, cache: false });
    try {
      const handler = protection.fetch(async () => new Response(String(lib.f('not-from-request'))));
      // Work, not wall time: the array elements every copy reads while a request is checked. A copy is a
      // spread or other iteration of an array, `concat`, `slice` or `Array.from`.
      const proto = Array.prototype as any;
      const saved = { iterator: proto[Symbol.iterator], concat: proto.concat, slice: proto.slice, from: Array.from };
      const copied = async (query: string) => {
        let elements = 0;
        const size = (value: unknown) => (Array.isArray(value) ? value.length : 0);
        proto[Symbol.iterator] = function (this: unknown[]) {
          elements += size(this);
          return saved.iterator.call(this);
        };
        proto.concat = function (this: unknown[], ...rest: unknown[]) {
          elements += size(this) + rest.reduce<number>((sum, each) => sum + size(each), 0);
          return saved.concat.apply(this, rest);
        };
        proto.slice = function (this: unknown[], ...rest: unknown[]) {
          elements += size(this);
          return saved.slice.apply(this, rest as [number?, number?]);
        };
        (Array as any).from = function (this: unknown, source: unknown, ...rest: unknown[]) {
          elements += size(source);
          return (saved.from as any).call(this, source, ...rest);
        };
        try {
          expect((await handler(new Request(`http://x/?${query}`))).status).toBe(200);
        } finally {
          proto[Symbol.iterator] = saved.iterator;
          proto.concat = saved.concat;
          proto.slice = saved.slice;
          Array.from = saved.from;
        }
        return elements;
      };
      // Same length, same number of values: one key repeated, and every key different.
      const values = 15_000;
      const repeated = Array.from({ length: values }, () => 'a=1').join('&');
      const distinct = Array.from({ length: values }, (_, i) => `${i.toString(36).padStart(3, 'k')}`).join('&');
      const many = await copied(distinct);
      const one = await copied(repeated);
      // Copying the array of a repeated key at each of its values reads about values² / 2 elements (over a
      // hundred million here); reading each value a few times stays within a few times the values.
      expect(one).toBeLessThan(many + values * 4);
    } finally {
      await protection.stop();
    }
  });
});

describe('the request host behind a proxy', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    configureProbes({ report: () => {}, blockOutsideRequests: false });
  });

  it('never trusts a proxy because of a trustProxy inherited from a changed prototype', () => {
    const { name, exports: lib } = load(`exports.absolute = function absolute(host) { return host; };`);
    activateProbeRules([{ id: 'h', probe: { package: name, function: 'exports.absolute' }, mode: 'block', check: { on: 'arg:0', type: 'notEquals', ref: '$request.host' } }]);
    const proto = Object.prototype as any;
    proto.trustProxy = true;
    try {
      // The forwarded host would be the request's host only behind a trusted proxy.
      expect(blocks(() => runInProbeRequest({ host: 'site.test', forwardedHost: 'proxy-said.test' }, () => lib.absolute('proxy-said.test')))).toBe(true);
      expect(blocks(() => runInProbeRequest({ host: () => ({ host: 'site.test', forwardedHost: 'proxy-said.test' }) }, () => lib.absolute('proxy-said.test')))).toBe(true);
    } finally {
      delete proto.trustProxy;
    }
  });
});

describe('on and off settings', () => {
  it('read every on/off setting the same way, and say once what they do not understand', async () => {
    const { switchSetting } = await import('../../src/protect/probes/switch.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const on of ['1', 'on', 'TRUE', ' yes ']) expect(switchSetting('X', on, false)).toBe(true);
      for (const off of ['0', 'Off', 'false', 'no']) expect(switchSetting('X', off, true)).toBe(false);
      expect(switchSetting('X', undefined, true)).toBe(true);
      expect(switchSetting('X', '', false)).toBe(false);
      expect(switchSetting('X', 'disabled', true)).toBe(true);
      expect(switchSetting('X', 'disabled', true)).toBe(true);
      expect(warn.mock.calls.flat().filter((l) => /X="disabled" is not one of/.test(String(l)))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('fromRequest on a hot function', () => {
  it('searches the request once per value, not once per call', async () => {
    const { compileCheck } = await import('../../src/protect/probes/checks.js');
    const compiled: any = compileCheck({ on: 'arg:0', type: 'fromRequest' });
    let searches = 0;
    const contained = ['a-long-request-value'];
    const counted = new Proxy(contained, { get: (t, k, r) => (k === Symbol.iterator ? (searches++, t[Symbol.iterator].bind(t)) : Reflect.get(t, k, r)) });
    const inputs = { exact: new Set(['a-long-request-value']), contained: counted, complete: true };
    const context = { requestInputs: () => inputs };
    const run = (v: string) => compiled.test([v], null, undefined, { left: 100_000, context });
    for (let i = 0; i < 50; i++) expect(run('https://host.test/a-long-request-value')).toBe(true);
    for (let i = 0; i < 50; i++) expect(run('an application value')).toBe(false);
    expect(searches).toBe(2);
  });

  it('matches a short request value whole with a where that reads only the input, as with any other where', async () => {
    const { compileCheck } = await import('../../src/protect/probes/checks.js');
    const inputs = { exact: new Set(['..', '5']), contained: [], complete: true };
    const context = { requestInputs: () => inputs };
    const itemOnly: any = compileCheck({ on: 'arg:0', type: 'fromRequest', where: { on: 'item', type: 'regex', value: '/^[.5]+$/' } });
    const mixed: any = compileCheck({ on: 'arg:0', type: 'fromRequest', where: { all: [{ on: 'item', type: 'regex', value: '/^[.5]+$/' }, { on: 'arg:0', type: 'present' }] } });
    for (const v of ['..', 5]) {
      expect(mixed.test([v], null, undefined, { left: 100_000, context })).toBe(true);
      expect(itemOnly.test([v], null, undefined, { left: 100_000, context })).toBe(true);
    }
  });
});

describe('regex checks read the whole value, with patterns that run in time proportional to it', () => {
  it('finds a payload in the middle of a long value', async () => {
    const { compileCheck } = await import('../../src/protect/probes/checks.js');
    const check: any = compileCheck({ on: 'arg:0', type: 'regex', value: '/__proto__/' });
    const middle = 'a'.repeat(450_000) + '__proto__' + 'b'.repeat(450_000);
    expect(check.test([middle], null, undefined, { left: 100_000 })).toBe(true);
    expect(check.test(['a'.repeat(900_000)], null, undefined, { left: 100_000 })).toBe(false);
  });

  it('refuses a rule whose pattern can take time out of proportion to its input, and says why', async () => {
    const { validateProbeRules } = await import('../../src/protect/probes/rules.js');
    const rule = (value: string) => ({ id: value, probe: { package: 'p', function: 'f' }, check: { on: 'arg:0', type: 'regex', value } });
    const { accepted, rejected } = validateProbeRules([rule('/a+b/'), rule('/\\s{64,}\\S/'), rule('/(a|ab)+c/'), rule('/(?=a+)x/'), rule('/(a)\\1/'), rule('/(?:^|\\S)\\s{64,}\\S/')]);
    expect(accepted.map((r: any) => r.id)).toEqual(['/(?:^|\\S)\\s{64,}\\S/']);
    expect(rejected.map((r: any) => r.reason)).toEqual([
      expect.stringMatching(/regex value is not a linear-time pattern: a repetition the search could start inside of/),
      expect.stringMatching(/start inside of/),
      expect.stringMatching(/repeated alternation whose branches can start with the same character/),
      expect.stringMatching(/a lookaround that repeats/),
      expect.stringMatching(/a backreference/),
    ]);
  });

  it('runs an accepted pattern on 1 MiB of text made to make it backtrack in milliseconds', async () => {
    const { compileCheck } = await import('../../src/protect/probes/checks.js');
    const cases: Array<[string, string]> = [
      ['/(?:^|[^\\/])\\/{1024}/', ('/'.repeat(1023) + 'x').repeat(1024)],
      ['/(?:^|\\S)\\s{64,}\\S/', ' '.repeat(1024 * 1024)],
      ['/-----BEGIN [A-Z ]*(PUBLIC KEY|CERTIFICATE)-----/', '-----BEGIN ' + 'A'.repeat(1024 * 1024 - 11)],
    ];
    for (const [value, text] of cases) {
      const check: any = compileCheck({ on: 'arg:0', type: 'regex', value });
      const started = performance.now();
      expect(check.test([text], null, undefined, { left: 100_000 })).toBe(false);
      expect(performance.now() - started).toBeLessThan(250);
    }
  });
});

describe('the probes runtime in an edge bundle', () => {
  it('names no process member an edge bundler warns about (Next.js flags every process.<name> but env)', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const dir = new URL('../../src/protect/probes/', import.meta.url);
    const found: string[] = [];
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.js'))) {
      readFileSync(new URL(name, dir), 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        for (const m of line.matchAll(/(?<![.\w$])process\.(\w+)/g)) if (m[1] !== 'env') found.push(`${name}:${i + 1} process.${m[1]}`);
      });
    }
    expect(found).toEqual([]);
  });
});

describe('what the transform leaves as it is', () => {
  it('an asm.js module and the functions in it, and a file that uses a name a probe declares', async () => {
    const { planProbes } = await import('../../src/probes/transform.js');
    const options = { file: '/app/node_modules/m/index.js', package: { name: 'm', version: '1.0.0', dir: '/app/node_modules/m' }, trivialFunctions: true };
    const asm = 'function Mod(stdlib) { "use asm"; function add(a, b) { a = a | 0; b = b | 0; return (a + b) | 0; } return { add: add }; }\nexports.other = function other(x) { return x; };\n';
    const plan = planProbes(asm, options)!;
    expect(plan.probes.map((p) => p.name)).toEqual(['exports.other']);
    expect(planProbes('exports.f = function f(x) { var __psr = x; return __psr; };\n', options)).toBeNull();
    expect(planProbes('exports.f = function f(x) { var __psrx = x; return __psrx; };\n', options)).not.toBeNull();
  });
});

describe('what a package name includes', () => {
  it('leaves out the package\'s own tests, examples and benchmarks unless a pattern names them', async () => {
    const { fileFilter } = await import('../../src/probes/include.js');
    const byName = fileFilter(['qs']);
    expect(byName('qs', 'lib/parse.js')).toBe(true);
    expect(byName('qs', 'test/parse.js')).toBe(false);
    expect(byName('qs', 'examples/a.js')).toBe(false);
    expect(byName('qs', 'lib/test/helper.js')).toBe(true);
    expect(fileFilter('*')('qs', 'bench/a.js')).toBe(false);
    expect(fileFilter(['qs/test/**'])('qs', 'test/parse.js')).toBe(true);
  });
});
