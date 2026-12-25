import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { classProbeRules, PROBE_CLASSES } from '../../src/probes/class-rules.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, probeStatus, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { probeRuleProblem, probeRuleWarnings } from '../../src/protect/probes/rules.js';
import { resetProbeGlobals } from './helpers.js';

// Generic class rules: one check per class of input, at the calls of every package listed for it. These
// load small modules that define the listed functions under the listed names, as the packages do.

function load(name: string, source: string, version = '4.1.0'): any {
  const dir = `/app/node_modules/${name}`;
  const code = transformProbes(source, { file: `${dir}/index.js`, package: { name, version, dir }, prelude: 'inline', trivialFunctions: true })!.code;
  const mod = { exports: {} as any };
  runInThisContext(`(function (module, exports, require) {${code}\n})`)(mod, mod.exports, require);
  return mod.exports;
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
    const rules = classProbeRules();
    expect(rules.length).toBe(PROBE_CLASSES.reduce((n, c) => n + c.sinks.length, 0));
    for (const rule of rules) {
      expect(probeRuleProblem(rule), String(rule.id)).toBeNull();
      expect(probeRuleWarnings(rule), String(rule.id)).toEqual([]);
      expect(rule.mode).toBe('monitor');
      expect(PROBE_CLASSES.map((c) => c.id)).toContain(rule.class);
    }
    expect(new Set(rules.map((r) => r.id)).size).toBe(rules.length);
    expect(classProbeRules({ classes: ['shell-metacharacters'], mode: 'block' }).every((r) => r.class === 'shell-metacharacters' && r.mode === 'block')).toBe(true);
    expect(probeRuleProblem({ ...rules[0], class: 'Not A Class' })).toMatch(/class/);
  });

  it('prototype-pollution: prototype keys in a merged source or a property path', () => {
    const deepmerge = load('deepmerge', `function deepmerge(target, source, options) { return Object.assign({}, target, source); }\nmodule.exports = deepmerge;`);
    const setValue = load('set-value', `const setValue = (target, path, value, options) => { target[path] = value; return target; };\nmodule.exports = setValue;`);
    const dotProp = load('dot-prop', `module.exports = { set(object, path, value) { object[path] = value; return object; } };`, '6.0.1');
    activateProbeRules(classProbeRules({ classes: ['prototype-pollution'], mode: 'block' }) as never);
    const parsed = JSON.parse('{"a":{"__proto__":{"polluted":1}}}');
    expect(outcome(() => runInProbeRequest({}, () => deepmerge({}, parsed)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => deepmerge({}, JSON.parse('{"constructor":{"prototype":{"x":1}}}'))))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => deepmerge({}, { constructor: 'Volvo', model: { year: 1999 } })))).toBe('ran');
    expect(outcome(() => runInProbeRequest({}, () => setValue({}, 'a.__proto__.x', 1)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => setValue({}, ['a', 'constructor', 'prototype', 'x'], 1)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => setValue({}, ['a', '__proto__'], 1)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => setValue({}, ['a', 'prototype', 'x'], 1)))).toBe('ran');
    expect(outcome(() => runInProbeRequest({}, () => setValue({}, 'profile.prototypeName', 1)))).toBe('ran');
    // `prototype` or `constructor` alone is ordinary data.
    expect(outcome(() => runInProbeRequest({}, () => setValue({}, 'item.prototype', 1)))).toBe('ran');
    expect(outcome(() => runInProbeRequest({}, () => deepmerge({}, { prototype: 'design v2', constructor: 'Volvo' })))).toBe('ran');
    expect(outcome(() => runInProbeRequest({}, () => setValue({}, 'a[constructor][prototype].x', 1)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest({}, () => dotProp.set({}, 'constructor.prototype.x', 1)))).toBe('blocked');
    expect(events.filter((e) => e.blocked).every((e) => e.ruleClass === 'prototype-pollution')).toBe(true);
    expect(probeStatus().rules.find((r: any) => r.probes > 0)?.class).toBe('prototype-pollution');
  });

  it('shell-metacharacters: shell syntax the request supplied, not the application\'s own pipe', () => {
    const shell = load('shelljs', `function _exec(command, options, callback) { return command; }\nmodule.exports = _exec;`, '0.8.5');
    activateProbeRules(classProbeRules({ classes: ['shell-metacharacters'], mode: 'block' }) as never);
    const request = (q: string) => ({ method: 'GET', path: '/ping', inputs: (c: string) => (c === 'query' ? [{ host: q }] : [{}]) });
    expect(outcome(() => runInProbeRequest(request('example.test; cat /etc/passwd'), () => shell(`ping -c 1 example.test; cat /etc/passwd`)))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request('example.test'), () => shell('ping -c 1 example.test | head -1')))).toBe('ran');
    // Outside a request it is inconclusive, never a block.
    expect(outcome(() => shell('ls | wc -l'))).toBe('ran');
    // The request sent shell syntax, but not into this command.
    expect(outcome(() => runInProbeRequest(request('a; b && c'), () => shell('ping -c 1 example.test')))).toBe('ran');
    // The whole command is the request's value; a short value with shell syntax inside the command.
    expect(outcome(() => runInProbeRequest(request('ls;id'), () => shell('ls;id')))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request('x;id'), () => shell('ping -c1 x;id')))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request('abc'), () => shell('ping -c1 abc | head')))).toBe('ran');
  });

  it('path-traversal-write: parent segments the request supplied, in a path a file is written to', () => {
    const fsx = load('fs-extra', `async function outputFile (file, data, encoding = 'utf-8') { return file; }\nfunction outputFileSync (file, ...args) { return file; }\nmodule.exports = { outputFile, outputFileSync };`, '11.2.0');
    activateProbeRules(classProbeRules({ classes: ['path-traversal-write'], mode: 'block' }) as never);
    const request = (name: string) => ({ method: 'POST', path: '/upload', inputs: (c: string) => (c === 'body' ? [{ name }] : [{}]) });
    expect(outcome(() => runInProbeRequest(request('../../etc/cron.d/job'), () => fsx.outputFileSync('uploads/../../etc/cron.d/job', 'x')))).toBe('blocked');
    expect(outcome(() => runInProbeRequest(request('report.pdf'), () => fsx.outputFileSync('uploads/report.pdf', 'x')))).toBe('ran');
    // The application's own relative path is not from the request.
    expect(outcome(() => runInProbeRequest(request('report.pdf'), () => fsx.outputFileSync('../shared/cache.json', 'x')))).toBe('ran');
  });
});
