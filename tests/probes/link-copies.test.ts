import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { deactivateProbeRules, installProbeRuntime } from '../../src/protect/probes/runtime.js';
import { ensureRegistry } from '../../src/protect/probes/stub.js';
import { PROBE_CONTRACT_VERSION } from '../../src/protect/probes/probe-version.js';
import { resetProbeGlobals } from './helpers.js';

type Link = typeof import('../../src/protect/probes/link.js');

/** Instrument a CommonJS file of a package and evaluate it in this realm. */
function load(source: string, name: string, file: string): any {
  const dir = `/app/node_modules/${name}`;
  const out = transformProbes(source, { file: `${dir}/${file}`, package: { name, version: '1.0.0', dir }, prelude: 'inline', names: 'inline', trivialFunctions: true })!;
  const module = { exports: {} as any };
  runInThisContext(`(function (module, exports) {${out.code}\n})`)(module, module.exports);
  return module.exports;
}

/** A copy of the guard's probe link with module state of its own, as a second bundle in the process carries. */
async function copy(): Promise<Link> {
  vi.resetModules();
  return import('../../src/protect/probes/link.js');
}

/** The ids of the active entries of an activation result. */
const ids = (result: any): string[] => result.active.map((e: any) => (typeof e === 'string' ? e : e.id));
const rule = (id: string, action = 'block') => ({ id, action, probe: { package: 'shared-lib', function: 'exports.parse' }, check: { on: 'arg:0', type: 'maxLength', value: 5 }, mode: 'block' });

describe('several copies of the probe link in one process', () => {
  let lib: any;
  beforeEach(() => {
    resetProbeGlobals();
    deactivateProbeRules();
    lib = load('exports.parse = function parse(s) { return s; };', 'shared-lib', 'index.js');
  });

  it('are separate module instances', async () => {
    const [one, two] = [await copy(), await copy()];
    expect(one).not.toBe(two);
    expect(one.linkProbes).not.toBe(two.linkProbes);
  });

  it('hand out owner ids unique in the process, so an empty list from one copy leaves the rules of another', async () => {
    const [one, two] = [await copy(), await copy()];
    const blocked1: any[] = [];
    const blocked2: any[] = [];
    const a = one.linkProbes({ onProbe: (e: any) => blocked1.push(e) });
    const b = two.linkProbes({ onProbe: (e: any) => blocked2.push(e) });
    expect(ids(a.apply([rule('A1')], 'block'))).toEqual(['A1']);
    // The second copy's protection applies no probe rules: the first copy's stay on.
    expect(ids(b.apply([], 'block'))).toEqual([]);
    expect(a.activationState()).toMatch(/^active=A1;/);
    expect(() => a.run({ method: 'GET', path: '/' }, () => lib.parse('much too long'))).toThrow();
    // The event reaches the protection whose rule raised it, though the second copy configured the runtime last.
    expect(blocked1.map((e) => e.ruleId)).toEqual(['A1']);
    expect(blocked2).toEqual([]);
    a.detach();
    b.detach();
  });

  it('tear down only their own rules', async () => {
    const [one, two] = [await copy(), await copy()];
    const seen: any[] = [];
    const a = one.linkProbes(true);
    const b = two.linkProbes({ onProbe: (e: any) => seen.push(e.ruleId) });
    a.apply([rule('A1')], 'block');
    b.apply([rule('B1')], 'block');
    expect(one.linkedProbeOwners()).toBe(2);
    a.detach();
    expect(two.linkedProbeOwners()).toBe(1);
    expect(b.activationState()).toMatch(/^active=B1;/);
    expect(() => b.run({ method: 'GET', path: '/' }, () => lib.parse('much too long'))).toThrow();
    expect(seen).toEqual(['B1']);
    // A second detach of the first copy's protection takes nothing more down.
    a.detach();
    expect(two.linkedProbeOwners()).toBe(1);
    expect(b.activationState()).toMatch(/^active=B1;/);
    b.detach();
  });

  it('end the startup rules once, when a protection of any copy takes over', async () => {
    const [one, two, three] = [await copy(), await copy(), await copy()];
    const ps = installProbeRuntime() as any;
    const startup = { firewall: [], probes: [rule('S1', 'configuration')] };
    expect(one.startProbeRules(startup)).toBe(true);
    expect(ids(ps.activation('startup'))).toEqual(['S1']);
    // Another copy's guard, loading after: the startup rules are already on.
    expect(two.startProbeRules(startup)).toBe(false);
    lib.parse('much too long');
    const ended = vi.spyOn(ps, 'activate');
    const taken: any[] = [];
    const b = two.linkProbes({ onProbe: (e: any) => taken.push(e.ruleId) });
    b.apply([rule('B1')], 'block');
    expect(ids(ps.activation('startup'))).toEqual([]);
    // What the startup rules found is reported by the protection that took them over, in another copy.
    expect(taken).toEqual(['S1']);
    // A protection of a third copy finds nothing left to end.
    const c = three.linkProbes(true);
    c.apply([], 'block');
    const endings = ended.mock.calls.filter(([rules, options]: any[]) => Array.isArray(rules) && rules.length === 0 && options?.owner === 'startup');
    expect(endings).toHaveLength(1);
    ended.mockRestore();
    b.detach();
    c.detach();
  });

  /**
   * Startup rules left waiting for a runtime this copy has not loaded yet: the runtime other copies offer is
   * hidden, so it arrives by the dynamic import. Resolves once the import has landed.
   */
  async function waitingForTheRuntime(run: () => void): Promise<void> {
    const offered = Symbol.for(`@patchstack/connect.probeRuntime:${PROBE_CONTRACT_VERSION}`);
    const g = globalThis as any;
    const saved = Object.getOwnPropertyDescriptor(g, offered);
    delete g[offered];
    try {
      run();
      const { loadProbeRuntime } = await import('../../src/protect/probes/load.js');
      await loadProbeRuntime();
      // The import of every other copy started with it, and lands with it.
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      delete g[offered];
      if (saved) Object.defineProperty(g, offered, saved);
    }
  }

  it('cancel startup rules still waiting for the runtime when a protection of another copy takes over', async () => {
    const [one, two] = [await copy(), await copy()];
    // Instrumented code has made the registry; the runtime is not loaded yet.
    resetProbeGlobals();
    ensureRegistry();
    lib = load('exports.parse = function parse(s) { return s; };', 'shared-lib', 'index.js');
    await waitingForTheRuntime(() => {
      expect(one.startProbeRules({ firewall: [], probes: [rule('S1', 'configuration')] })).toBe(true);
      two.endStartupProbes();
    });
    expect(ids((installProbeRuntime() as any).activation('startup'))).toEqual([]);
  });

  it('cancel startup rules left waiting before there was a registry, once instrumented code and another copy share one', async () => {
    const [one, two] = [await copy(), await copy()];
    resetProbeGlobals();
    await waitingForTheRuntime(() => {
      expect(one.startProbeRules({ firewall: [], probes: [rule('S1', 'configuration')] })).toBe(true);
      lib = load('exports.parse = function parse(s) { return s; };', 'shared-lib', 'index.js');
      // Another copy's guard loads now, and its startup rules wait on the registry.
      expect(two.startProbeRules({ firewall: [], probes: [rule('S2', 'configuration')] })).toBe(true);
      one.endStartupProbes();
    });
    expect(ids((installProbeRuntime() as any).activation('startup'))).toEqual([]);
  });

  it('apply startup rules left waiting when nothing takes over', async () => {
    const one = await copy();
    resetProbeGlobals();
    ensureRegistry();
    lib = load('exports.parse = function parse(s) { return s; };', 'shared-lib', 'index.js');
    await waitingForTheRuntime(() => {
      expect(one.startProbeRules({ firewall: [], probes: [rule('S1', 'configuration')] })).toBe(true);
    });
    expect(ids((installProbeRuntime() as any).activation('startup'))).toEqual(['S1']);
    // The first startup rules of the process, though the runtime landed after the package loaded.
    expect((installProbeRuntime() as any).activation('startup').restart).toEqual([]);
    one.endStartupProbes();
  });

  it('apply startup rules left waiting, so a call made once the runtime lands reaches them', async () => {
    const one = await copy();
    const faults: unknown[] = [];
    one.onProbeLinkFault((error: unknown) => faults.push(error));
    resetProbeGlobals();
    ensureRegistry();
    lib = load('exports.parse = function parse(s) { return s; };', 'shared-lib', 'index.js');
    await waitingForTheRuntime(() => {
      expect(one.startProbeRules({ firewall: [], probes: [rule('S1', 'configuration')] })).toBe(true);
    });
    // The rule is on the instrumented function: what it finds is taken over by the protection that links.
    lib.parse('much too long');
    const taken: string[] = [];
    const a = one.linkProbes({ onProbe: (e: any) => taken.push(e.ruleId) });
    a.apply([], 'block');
    expect(taken).toEqual(['S1']);
    expect(faults).toEqual([]);
    a.detach();
  });

  it('hold startup rules from the start only the first time any copy applies them', async () => {
    const [one, two] = [await copy(), await copy()];
    const ps = installProbeRuntime() as any;
    // The package loaded before the guard: the guard's own startup rules still count as held from the start.
    expect(one.startProbeRules({ firewall: [], probes: [rule('S1', 'configuration')] })).toBe(true);
    expect(ps.activation('startup').restart).toEqual([]);
    one.endStartupProbes();
    // Startup rules applied again later in the process, by another copy, came after the package loaded.
    expect(two.startProbeRules({ firewall: [], probes: [rule('S2', 'configuration')] })).toBe(true);
    expect(ids(ps.activation('startup'))).toEqual(['S2']);
    expect(ps.activation('startup').restart).toEqual(['S2']);
    two.endStartupProbes();
  });

  it('say what a startup path caught, and still never throw', async () => {
    const one = await copy();
    const faults: unknown[] = [];
    one.onProbeLinkFault((error: unknown) => faults.push(error));
    const ps = installProbeRuntime() as any;
    const activate = vi.spyOn(ps, 'activate').mockImplementation(() => {
      throw new Error('cannot activate');
    });
    try {
      expect(one.startProbeRules({ firewall: [], probes: [rule('S1', 'configuration')] })).toBe(false);
      expect(String(faults[0])).toMatch(/cannot activate/);
      // A hook that throws changes nothing either.
      one.onProbeLinkFault(() => {
        throw new Error('hook');
      });
      expect(() => one.startProbeRules({ firewall: [], probes: [rule('S1', 'configuration')] })).not.toThrow();
    } finally {
      activate.mockRestore();
      one.onProbeLinkFault(null);
      one.endStartupProbes();
    }
  });

  it('share the last link\'s site and proxy trust, and a detach takes only its own away', async () => {
    const [one, two] = [await copy(), await copy()];
    const ps = installProbeRuntime() as any;
    const configured = vi.spyOn(ps, 'configure');
    const runtimeSite = () => [...configured.mock.calls].reverse().find(([o]: any[]) => o?.site)?.[0];
    const a = one.linkProbes(true);
    const b = two.linkProbes(true);
    const siteA = { hosts: ['a.example'], values: { tenant: 'acme' }, sources: ['local'] };
    const siteB = { hosts: ['b.example'], values: { tenant: 'other' }, sources: ['bundle'] };
    const trustA = (peer: string) => peer === '10.0.0.1';
    a.apply([rule('A1')], 'block', { site: siteA, trustProxy: trustA });
    b.apply([rule('B1')], 'block', { site: siteB, trustProxy: true });
    // The last link's site and trust hold for the process.
    expect(runtimeSite()).toEqual({ site: siteB, trustProxy: true });
    expect(ps.status().site.hosts).toEqual(['b.example']);
    // A refresh of the second that passes nothing new keeps it.
    b.apply([rule('B1')], 'block');
    expect(runtimeSite()).toEqual({ site: siteB, trustProxy: true });
    // The second copy's protection detaches: its site and trust go, the first's come back.
    b.detach();
    expect(runtimeSite()).toEqual({ site: siteA, trustProxy: trustA });
    a.detach();
    // Nothing linked: the runtime is back to no site and no trusted proxy.
    const now = runtimeSite();
    expect(now.site.hosts).toEqual([]);
    expect(now.trustProxy).toBe(false);
    configured.mockRestore();
  });
});

