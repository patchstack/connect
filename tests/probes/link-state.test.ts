import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { deactivateProbeRules } from '../../src/protect/probes/runtime.js';
import { createProtection } from '../../src/protect/runtime.js';
import { endStartupProbes, linkProbes, startProbeRules } from '../../src/protect/probes/link.js';
import { stateHeader } from '../../src/protect/probes/state.js';
import { resetProbeGlobals } from './helpers.js';

/** Instrument a CommonJS file of a package and evaluate it in this realm. */
function load(source: string, name: string, file: string, names: 'inline' | 'manifest' = 'inline'): any {
  const dir = `/app/node_modules/${name}`;
  const out = transformProbes(source, { file: `${dir}/${file}`, package: { name, version: '1.0.0', dir }, prelude: 'inline', names, trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

describe('the rule-state header', () => {
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
  });

  it('names a rule active on some loaded copies only under partial, after active', () => {
    load('exports.parse = function parse(s) { return s; };', 'twice', 'a.js');
    load('exports.parse = function parse(s) { return s; };', 'twice', 'b.js', 'manifest');
    const linked = linkProbes(true);
    const rule = (id: string, fn: string) => ({ id, probe: { package: 'twice', function: fn }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, mode: 'block' });
    const result = linked.apply([rule('P1', 'exports.parse')], 'block');
    expect(result.partial).toEqual([{ id: 'P1', reason: expect.stringMatching(/names of the probes/) }]);
    expect(linked.activationState()).toMatch(/^active=P1;partial=P1;uninstrumented=;/);
    // Nothing partial: no partial= at all, as before.
    linked.apply([rule('P2', 'exports.other')], 'block');
    expect(linked.activationState()).not.toMatch(/partial=/);
    linked.detach();
  });

  it('names a rule under restart only where it reached this process after its package loaded', () => {
    const config = (value = 5) => ({ id: 'C1', kind: 'probe', probe: { package: 'early', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value }, action: 'configuration' });
    // The application requires the package before the guard.
    load('exports.parse = function parse(s) { return s; };', 'early', 'a.js');
    // Delivered after the package loaded: restart.
    let linked = linkProbes(true);
    linked.apply([config()], 'block');
    expect(linked.activationState()).toMatch(/^active=C1;restart=C1;/);
    linked.detach();
    // A new process whose guard holds the rule and applies it as it loads: no restart, before or after
    // the protection takes it over.
    resetProbeGlobals();
    deactivateProbeRules();
    load('exports.parse = function parse(s) { return s; };', 'early', 'a.js');
    expect(startProbeRules({ firewall: [], probes: [config()] })).toBe(true);
    linked = linkProbes(true);
    linked.apply([config()], 'block');
    expect(linked.activationState()).toMatch(/^active=C1;/);
    expect(linked.activationState()).not.toMatch(/restart=/);
    linked.apply([config()], 'block');
    expect(linked.activationState()).not.toMatch(/restart=/);
    // Keyed by id: changed content under the same id keeps the first application.
    linked.apply([config(9)], 'block');
    expect(linked.activationState()).not.toMatch(/restart=/);
    linked.detach();
    endStartupProbes();
  });

  it('names startup rules under restart where a protection ran probe rules in the process before them', () => {
    const config = { id: 'C1', kind: 'probe', probe: { package: 'early', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'configuration' };
    load('exports.parse = function parse(s) { return s; };', 'early', 'a.js');
    // A protection runs first (its guard held no rules yet) and stops.
    const linked = linkProbes(true);
    linked.apply([], 'block');
    linked.detach();
    // The guard's module is evaluated again, now holding the rule: the package ran long before it.
    expect(startProbeRules({ firewall: [], probes: [config] })).toBe(true);
    const later = linkProbes(true);
    later.apply([config], 'block');
    expect(later.activationState()).toMatch(/^active=C1;restart=C1;/);
    later.detach();
  });

  it('keeps startup rules on without a break while two guards start together and one takes them over', async () => {
    load('exports.parse = function parse(s) { return s; };', 'pairlib', 'index.js');
    const config = { id: 'C1', kind: 'probe', probe: { package: 'pairlib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, action: 'configuration' };
    try {
      expect(startProbeRules({ firewall: [], probes: [config] })).toBe(true);
      // Two guards in one process start at once: one links and takes the startup rules over, the other
      // leaves probe rules to it.
      const bundle = { firewall: [], probes: [config] };
      const guards = await Promise.all([createProtection({ rules: bundle, mode: 'block' }), createProtection({ rules: bundle, mode: 'block' })]);
      expect(guards.filter((p: any) => p.probeStatus() !== null).length).toBe(1);
      // Held from the start without a break: nothing needs a restart.
      const ps = (globalThis as any).__patchstack_probes;
      const owners = [...ps[Symbol.for('@patchstack/connect.probeLinks')].keys()].filter((o: string) => o.startsWith('protection:'));
      expect(owners.length).toBe(1);
      expect(ps.activation(owners[0]).restart).toEqual([]);
      for (const guard of guards) await guard.stop();
    } finally {
      endStartupProbes();
    }
  });

  it('keeps an id with its partial and nonlinear notes when it is cut to its bound, or leaves it out', () => {
    const fns = Array.from({ length: 60 }, (_, i) => `exports.f${i} = function f${i}(s) { return s; };`).join('\n');
    load(fns, 'many', 'a.js');
    load(fns, 'many', 'b.js', 'manifest');
    const linked = linkProbes(true);
    const id = (i: number) => `a-rule-with-a-fairly-long-identifier-${String(i).padStart(3, '0')}`;
    const rules: any[] = Array.from({ length: 60 }, (_, i) => ({ id: id(i), probe: { package: 'many', function: `exports.f${i}` }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, mode: 'block' }));
    for (let i = 0; i < 20; i++) rules.push({ id: `slow-${id(i)}`, probe: { package: 'many', function: 'exports.f0' }, check: { on: 'arg:0', type: 'regex', value: '/(a+)+b/' }, mode: 'block' });
    const result = linked.apply(rules, 'block');
    expect(result.partial.length).toBe(60);
    const header = linked.activationState()!;
    expect(header.length).toBeLessThanOrEqual(2048);
    expect(header.endsWith(';truncated=1')).toBe(true);
    const list = (key: string) => (header.match(new RegExp(`(?:^|;)${key}=([^;]*)`))?.[1] ?? '').split(',').filter(Boolean);
    const active = list('active');
    expect(active.length).toBeGreaterThan(0);
    expect(active.length).toBeLessThan(60);
    // Every active id the header names carries its partial note, and no note names an id left out.
    expect(list('partial')).toEqual(active);
    for (const r of list('nonlinear')) expect(list('rejected')).toContain(r);
    linked.detach();
  });

  it('cuts a header whole entries at a time, an entry with all its notes, and never past 2,048 characters', () => {
    const keys = [{ name: 'active', always: true }, { name: 'restart' }, { name: 'partial' }, { name: 'missing', always: true }, { name: 'nonlinear' }, { name: 'rejected', always: true }];
    for (let n = 0; n < 400; n += 7) {
      const items = [
        ...Array.from({ length: n }, (_, i) => ({ key: 'active', text: `id${'x'.repeat(i % 40)}${i}`, also: i % 3 === 0 ? ['restart', 'partial'] : i % 3 === 1 ? ['partial'] : [] })),
        ...Array.from({ length: n }, (_, i) => ({ key: 'missing', text: `m${i}` })),
        ...Array.from({ length: n }, (_, i) => ({ key: 'rejected', text: `r${'y'.repeat(i % 30)}${i}`, also: i % 2 ? ['nonlinear'] : [] })),
      ];
      const header = stateHeader(keys, items);
      expect(header.length).toBeLessThanOrEqual(2048);
      const list = (key: string) => (header.match(new RegExp(`(?:^|;)${key}=([^;]*)`))?.[1] ?? '').split(',').filter(Boolean);
      const kept = new Set([...list('active'), ...list('missing'), ...list('rejected')]);
      for (const item of items) {
        if (!kept.has(item.text)) continue;
        for (const note of item.also ?? []) expect(list(note)).toContain(item.text);
      }
      for (const note of ['restart', 'partial']) for (const t of list(note)) expect(list('active')).toContain(t);
      for (const t of list('nonlinear')) expect(list('rejected')).toContain(t);
      if (header.endsWith(';truncated=1')) expect(header.length).toBeGreaterThan(2048 - 200);
      else expect(header).toBe(stateHeader(keys, items));
    }
  });
});
