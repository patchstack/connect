import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot, scratchDir } from './helpers.js';
import { probeCoverage } from '../../src/protect/probes/link-table.js';

// What the guard's load-time hooks instrument beyond `profile:advisories`: the packages the probe rules it
// holds or receives target, kept for the next start; and how packages loaded without probes are counted,
// by folder, so a nested copy of the same name does not stand for the one the app loaded.
//
// Needs `npm run build` first (the package's `dist`).
const built = existsSync(join(repoRoot, 'dist', 'probes-guard.cjs')) && existsSync(join(repoRoot, 'dist', 'probe-canary.cjs'));

const STEP = '(patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort || true)';
/** A block rule on `plain-lib`, a package with no advisories, that applies outside a request too. */
const RULE = {
  id: 'plain-split', kind: 'probe', probe: { package: 'plain-lib', function: 'exports.split' },
  check: { on: 'arg:0', type: 'startsWith', value: '__proto__' }, action: 'block', mode: 'block', scope: 'caller', outsideRequest: 'block',
};

/** The instrumented modules (`name@version`), the counts, and whether the rule blocked a call. */
const REPORT = [
  'setTimeout(() => {',
  '  const reg = globalThis.__patchstack_probes;',
  "  const ids = [...new Set((reg && reg.m ? reg.m : []).map((e) => String(e[2]).slice(0, String(e[2]).indexOf(':'))))].sort();",
  '  let blocked = null;',
  "  try { const lib = require('plain-lib'); lib.split('__proto__,x'); blocked = false; } catch { blocked = true; }",
  "  console.log(JSON.stringify({ ids, blocked, preloaded: globalThis[Symbol.for('@patchstack/connect.probesPreloaded')] ?? null, unprobed: globalThis[Symbol.for('@patchstack/connect.unprobedRulePackages')] ?? null }));",
  '  process.exit(0);',
  '}, 1500);',
].join('\n');
const ESM_REPORT = `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${REPORT}`;

function pkg(dir: string, name: string, version: string, source: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), source);
}

describe.skipIf(!built)('the packages the guard\'s probe rules target, and packages counted by folder', () => {
  const scratch = scratchDir('guard-rule-packages');
  const dir = scratch.dir;
  const modules = join(dir, 'node_modules');

  beforeAll(() => {
    const connect = join(modules, '@patchstack', 'connect');
    mkdirSync(connect, { recursive: true });
    cpSync(join(repoRoot, 'package.json'), join(connect, 'package.json'));
    cpSync(join(repoRoot, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
    symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(modules, 'typescript'));
    symlinkSync(join(repoRoot, 'node_modules', 'express'), join(modules, 'express'));
    pkg(join(modules, 'plain-lib'), 'plain-lib', '1.0.0', 'exports.split = function split(s) { return String(s).split(","); };\n');
    // `dup-lib` twice: the app's own copy, and an older one nested under `other`.
    pkg(join(modules, 'dup-lib'), 'dup-lib', '1.0.0', 'exports.f = function f(x) { if (typeof x !== "number") throw new TypeError("x"); return x * 2; };\n');
    pkg(join(modules, 'other'), 'other', '1.0.0', 'const d = require("dup-lib");\nexports.g = function g(x) { if (x === undefined) return null; return d.f(x); };\n');
    pkg(join(modules, 'other', 'node_modules', 'dup-lib'), 'dup-lib', '2.0.0', 'exports.f = function f(x) { if (x === undefined) return []; return [x]; };\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, scripts: { postinstall: STEP }, dependencies: { express: '5', 'plain-lib': '1', 'dup-lib': '1', other: '1', '@patchstack/connect': '*' } }));
    mkdirSync(join(dir, 'patchstack'));
    copyFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.cjs'), join(dir, 'patchstack', 'guard.cjs'));
    copyFileSync(join(repoRoot, 'src', 'protect', 'templates', 'express-guard.js'), join(dir, 'patchstack', 'guard.mjs'));
    writeFileSync(join(dir, 'plain.cjs'), ['require("./patchstack/guard.cjs");', 'require("plain-lib");', REPORT].join('\n'));
    // A probe rule that arrives once plain-lib has loaded: a protection given it as its rules.
    // The guard's start with no rules held, plain-lib loaded, then the protection that receives the rule.
    writeFileSync(join(dir, 'later.cjs'), [
      'const { createProtection, startGuardProbeRules } = require("@patchstack/connect/protect");',
      'startGuardProbeRules({});', 'require("plain-lib");',
      `createProtection({ rules: { firewall: [], probes: [${JSON.stringify(RULE)}] }, mode: "block", probes: true });`,
      REPORT,
    ].join('\n'));
    // A pure ES module package, imported once the guard is in.
    mkdirSync(join(modules, 'esm-rule'));
    writeFileSync(join(modules, 'esm-rule', 'package.json'), JSON.stringify({ name: 'esm-rule', version: '1.0.0', type: 'module', exports: './index.js' }));
    writeFileSync(join(modules, 'esm-rule', 'index.js'), 'export function parse(s) { if (typeof s !== "string") throw new TypeError("s"); return s.split("&"); }\n');
    writeFileSync(join(dir, 'esm.mjs'), ['import "./patchstack/guard.mjs";', 'await import("esm-rule");', ESM_REPORT].join('\n'));
    writeFileSync(join(dir, 'esm-later.mjs'), [
      'import { createProtection, startGuardProbeRules } from "@patchstack/connect/protect";',
      'startGuardProbeRules({});', 'await import("esm-rule");',
      `createProtection({ rules: { firewall: [], probes: [${JSON.stringify({ ...RULE, id: 'esm', probe: { package: 'esm-rule', function: 'parse' } })}] }, mode: "block", probes: true });`,
      ESM_REPORT,
    ].join('\n'));
    // The rule arrives first, the package loads after it; no exit of its own, so the process must end by itself.
    writeFileSync(join(dir, 'esm-after.mjs'), [
      'import { createProtection, startGuardProbeRules } from "@patchstack/connect/protect";',
      'startGuardProbeRules({});',
      `createProtection({ rules: { firewall: [], probes: [${JSON.stringify({ ...RULE, id: 'esm', probe: { package: 'esm-rule', function: 'parse' } })}] }, mode: "block", probes: true });`,
      'setTimeout(async () => {',
      '  await import("esm-rule");',
      '  const reg = globalThis.__patchstack_probes;',
      "  const ids = [...new Set((reg && reg.m ? reg.m : []).map((e) => String(e[2]).slice(0, String(e[2]).indexOf(':'))))].sort();",
      '  console.log(JSON.stringify({ ids, blocked: null, preloaded: null, unprobed: null }));',
      '}, 500);',
    ].join('\n'));
    // The guard first, then a static import of the package the held rule targets: it runs after the guard.
    writeFileSync(join(dir, 'static.mjs'), ['import "./patchstack/guard.mjs";', 'import plain from "plain-lib";', 'plain.split("a,b");', ESM_REPORT].join('\n'));
    writeFileSync(join(dir, 'excluded.cjs'), ['require("./patchstack/guard.cjs");', 'require("typescript");', 'require("plain-lib");', REPORT].join('\n'));
    writeFileSync(join(dir, 'dup.mjs'), ['import "./patchstack/guard.mjs";', 'import dup from "dup-lib";', 'import other from "other";', 'dup.f(1); other.g(1);', ESM_REPORT].join('\n'));
    writeFileSync(join(dir, 'dup-late.cjs'), ['require("dup-lib");', 'require("./patchstack/guard.cjs");', 'require("other").g(1);', REPORT].join('\n'));
  });
  afterAll(() => scratch.remove());

  const start = (file: string, env: Record<string, string> = {}) => {
    const run = spawnSync(process.execPath, [join(dir, file)], { cwd: dir, env: { ...process.env, NODE_OPTIONS: '', PATCHSTACK_PROBES: undefined, PATCHSTACK_MODE: 'block', ...env }, encoding: 'utf8', timeout: 120_000 });
    const out = `${run.stdout}${run.stderr}`;
    const line = out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
    if (!line) throw new Error(out);
    return { out, status: run.status, signal: run.signal, report: JSON.parse(line) as { ids: string[]; blocked: boolean | null; preloaded: number | null; unprobed: number | null } };
  };
  const cache = () => join(modules, '.cache', 'patchstack-probes', 'rule-packages.json');
  const rules = (probes: object[]) => writeFileSync(join(dir, 'patchstack', 'rules.json'), JSON.stringify({ firewall: [], probes }));
  const clean = () => {
    rmSync(join(modules, '.cache'), { recursive: true, force: true });
    rmSync(join(dir, 'patchstack', 'rules.json'), { force: true });
  };

  it('a package outside the advisories gets probes once the rules the guard holds target it, and the rule blocks', () => {
    clean();
    try {
      expect(start('plain.cjs').report).toMatchObject({ blocked: false });
      expect(start('plain.cjs').report.ids).not.toContain('plain-lib@1.0.0');
      rules([RULE]);
      const { out, report } = start('plain.cjs');
      expect(report.ids).toContain('plain-lib@1.0.0');
      expect(report.blocked).toBe(true);
      expect(report.unprobed).toBe(0);
      expect(out).toMatch(/probe self-test: working/);
    } finally {
      clean();
    }
  }, 120_000);

  it('a rule for a package that loaded without probes: partial, counted, named, and probed from the next start', () => {
    clean();
    try {
      const { out, report } = start('later.cjs');
      expect(report.ids).not.toContain('plain-lib@1.0.0');
      expect(report.unprobed).toBe(1);
      expect(out).toMatch(/\[patchstack\] probes: probe rules target 1 package loaded without probes \(plain-lib\)/);
      // It promises the next start only where a package loads after the guard: a static import of an ES
      // module entry loads before it, every start.
      expect(out).toMatch(/from the next start they get probes where they load after the guard; for one loaded before it \(a static import of an ES module entry\), run `npx @patchstack\/connect probes instrument` after install/);
      expect(out).toMatch(/\[patchstack\] probe self-test: partial \(/);
      // Loaded after the hooks went in: not one of the packages loaded before the guard.
      expect(report.preloaded).toBe(0);
      expect(JSON.parse(readFileSync(cache(), 'utf8'))).toEqual(['plain-lib']);
      // The next start instruments it from the beginning, with no rule held.
      const next = start('plain.cjs');
      expect(next.report.ids).toContain('plain-lib@1.0.0');
    } finally {
      clean();
    }
  }, 120_000);

  it('never a package the excludes leave out, Connect\'s compiler or the app\'s own exclude', () => {
    clean();
    try {
      rules([RULE, { ...RULE, id: 'ts', probe: { package: 'typescript', function: 'createSourceFile' } }]);
      const { report } = start('excluded.cjs', { PATCHSTACK_PROBES_EXCLUDE: 'plain-lib' });
      expect(report.ids.filter((id) => /^(typescript|plain-lib)@/.test(id))).toEqual([]);
    } finally {
      clean();
    }
  }, 120_000);

  it('an ES module package a held rule targets gets probes, on Node 22 through the off-thread loader too', () => {
    clean();
    try {
      rules([{ ...RULE, id: 'esm', probe: { package: 'esm-rule', function: 'parse' } }]);
      expect(start('esm.mjs').report.ids).toContain('esm-rule@1.0.0');
    } finally {
      clean();
    }
  }, 120_000);

  it('an ES module entry\'s static import of a CommonJS package a held rule targets: probed, and never named as loaded without', () => {
    clean();
    try {
      rules([RULE]);
      const { out, report } = start('static.mjs');
      expect(report.ids).toContain('plain-lib@1.0.0');
      expect(report.blocked).toBe(true);
      expect(report.unprobed).toBe(0);
      expect(out).not.toMatch(/loaded without probes/);
      expect(out).toMatch(/probe self-test: working/);
    } finally {
      clean();
    }
  }, 120_000);

  it.skipIf(Number(process.versions.node.split('.')[0]) < 24)('counts an ES module package that loaded before its rule arrived (Node 24, where the hooks run in this thread)', () => {
    clean();
    try {
      const { out, report } = start('esm-later.mjs');
      expect(report.ids).not.toContain('esm-rule@1.0.0');
      expect(report.unprobed).toBe(1);
      expect(out).toMatch(/probe rules target 1 package loaded without probes \(esm-rule\)/);
    } finally {
      clean();
    }
  }, 120_000);

  it.skipIf(Number(process.versions.node.split('.')[0]) >= 24)('a rule that arrives after the start reaches the off-thread loader (Node before 24)', () => {
    clean();
    try {
      const { report, status, signal } = start('esm-after.mjs');
      expect(report.ids).toContain('esm-rule@1.0.0');
      // Ended by itself: the port to the loader holds nothing open.
      expect(signal).toBeNull();
      expect(status).toBe(0);
    } finally {
      clean();
    }
  }, 120_000);

  it('merges the list with what another process wrote', () => {
    clean();
    try {
      rules([RULE]);
      mkdirSync(join(modules, '.cache', 'patchstack-probes'), { recursive: true });
      writeFileSync(cache(), JSON.stringify(['from-another-app']));
      start('plain.cjs');
      expect(JSON.parse(readFileSync(cache(), 'utf8'))).toEqual(['from-another-app', 'plain-lib']);
    } finally {
      clean();
    }
  }, 120_000);

  it('keeps the list: not rewritten when nothing new, and a corrupt one is replaced', () => {
    clean();
    try {
      mkdirSync(join(modules, '.cache', 'patchstack-probes'), { recursive: true });
      writeFileSync(cache(), JSON.stringify(['plain-lib']));
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(cache(), old, old);
      rules([RULE]);
      expect(start('plain.cjs').report.ids).toContain('plain-lib@1.0.0');
      expect(statSync(cache()).mtimeMs).toBeLessThan(Date.now() - 60_000);
      writeFileSync(cache(), '{ not json');
      const { report } = start('plain.cjs');
      expect(report.ids).toContain('plain-lib@1.0.0');
      expect(report.blocked).toBe(true);
      expect(JSON.parse(readFileSync(cache(), 'utf8'))).toEqual(['plain-lib']);
    } finally {
      clean();
    }
  }, 120_000);

  it('an ES module entry\'s CommonJS import gets probes, and a nested copy of the same name is another package', () => {
    const { out, report } = start('dup.mjs', { PATCHSTACK_PROBES_INCLUDE: 'dup-lib,other' });
    expect(report.ids).toEqual(expect.arrayContaining(['dup-lib@1.0.0', 'dup-lib@2.0.0', 'other@1.0.0']));
    expect(report.preloaded).toBe(0);
    expect(out).toMatch(/probe self-test: working/);
    const late = start('dup-late.cjs', { PATCHSTACK_PROBES_INCLUDE: 'dup-lib,other' });
    expect(late.report.ids).toContain('dup-lib@2.0.0');
    expect(late.report.ids).not.toContain('dup-lib@1.0.0');
    expect(late.report.preloaded).toBe(1);
    expect(late.out).toMatch(/probes: 1 package loaded before the guard \(dup-lib\) has no probes/);
    expect(late.out).toMatch(/probe self-test: partial \(/);
  }, 120_000);
});

describe('the probe coverage header', () => {
  it('carries unprobed_rule_pkgs once the guard counted them', () => {
    const key = Symbol.for('@patchstack/connect.unprobedRulePackages');
    Object.defineProperty(globalThis, key, { value: 1, configurable: true });
    try {
      expect(probeCoverage()).toContain(';unprobed_rule_pkgs=1');
    } finally {
      delete (globalThis as Record<symbol, unknown>)[key];
    }
  });
});
