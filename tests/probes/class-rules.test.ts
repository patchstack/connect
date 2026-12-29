import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { classCheck, classProbeRules, type ClassRuleSink, type ProbeClass } from '../../src/probes/class-rules.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, probeStatus, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { PROBE_FINGERPRINT, PROBE_RULE_CLASS, probeRuleProblem, probeRuleWarnings } from '../../src/protect/probes/rules.js';
import { resetProbeGlobals } from './helpers.js';

// Generic class rules: one check per class of input, at the calls of every package a caller-supplied
// catalogue lists for it. The package ships no catalogue; these tests use invented packages that define a
// function under an invented name, with the class's check at that function.

/** An invented catalogue, in the shape a caller supplies. */
const CATALOGUE: readonly ProbeClass[] = [
  {
    id: 'prototype-pollution',
    title: 'Prototype keys reaching a deep merge or a property path',
    sinks: [
      { package: 'merge-kit', function: 'mergeDeep', versions: '>=1.0.0 <2', on: 'arg:1', form: 'object' },
      { package: 'path-kit', fingerprint: '0a1b2c3d', versions: '>=1.0.0 <2', on: 'arg:1', form: 'path' },
    ],
  },
  { id: 'shell-metacharacters', title: 'Shell syntax reaching a command', sinks: [{ package: 'run-kit', function: 'runLine', versions: '>=1.0.0 <2', on: 'arg:0', form: 'command' }] },
  { id: 'path-traversal-write', title: 'Parent segments reaching a file write', sinks: [{ package: 'file-kit', function: 'writeOut', versions: '>=1.0.0 <2', on: 'arg:0', form: 'file' }] },
];

function load(name: string, source: string, version = '1.2.0'): any {
  const dir = `/app/node_modules/${name}`;
  const code = transformProbes(source, { file: `${dir}/index.js`, package: { name, version, dir }, prelude: 'inline', trivialFunctions: true })!.code;
  const mod = { exports: {} as any };
  runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);
  return mod.exports;
}

/** Probe rules for invented sinks, built as `classProbeRules` builds them for the catalogue's. */
function rulesFor(classId: string, sinks: ClassRuleSink[]): Array<Record<string, unknown>> {
  return sinks.map((sink) => ({
    id: `test-${classId}-${sink.package}-${sink.function}`,
    kind: 'probe',
    class: classId,
    title: classId,
    probe: { package: sink.package, function: sink.function, versions: sink.versions },
    check: classCheck(sink),
    action: 'block',
    mode: 'block',
  }));
}

const outcome = (fn: () => unknown) => {
  try {
    fn();
    return 'ran';
  } catch (err: any) {
    if (err?.code === 'PATCHSTACK_PROBE_BLOCKED') return 'blocked';
    throw err;
  }
};

describe('generic class rules', () => {
  let events: any[];
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: false });
  });

  it('are valid probe rules, carry their class, and start in monitor mode', () => {
    const rules = classProbeRules(CATALOGUE);
    expect(rules.length).toBe(CATALOGUE.reduce((n, c) => n + c.sinks.length, 0));
    for (const rule of rules) {
      expect(probeRuleProblem(rule), String(rule.id)).toBeNull();
      expect(probeRuleWarnings(rule), String(rule.id)).toEqual([]);
      expect(rule.mode).toBe('monitor');
      expect(CATALOGUE.map((c) => c.id)).toContain(rule.class);
    }
    expect(new Set(rules.map((r) => r.id)).size).toBe(rules.length);
    const [first] = CATALOGUE;
    expect(classProbeRules(CATALOGUE, { classes: [first.id], mode: 'block' }).every((r) => r.class === first.id && r.mode === 'block')).toBe(true);
    expect(classProbeRules(CATALOGUE, { classes: [first.id] }).length).toBe(first.sinks.length);
    expect(probeRuleProblem({ ...rules[0], class: 'Not A Class' })).toMatch(/class/);
  });

  it('each rule is its sink\'s target and its form\'s check, under the class\'s id; no catalogue, no rules', () => {
    const rules = classProbeRules(CATALOGUE);
    let i = 0;
    for (const cls of CATALOGUE) {
      expect(cls.id).toMatch(PROBE_RULE_CLASS);
      for (const sink of cls.sinks) {
        const rule = rules[i++];
        expect(rule.class).toBe(cls.id);
        expect(rule.probe).toEqual({ package: sink.package, ...(sink.function ? { function: sink.function } : {}), ...(sink.fingerprint ? { fingerprint: sink.fingerprint } : {}), versions: sink.versions });
        if (sink.fingerprint) expect(sink.fingerprint).toMatch(PROBE_FINGERPRINT);
        expect(rule.check).toEqual(classCheck(sink));
      }
    }
    expect(classProbeRules([])).toEqual([]);
  });

  it('object and path forms: prototype keys in a merged source or a property path', () => {
    const mergeKit = load('merge-kit', `function mergeDeep(target, source, options) { return Object.assign({}, target, source); }\nmodule.exports = mergeDeep;`);
    const pathKit = load('path-kit', `const assignPath = (target, path, value, options) => { target[path] = value; return target; };\nmodule.exports = assignPath;`);
    const pathSet = load('path-set', `module.exports = { set(object, path, value) { object[path] = value; return object; } };`);
    activateProbeRules(rulesFor('prototype-pollution', [
      { package: 'merge-kit', function: 'mergeDeep', versions: '>=1.0.0 <2', on: 'arg:1', form: 'object' },
      { package: 'path-kit', function: 'assignPath', versions: '>=1.0.0 <2', on: 'arg:1', form: 'path' },
      { package: 'path-set', function: 'module.exports.set', versions: '>=1.0.0 <2', on: 'arg:1', form: 'path' },
    ]) as never);
    expect(outcome(() => runInProbeRequest({}, () => mergeKit({}, JSON.parse('{"a":{"__proto__":{"sentinel":1}}}'))))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => mergeKit({}, JSON.parse('{"constructor":{"prototype":{"sentinel":1}}}'))))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => mergeKit({}, { constructor: 'name', model: { year: 1 } })))).toBe('ran');
    expect(outcome(() => runInProbeRequest({}, () => pathKit({}, 'a.__proto__.sentinel', 1)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => pathKit({}, ['a', 'constructor', 'prototype', 'sentinel'], 1)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => pathKit({}, ['a', '__proto__'], 1)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => pathKit({}, ['a', 'prototype', 'sentinel'], 1)))).toBe('ran');
    expect(outcome(() => runInProbeRequest({}, () => pathKit({}, 'profile.prototypeName', 1)))).toBe('ran');
    // `prototype` or `constructor` alone is ordinary data.
    expect(outcome(() => runInProbeRequest({}, () => pathKit({}, 'item.prototype', 1)))).toBe('ran');
    expect(outcome(() => runInProbeRequest({}, () => mergeKit({}, { prototype: 'draft 2', constructor: 'name' })))).toBe('ran');
    expect(outcome(() => runInProbeRequest({}, () => pathKit({}, 'a[constructor][prototype].sentinel', 1)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => pathSet.set({}, 'constructor.prototype.sentinel', 1)))).toBe('blocked');
    expect(events.filter((e) => e.blocked).every((e) => e.ruleClass === 'prototype-pollution')).toBe(true);
    expect(probeStatus().rules.find((r: any) => r.probes > 0)?.class).toBe('prototype-pollution');
  });

  it('command form: shell syntax the request supplied, not the application\'s own pipe', () => {
    const run = load('run-kit', `function runLine(command, options, callback) { return command; }\nmodule.exports = runLine;`);
    activateProbeRules(rulesFor('shell-metacharacters', [{ package: 'run-kit', function: 'runLine', versions: '>=1.0.0 <2', on: 'arg:0', form: 'command' }]) as never);
    const request = (q: string) => ({ method: 'GET', path: '/ping', inputs: (c: string) => (c === 'query' ? [{ host: q }] : [{}]) });
    expect(outcome(() => runInProbeRequest(request('example.test; echo sentinel'), () => run(`ping -c 1 example.test; echo sentinel`)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request('example.test'), () => run('ping -c 1 example.test | head -1')))).toBe('ran');
    // Outside a request it is inconclusive, never a block.
    expect(outcome(() => run('ls | wc -l'))).toBe('ran');
    // The request sent shell syntax, but not into this command.
    expect(outcome(() => runInProbeRequest(request('a; b && c'), () => run('ping -c 1 example.test')))).toBe('ran');
    // The whole command is the request's value; a short value with shell syntax inside the command.
    expect(outcome(() => runInProbeRequest(request('ls;echo'), () => run('ls;echo')))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request('x;echo'), () => run('ping -c1 x;echo')))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request('abc'), () => run('ping -c1 abc | head')))).toBe('ran');
  });

  it('file form: parent segments the request supplied, in a path a file is written to', () => {
    const files = load('file-kit', `async function writeOut (file, data, encoding = 'utf-8') { return file; }\nfunction writeOutSync (file, ...args) { return file; }\nmodule.exports = { writeOut, writeOutSync };`);
    activateProbeRules(rulesFor('path-traversal-write', [
      { package: 'file-kit', function: 'writeOut', versions: '>=1.0.0 <2', on: 'arg:0', form: 'file' },
      { package: 'file-kit', function: 'writeOutSync', versions: '>=1.0.0 <2', on: 'arg:0', form: 'file' },
    ]) as never);
    const request = (name: string) => ({ method: 'POST', path: '/upload', inputs: (c: string) => (c === 'body' ? [{ name }] : [{}]) });
    expect(outcome(() => runInProbeRequest(request('../../sentinel/out.txt'), () => files.writeOutSync('uploads/../../sentinel/out.txt', 'x')))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request('report.pdf'), () => files.writeOutSync('uploads/report.pdf', 'x')))).toBe('ran');
    // The application's own relative path is not from the request.
    expect(outcome(() => runInProbeRequest(request('report.pdf'), () => files.writeOutSync('../shared/cache.json', 'x')))).toBe('ran');
  });
});
