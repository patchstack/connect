import { describe, it, expect, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { deactivateProbeRules } from '../../src/protect/probes/runtime.js';
import { linkProbes } from '../../src/protect/probes/link.js';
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
