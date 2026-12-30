import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { probeWiringDirs, unwireProbes } from '../../src/protect/install/probes.js';
import { workspacePackageDirs } from '../../src/protect/install/workspaces.js';
import type { AdvisoryList } from '../../src/probes/advisory-list.js';
import { instrumentingApps, instrumentsOwn, reconcileAfterRemoval, reconcileTargets } from '../../src/probes/workspace.js';

// A workspace whose root node_modules serves every application, built and changed in every order: after
// each step, every application that still runs `probes instrument` has each of its dependencies
// instrumented (one application alone, at the tiers its own build gives them), and what a build bundles is
// the originals.

const LIB = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
const FILES = ['next/dist/server/base-server.js', 'express/index.js', 'qs/index.js', 'cookie/index.js', 'web-lib/index.js', 'api-lib/index.js', 'root-lib/index.js', 'shared-lib/index.js'];
const EXPRESS = 'patchstack-connect probes restore --best-effort && node build.js && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort';
const NEXT = 'patchstack-connect probes restore --best-effort && next build && patchstack-connect probes instrument --include "profile:advisories,profile:nextjs,profile:next-externals" --best-effort';

type Kind = 'express' | 'next';
type RootKind = 'none' | Kind;
interface App {
  /** Folder relative to the workspace root ('.' for the root's own application). */
  at: string;
  kind: Kind;
  deps: string[];
}

const MEMBERS: App[] = [
  { at: 'apps/api', kind: 'express', deps: ['express', 'qs', 'api-lib', 'shared-lib'] },
  { at: 'apps/web', kind: 'next', deps: ['next', 'web-lib', 'shared-lib', 'cookie'] },
];
const ROOTS: Record<Kind, App> = {
  express: { at: '.', kind: 'express', deps: ['express', 'qs', 'root-lib', 'shared-lib'] },
  next: { at: '.', kind: 'next', deps: ['next', 'root-lib', 'cookie'] },
};
const script = (kind: Kind) => (kind === 'express' ? EXPRESS : NEXT);
const appsOf = (root: RootKind): App[] => [...(root === 'none' ? [] : [ROOTS[root]]), ...MEMBERS];

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A fresh workspace: every package original, and `wired` the applications whose scripts run the step. */
function workspace(root: RootKind, wired: readonly string[], declare: 'package.json' | 'pnpm-workspace.yaml' = 'package.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-reconcile-'));
  scratch.push(dir);
  for (const rel of FILES) {
    const name = rel.split('/')[0]!;
    mkdirSync(join(dir, 'node_modules', ...rel.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    writeFileSync(join(dir, 'node_modules', ...rel.split('/')), LIB);
  }
  const manifest = (app: App | null, extra: Record<string, unknown>) => ({
    ...extra,
    ...(app ? { dependencies: Object.fromEntries(app.deps.map((d) => [d, '1.0.0'])), ...(wired.includes(app.at) ? { scripts: { build: script(app.kind) } } : {}) } : {}),
  });
  const declared = declare === 'package.json' ? { workspaces: ['apps/*'] } : {};
  if (declare === 'pnpm-workspace.yaml') writeFileSync(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest(root === 'none' ? null : ROOTS[root], { name: 'root', private: true, ...declared })));
  for (const app of MEMBERS) {
    mkdirSync(join(dir, app.at), { recursive: true });
    writeFileSync(join(dir, app.at, 'package.json'), JSON.stringify(manifest(app, { name: app.at.split('/')[1] })));
  }
  return dir;
}

/** Each file's tier: null where it is the original, else whether it carries patch sites and return probes. */
type Tier = { patch: boolean; ret: boolean } | null;
function tiers(dir: string): Record<string, Tier> {
  const out: Record<string, Tier> = {};
  for (const rel of FILES) {
    const code = readFileSync(join(dir, 'node_modules', ...rel.split('/')), 'utf8');
    out[rel] = code === LIB ? null : { patch: /__psf\.p\(/.test(code), ret: /__psv/.test(code) };
  }
  return out;
}

/**
 * Run an application's build script as its package manager would: the steps in-process, the bundler as
 * `bundle`. With `advisoryList`, its step's advisory lookup gives that list.
 */
function build(dir: string, at: string, bundle: () => void, advisoryList?: AdvisoryList): void {
  const app = join(dir, at);
  const scripts = (JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
  for (const part of (scripts.build ?? '').split('&&').map((p) => p.trim())) {
    if (/probes restore/.test(part)) {
      expect(reconcileTargets(app, { restore: true, instrument: false }).errors).toEqual([]);
    } else if (instrumentsOwn(part)) {
      const include = /--include "([^"]*)"/.exec(part)?.[1]?.split(',');
      const done = reconcileTargets(app, { run: { app, settings: include ? { include } : {}, ...(advisoryList ? { advisoryList } : {}) } });
      expect(done.errors).toEqual([]);
      for (const one of done.results) expect(one.result?.failed ?? []).toEqual([]);
    } else {
      bundle();
    }
  }
}

/** What a bundler reads: every original. */
const originals = (dir: string, what: string) => () => {
  for (const [rel, tier] of Object.entries(tiers(dir))) expect(tier, `${what}: ${rel}`).toBeNull();
};

// Each application's files and tiers as its own build gives them where it is the only one that runs the step.
const alone = new Map<string, Record<string, Tier>>();
function aloneTiers(root: RootKind, at: string): Record<string, Tier> {
  const key = `${root} ${at}`;
  let found = alone.get(key);
  if (!found) {
    const dir = workspace(root, [at]);
    build(dir, at, () => {});
    found = tiers(dir);
    alone.set(key, found);
  }
  return found;
}

const appAt = (root: RootKind, at: string) => appsOf(root).find((app) => app.at === at)!;
const packageOf = (rel: string) => rel.split('/')[0]!;

/** Frameworks' own files, which a build gets only from its own step's profile: not one of the defaults. */
const FRAMEWORK = new Set(['next']);

/**
 * Every application in `wired` has each of its dependencies instrumented; one wired application alone, after
 * its own build (`exact`), has every file at the tier that build gives it.
 */
function expectKept(dir: string, root: RootKind, wired: readonly string[], when: string, exact = true): void {
  const now = tiers(dir);
  if (wired.length === 1 && exact) {
    expect(now, `${when}: ${wired[0]} alone`).toEqual(aloneTiers(root, wired[0]!));
    return;
  }
  for (const at of wired) {
    for (const rel of FILES) {
      if (!appAt(root, at).deps.includes(packageOf(rel)) || FRAMEWORK.has(packageOf(rel))) continue;
      expect(now[rel], `${when}: ${at} needs ${rel} instrumented`).not.toBeNull();
    }
  }
}

/** Declare `packages/*` as workspace packages too, for the libraries a test adds there. */
function declarePackages(dir: string): void {
  const root = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  root.workspaces = ['apps/*', 'packages/*'];
  writeFileSync(join(dir, 'package.json'), JSON.stringify(root));
}

function permutations<T>(list: readonly T[]): T[][] {
  if (list.length <= 1) return [[...list]];
  return list.flatMap((one, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [one, ...rest]));
}

describe('one reconcile for a shared node_modules', () => {
  it('finds every application that runs the step, the root\'s own among them', () => {
    const dir = workspace('express', ['.', 'apps/web']);
    expect(instrumentingApps(dir).map((app) => relative(dir, app) || '.')).toEqual(['.', 'apps/web']);
  });

  it('instruments with the run\'s own settings where every application runs the same step', () => {
    const dir = workspace('none', []);
    for (const at of ['apps/api', 'apps/web']) {
      const pkg = JSON.parse(readFileSync(join(dir, at, 'package.json'), 'utf8'));
      pkg.scripts = { build: NEXT };
      writeFileSync(join(dir, at, 'package.json'), JSON.stringify(pkg));
    }
    build(dir, 'apps/web', () => {});
    // The Next.js profile's own files, which only the step's include asks for; not a package it leaves out.
    expect(tiers(dir)['next/dist/server/base-server.js']).not.toBeNull();
    expect(tiers(dir)['web-lib/index.js']).toBeNull();
  });

  it('instruments with the project\'s defaults where the applications\' steps differ', () => {
    const dir = workspace('none', ['apps/api', 'apps/web']);
    build(dir, 'apps/web', () => {});
    // Every dependency of both, framework internals left out as the defaults do.
    expect(tiers(dir)['web-lib/index.js']).not.toBeNull();
    expect(tiers(dir)['api-lib/index.js']).not.toBeNull();
    expect(tiers(dir)['next/dist/server/base-server.js']).toBeNull();
  });

  // Every root (none, Express, Next) with an Express and a Next.js workspace package; each application's
  // build in every order, then each one removed.
  const cases: Array<{ root: RootKind; op: string; apps: string[] }> = [];
  for (const root of ['none', 'express', 'next'] as const) {
    const apps = appsOf(root).map((app) => app.at);
    for (const order of permutations(apps)) cases.push({ root, op: `build ${order.join(' > ')}`, apps: order });
    for (const at of apps) cases.push({ root, op: `remove ${at}`, apps: [at] });
  }

  it.each(cases)('root $root: $op', ({ root, op, apps }) => {
    const all = appsOf(root).map((app) => app.at);
    const dir = workspace(root, all);
    if (op.startsWith('build')) {
      for (const at of apps) {
        build(dir, at, originals(dir, `bundle of ${at}`));
        expectKept(dir, root, all, `after ${at}`);
      }
      return;
    }
    const [gone] = apps;
    for (const at of all) build(dir, at, () => {});
    // `protect --remove-probes` in that application: its step out, its files back, the others' kept.
    unwireProbes(join(dir, gone!));
    const removed = reconcileAfterRemoval(probeWiringDirs(join(dir, gone!)));
    expect(removed.errors).toEqual([]);
    expect(removed.failed).toEqual([]);
    // At the root it takes out every package's step too.
    const left = gone === '.' ? [] : all.filter((at) => at !== gone);
    expectKept(dir, root, left, `after removing ${gone}`, false);
    // What only the removed application needed is back to its original: neither instrumented for another
    // nor one of another's dependencies (which a remaining `*` include reads as the default set).
    const needed = new Set(left.flatMap((at) => Object.entries(aloneTiers(root, at)).filter(([, t]) => t !== null).map(([rel]) => rel)));
    for (const rel of FILES) if (left.some((at) => appAt(root, at).deps.includes(packageOf(rel)))) needed.add(rel);
    for (const [rel, tier] of Object.entries(tiers(dir))) if (!needed.has(rel)) expect(tier, `${rel} after removing ${gone}`).toBeNull();
  });

  // A workspace only pnpm-workspace.yaml declares: wiring, the reconcile, removal and cleanup read the same
  // members, with dependencies hoisted to the root and with one kept in a member's own node_modules.
  describe.each(['hoisted', 'member-local'] as const)('a workspace only pnpm-workspace.yaml declares, dependencies %s', (where) => {
    const LOCAL = 'apps/api/node_modules/api-only/index.js';
    function pnpmWorkspace(): string {
      const dir = workspace('none', ['apps/api', 'apps/web'], 'pnpm-workspace.yaml');
      if (where === 'member-local') {
        mkdirSync(join(dir, 'apps/api/node_modules/api-only'), { recursive: true });
        writeFileSync(join(dir, 'apps/api/node_modules/api-only/package.json'), JSON.stringify({ name: 'api-only', version: '1.0.0' }));
        writeFileSync(join(dir, LOCAL), LIB);
        const pkg = JSON.parse(readFileSync(join(dir, 'apps/api/package.json'), 'utf8'));
        pkg.dependencies['api-only'] = '1.0.0';
        writeFileSync(join(dir, 'apps/api/package.json'), JSON.stringify(pkg));
      }
      return dir;
    }
    const local = (dir: string) => (where === 'member-local' ? readFileSync(join(dir, LOCAL), 'utf8') : LIB);

    it('sees the same members everywhere', () => {
      const dir = pnpmWorkspace();
      const members = ['apps/api', 'apps/web'];
      expect(workspacePackageDirs(dir).map((d) => relative(dir, d)).sort()).toEqual(members);
      expect(probeWiringDirs(dir).map((d) => relative(dir, d) || '.').sort()).toEqual(['.', ...members]);
      expect(instrumentingApps(dir).map((d) => relative(dir, d) || '.').sort()).toEqual(members);
    });

    it('builds both in either order, then removes one and then the rest', () => {
      for (const order of [['apps/api', 'apps/web'], ['apps/web', 'apps/api']]) {
        const dir = pnpmWorkspace();
        for (const at of order) build(dir, at, () => {});
        expectKept(dir, 'none', order, `after ${order.join(' > ')}`);
        if (where === 'member-local') expect(local(dir)).not.toBe(LIB);
        // One member removed: its own dependency back, the other's kept.
        unwireProbes(join(dir, 'apps/api'));
        expect(reconcileAfterRemoval(probeWiringDirs(join(dir, 'apps/api'))).errors).toEqual([]);
        expectKept(dir, 'none', ['apps/web'], 'after removing apps/api', false);
        expect(local(dir)).toBe(LIB);
        // Removal at the root reaches every member the yaml lists: every step out, every file back.
        unwireProbes(dir);
        expect(reconcileAfterRemoval(probeWiringDirs(dir)).errors).toEqual([]);
        for (const at of ['apps/api', 'apps/web']) expect(readFileSync(join(dir, at, 'package.json'), 'utf8')).not.toMatch(/probes instrument/);
        for (const [rel, tier] of Object.entries(tiers(dir))) expect(tier, rel).toBeNull();
      }
    });
  });

  it('leaves out of wiring, the reconcile and removal a package a pnpm negation excludes', () => {
    const dir = workspace('none', ['apps/api', 'apps/web'], 'pnpm-workspace.yaml');
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n  - '!apps/web'\n");
    expect(workspacePackageDirs(dir).map((d) => relative(dir, d))).toEqual(['apps/api']);
    expect(probeWiringDirs(dir).map((d) => relative(dir, d) || '.').sort()).toEqual(['.', 'apps/api']);
    expect(instrumentingApps(dir).map((d) => relative(dir, d))).toEqual(['apps/api']);
    // The excluded package is no member: its own step leaves the root's files alone, and so does the
    // reconcile of the members.
    build(dir, 'apps/api', () => {});
    expect(tiers(dir)['web-lib/index.js']).toBeNull();
    expect(tiers(dir)['api-lib/index.js']).not.toBeNull();
    // Removal at the root takes out the members' steps, not the excluded package's.
    unwireProbes(dir);
    expect(reconcileAfterRemoval(probeWiringDirs(dir)).errors).toEqual([]);
    expect(readFileSync(join(dir, 'apps/api/package.json'), 'utf8')).not.toMatch(/probes instrument/);
    expect(readFileSync(join(dir, 'apps/web/package.json'), 'utf8')).toMatch(/probes instrument/);
    for (const [rel, tier] of Object.entries(tiers(dir))) expect(tier, rel).toBeNull();
  });

  // A workspace library that keeps its own copy of a dependency: the build of an application that needs
  // it instruments that copy too.
  it('works on the node_modules of a workspace library the building application needs', () => {
    const PRIVATE = 'packages/lib/node_modules/qs/index.js';
    const dir = workspace('none', ['apps/api']);
    declarePackages(dir);
    const lib = join(dir, 'packages', 'lib');
    mkdirSync(join(lib, 'node_modules', 'qs'), { recursive: true });
    writeFileSync(join(lib, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', dependencies: { qs: '1' } }));
    writeFileSync(join(lib, 'index.js'), LIB);
    writeFileSync(join(lib, 'node_modules', 'qs', 'package.json'), JSON.stringify({ name: 'qs', version: '1.0.0' }));
    writeFileSync(join(dir, PRIVATE), LIB);
    symlinkSync(join('..', 'packages', 'lib'), join(dir, 'node_modules', 'lib'), 'dir');
    const pkg = JSON.parse(readFileSync(join(dir, 'apps/api/package.json'), 'utf8'));
    pkg.dependencies.lib = '1.0.0';
    writeFileSync(join(dir, 'apps/api/package.json'), JSON.stringify(pkg));
    const kept = () => readFileSync(join(dir, PRIVATE), 'utf8');
    // A build puts the originals back first, the library's too, and instruments it after.
    build(dir, 'apps/api', () => expect(kept()).toBe(LIB));
    expect(kept()).toContain('__patchstack_probes');
    unwireProbes(join(dir, 'apps/api'));
    expect(reconcileAfterRemoval(probeWiringDirs(join(dir, 'apps/api'))).errors).toEqual([]);
    expect(kept()).toBe(LIB);
    expect(readdirSync(join(lib, 'node_modules')).filter((name) => name.startsWith('.patchstack-probes'))).toEqual([]);
  });

  it("gives the building application's advisory list its tier in the shared node_modules", () => {
    const dir = workspace('none', ['apps/api', 'apps/web']);
    build(dir, 'apps/web', () => {}, { source: 'api', packages: ['api-lib'], returnProbes: ['api-lib'] });
    expect(tiers(dir)['api-lib/index.js']).toEqual({ patch: true, ret: true });
  });

  it('leaves no journal anywhere but the root node_modules', () => {
    const dir = workspace('none', ['apps/api', 'apps/web']);
    for (const at of ['apps/api', 'apps/web']) build(dir, at, () => {});
    expect(readdirSync(join(dir, 'node_modules')).filter((name) => name.startsWith('.patchstack')).sort()).toEqual(['.patchstack-probes']);
  });
});
