import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { probeWiringDirs, removeInstrumentStep, unwireProbes } from '../../src/protect/install/probes.js';
import { workspacePackageDirs } from '../../src/protect/install/workspaces.js';
import type { AdvisoryList } from '../../src/probes/advisory-list.js';
import { onDiskOriginal, recordedProbeSettings } from '../../src/probes/disk.js';
import { appProbeSettings, appsWithoutAdvisories, instrumentingApps, instrumentsOwn, reconcileAfterRemoval, reconcileTargets, stepFlags, stepSettings } from '../../src/probes/workspace.js';

// A workspace whose root node_modules serves every application, built and changed in every order: after
// each step, every application that still runs `probes instrument` has each file it needs instrumented at
// least at the tier its own build alone gives it, and what a build bundles is the originals.

const LIB = 'exports.parse = function parse(s) { return String(s).split("&"); };\n';
const FILES = ['next/dist/server/base-server.js', 'express/index.js', 'qs/index.js', 'cookie/index.js', 'web-lib/index.js', 'api-lib/index.js', 'root-lib/index.js', 'shared-lib/index.js', 'site-lib/index.js'];
const EXPRESS = 'patchstack-connect probes restore --best-effort && node build.js && patchstack-connect probes instrument --include "*,profile:advisories,profile:express" --best-effort';
const NEXT = 'patchstack-connect probes restore --best-effort && next build && patchstack-connect probes instrument --include "profile:advisories,profile:nextjs,profile:next-externals" --best-effort';
// A browser-only package: the originals before its bundler, what the others need after it.
const SITE = 'patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --siblings --best-effort';

type Kind = 'express' | 'next' | 'browser';
type RootKind = 'none' | 'express' | 'next';
interface App {
  /** Folder relative to the workspace root ('.' for the root's own application). */
  at: string;
  kind: Kind;
  deps: string[];
}

const MEMBERS: App[] = [
  { at: 'apps/api', kind: 'express', deps: ['express', 'qs', 'api-lib', 'shared-lib'] },
  { at: 'apps/web', kind: 'next', deps: ['next', 'web-lib', 'shared-lib', 'cookie'] },
  { at: 'apps/site', kind: 'browser', deps: ['site-lib', 'shared-lib'] },
];
const ROOTS: Record<'express' | 'next', App> = {
  express: { at: '.', kind: 'express', deps: ['express', 'qs', 'root-lib', 'shared-lib'] },
  next: { at: '.', kind: 'next', deps: ['next', 'root-lib', 'cookie'] },
};
const script = (kind: Kind) => (kind === 'express' ? EXPRESS : kind === 'next' ? NEXT : SITE);
// What the API's advisory lookup adds for each application, where it answers: its own library at the
// full tier with return probes.
const API: Record<string, AdvisoryList> = {
  '.': { source: 'api', packages: ['root-lib'], returnProbes: ['root-lib'] },
  'apps/api': { source: 'api', packages: ['api-lib'], returnProbes: ['api-lib'] },
  'apps/web': { source: 'api', packages: ['web-lib'], returnProbes: ['web-lib'] },
  'apps/site': { source: 'api', packages: ['site-lib'], returnProbes: ['site-lib'] },
};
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
  // The lockfile an advisory list is looked up for.
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ name: 'root', lockfileVersion: 3, packages: {} }));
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
 * `bundle`. With `api`, its step's advisory lookup gives the API's list for it.
 */
function build(dir: string, at: string, bundle: () => void, api = false): void {
  const app = join(dir, at);
  const scripts = (JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
  for (const part of (scripts.build ?? '').split('&&').map((p) => p.trim())) {
    if (/probes restore/.test(part)) {
      expect(reconcileTargets(app, { restore: true, instrument: false }).errors).toEqual([]);
    } else if (/probes instrument --siblings/.test(part)) {
      // What the others need, never this package's own: no list looked up for it.
      const lookups = api ? new Map(appsWithoutAdvisories(app, app).map((other) => [other, API[relative(dir, other) || '.']!])) : undefined;
      const exclude = stepSettings(app, part).exclude;
      const done = reconcileTargets(app, { ...(exclude ? { exclude } : {}), ...(lookups ? { lookups } : {}) });
      expect(done.errors).toEqual([]);
    } else if (instrumentsOwn(part)) {
      // As the command does: this application's list, and one looked up for each other with none recorded.
      const lookups = api ? new Map(appsWithoutAdvisories(app, app).map((other) => [other, API[relative(dir, other) || '.']!])) : undefined;
      const done = reconcileTargets(app, { run: { app, settings: stepSettings(app, part), ...(api ? { advisoryList: API[at]! } : {}) }, ...(lookups ? { lookups } : {}) });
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
function aloneTiers(root: RootKind, at: string, api: boolean): Record<string, Tier> {
  const key = `${root} ${at} ${api}`;
  let found = alone.get(key);
  if (!found) {
    const dir = workspace(root, [at]);
    build(dir, at, () => {}, api);
    found = tiers(dir);
    alone.set(key, found);
  }
  return found;
}

const appAt = (root: RootKind, at: string) => appsOf(root).find((app) => app.at === at)!;
const servers = (root: RootKind, list: readonly string[]) => list.filter((at) => appAt(root, at).kind !== 'browser');
const packageOf = (rel: string) => rel.split('/')[0]!;

/**
 * Every application in `wired` has every file its own build instruments, at least at that tier. Patch sites
 * excepted in a package a wired Next.js application uses too: its bundles read that file, and it keeps the
 * two tiers Next.js needs.
 */
function expectKept(dir: string, root: RootKind, wired: readonly string[], when: string, api: boolean): void {
  const now = tiers(dir);
  const nextUses = new Set(wired.map((at) => appAt(root, at)).filter((app) => app.kind === 'next').flatMap((app) => app.deps));
  for (const at of wired) {
    for (const [rel, tier] of Object.entries(aloneTiers(root, at, api))) {
      if (tier === null) continue;
      const got = now[rel];
      expect(got, `${when}: ${at} needs ${rel} instrumented`).not.toBeNull();
      if (tier.patch && !nextUses.has(packageOf(rel))) expect(got!.patch, `${when}: ${at} needs patch sites in ${rel}`).toBe(true);
      if (tier.ret) expect(got!.ret, `${when}: ${at} needs return probes in ${rel}`).toBe(true);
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
  it('reads a step as the command does, and finds every application that runs it, the root\'s own among them', () => {
    expect(stepFlags('patchstack-connect probes instrument --include "*,profile:express" --exclude=a,b --return-probes --best-effort')).toEqual(
      new Map<string, string | true>([['include', '*,profile:express'], ['exclude', 'a,b'], ['return-probes', true], ['best-effort', true]]),
    );
    const dir = workspace('express', ['.', 'apps/web']);
    expect(instrumentingApps(dir).map((app) => relative(dir, app) || '.')).toEqual(['.', 'apps/web']);
    expect(stepSettings(join(dir, 'apps/web'), 'patchstack-connect probes instrument --include "profile:advisories,profile:nextjs,profile:unknown-later" --best-effort')).toEqual({
      include: ['profile:advisories', 'profile:nextjs'],
    });
    expect(stepSettings(dir, 'patchstack-connect probes instrument --all --no-return-probes --patch-sites qs')).toEqual({ include: '*', returnProbes: false, patchSites: ['qs'] });
  });

  // Every root (none, Express, Next) with an Express, a Next.js and a browser-only workspace package, with
  // the API's advisory tier and without: each application's build in every order; each removed
  // (`protect --remove-probes`); each server's step taken out by the installer as obsolete; and the
  // browser-only package's dev server after every build.
  const cases: Array<{ root: RootKind; api: boolean; op: string; apps: string[] }> = [];
  for (const root of ['none', 'express', 'next'] as const) {
    for (const api of [false, true]) {
      const apps = appsOf(root).map((app) => app.at);
      for (const order of permutations(apps)) cases.push({ root, api, op: `build ${order.join(' > ')}`, apps: order });
      for (const at of apps) cases.push({ root, api, op: `remove ${at}`, apps: [at] });
      for (const at of servers(root, apps)) cases.push({ root, api, op: `cleanup ${at}`, apps: [at] });
      cases.push({ root, api, op: 'dev apps/site', apps: ['apps/site'] });
    }
  }

  it.each(cases)('root $root, API tier $api: $op', ({ root, api, op, apps }) => {
    const all = appsOf(root).map((app) => app.at);
    const dir = workspace(root, all);
    if (op.startsWith('build')) {
      for (const at of apps) {
        build(dir, at, originals(dir, `bundle of ${at}`), api);
        expectKept(dir, root, servers(root, all), `after ${at}`, api);
        expect(tiers(dir)['site-lib/index.js'], `after ${at}: the browser-only package's own dependency`).toBeNull();
      }
      return;
    }
    for (const at of all) build(dir, at, () => {}, api);
    if (op.startsWith('dev')) {
      // The browser-only package's dev server reads the original of every file it serves (as its
      // originals plugin does), and the servers keep theirs instrumented.
      for (const rel of FILES) {
        const file = join(dir, 'node_modules', ...rel.split('/'));
        expect(onDiskOriginal(file) ?? readFileSync(file, 'utf8'), `dev reads ${rel}`).toBe(LIB);
      }
      expectKept(dir, root, servers(root, all), 'during dev', api);
      return;
    }
    const [gone] = apps;
    if (op.startsWith('remove')) {
      // `protect --remove-probes` in that application: its step out, its files back, the others' kept.
      unwireProbes(join(dir, gone!));
      const removed = reconcileAfterRemoval(probeWiringDirs(join(dir, gone!)));
      expect(removed.errors).toEqual([]);
      expect(removed.failed).toEqual([]);
    } else {
      // The installer finds the step obsolete (the package no longer has a server) and takes it out.
      expect(removeInstrumentStep(join(dir, gone!))).toEqual(['package.json']);
    }
    // At the root, removal takes out every package's step too.
    const left = servers(root, gone === '.' && op.startsWith('remove') ? [] : all.filter((at) => at !== gone));
    expectKept(dir, root, left, `after ${op}`, api);
    // What only the removed application needed is back to its original: neither instrumented for another
    // nor one of another's dependencies (which a remaining `*` include reads as the default set).
    const needed = new Set(left.flatMap((at) => Object.entries(aloneTiers(root, at, api)).filter(([, t]) => t !== null).map(([rel]) => rel)));
    for (const rel of FILES) if (left.some((at) => appAt(root, at).deps.includes(packageOf(rel)))) needed.add(rel);
    for (const [rel, tier] of Object.entries(tiers(dir))) if (!needed.has(rel)) expect(tier, `${rel} after ${op}`).toBeNull();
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
      const members = MEMBERS.map((app) => app.at).sort();
      expect(workspacePackageDirs(dir).map((d) => relative(dir, d)).sort()).toEqual(members);
      expect(probeWiringDirs(dir).map((d) => relative(dir, d) || '.').sort()).toEqual(['.', ...members]);
      // Of them, those whose own build runs the step.
      expect(instrumentingApps(dir).map((d) => relative(dir, d) || '.').sort()).toEqual(['apps/api', 'apps/web']);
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
        expectKept(dir, 'none', ['apps/web'], 'after removing apps/api');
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
    const kept = MEMBERS.map((app) => app.at).filter((at) => at !== 'apps/web').sort();
    expect(workspacePackageDirs(dir).map((d) => relative(dir, d)).sort()).toEqual(kept);
    expect(probeWiringDirs(dir).map((d) => relative(dir, d) || '.').sort()).toEqual(['.', ...kept]);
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

  it('keeps Next.js tiers in what it shares with an --all application, and patch sites everywhere in the rest', () => {
    const ALL = 'patchstack-connect probes instrument --all --best-effort';
    for (const order of [['apps/api', 'apps/web'], ['apps/web', 'apps/api']]) {
      const dir = workspace('none', ['apps/web']);
      const api = JSON.parse(readFileSync(join(dir, 'apps/api/package.json'), 'utf8'));
      api.scripts = { build: `node build.js && ${ALL}` };
      writeFileSync(join(dir, 'apps/api/package.json'), JSON.stringify(api));
      for (const at of order) build(dir, at, () => {});
      const now = tiers(dir);
      // Every package for --all, the framework's own files among them.
      for (const rel of FILES) expect(now[rel], `${order.join(' > ')}: ${rel}`).not.toBeNull();
      // What Next.js shares with it keeps the two tiers; what only the --all application uses gets patch sites everywhere.
      expect(now['shared-lib/index.js']!.patch, 'shared-lib').toBe(false);
      for (const rel of ['express/index.js', 'api-lib/index.js']) expect(now[rel]!.patch, rel).toBe(true);
    }
  });

  it("works on the node_modules of a workspace library the applications need, for each of them", () => {
    const PRIVATE = 'packages/lib/node_modules/qs/index.js';
    const dir = workspace('none', ['apps/api', 'apps/web']);
    declarePackages(dir);
    // A library both applications need, keeping its own copy of qs (another version than the root's).
    const lib = join(dir, 'packages', 'lib');
    mkdirSync(join(lib, 'node_modules', 'qs'), { recursive: true });
    writeFileSync(join(lib, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', dependencies: { qs: '1' } }));
    writeFileSync(join(lib, 'index.js'), LIB);
    writeFileSync(join(lib, 'node_modules', 'qs', 'package.json'), JSON.stringify({ name: 'qs', version: '1.0.0' }));
    writeFileSync(join(dir, PRIVATE), LIB);
    symlinkSync(join('..', 'packages', 'lib'), join(dir, 'node_modules', 'lib'), 'dir');
    for (const at of ['apps/api', 'apps/web']) {
      const pkg = JSON.parse(readFileSync(join(dir, at, 'package.json'), 'utf8'));
      pkg.dependencies.lib = '1.0.0';
      writeFileSync(join(dir, at, 'package.json'), JSON.stringify(pkg));
    }
    const kept = () => readFileSync(join(dir, PRIVATE), 'utf8');
    expect(instrumentingApps(lib).map((d) => relative(dir, d))).toEqual(['apps/api', 'apps/web']);
    // A build puts the originals back first, the library's too, and instruments it after.
    build(dir, 'apps/web', () => expect(kept()).toBe(LIB));
    expect(kept()).toContain('__patchstack_probes');
    build(dir, 'apps/api', () => expect(kept()).toBe(LIB));
    expect(kept()).toContain('__patchstack_probes');
    // One application removed: the other still needs the library's copy.
    unwireProbes(join(dir, 'apps/api'));
    expect(reconcileAfterRemoval(probeWiringDirs(join(dir, 'apps/api'))).errors).toEqual([]);
    expect(kept()).toContain('__patchstack_probes');
    // The last one removed: back to its original, with no journal left in the library.
    unwireProbes(join(dir, 'apps/web'));
    expect(reconcileAfterRemoval(probeWiringDirs(join(dir, 'apps/web'))).errors).toEqual([]);
    expect(kept()).toBe(LIB);
    expect(readdirSync(join(lib, 'node_modules')).filter((name) => name.startsWith('.patchstack-probes') && name !== '.patchstack-probes-apps.json')).toEqual([]);
  });

  // pnpm links a package into the node_modules of the one that depends on it, not the root's: a library
  // two links away from the applications is reached through the one between.
  it('works on the node_modules of a library two links away, for every application that needs it', () => {
    const PRIVATE = 'packages/b/node_modules/qs/index.js';
    const dir = workspace('none', ['apps/api', 'apps/web']);
    declarePackages(dir);
    const lib = (name: string, deps: Record<string, string>) => {
      const at = join(dir, 'packages', name);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies: deps }));
      writeFileSync(join(at, 'index.js'), LIB);
      return at;
    };
    const a = lib('a', { b: '1' });
    const b = lib('b', { qs: '1' });
    mkdirSync(join(b, 'node_modules', 'qs'), { recursive: true });
    writeFileSync(join(b, 'node_modules', 'qs', 'package.json'), JSON.stringify({ name: 'qs', version: '1.0.0' }));
    writeFileSync(join(dir, PRIVATE), LIB);
    symlinkSync(join('..', 'packages', 'a'), join(dir, 'node_modules', 'a'), 'dir');
    mkdirSync(join(a, 'node_modules'), { recursive: true });
    symlinkSync(join('..', '..', 'b'), join(a, 'node_modules', 'b'), 'dir');
    for (const at of ['apps/api', 'apps/web']) {
      const pkg = JSON.parse(readFileSync(join(dir, at, 'package.json'), 'utf8'));
      pkg.dependencies.a = '1.0.0';
      writeFileSync(join(dir, at, 'package.json'), JSON.stringify(pkg));
    }
    const kept = () => readFileSync(join(dir, PRIVATE), 'utf8');
    // Nothing links b into the root's node_modules or an application's: the dependency graph reaches it.
    expect(instrumentingApps(b).map((d) => relative(dir, d))).toEqual(['apps/api', 'apps/web']);
    build(dir, 'apps/web', () => expect(kept()).toBe(LIB));
    build(dir, 'apps/api', () => expect(kept()).toBe(LIB));
    expect(kept()).toContain('__patchstack_probes');
    // The Next.js build's restore puts the library two links away back before it bundles, then instruments it again.
    build(dir, 'apps/web', () => expect(kept()).toBe(LIB));
    expect(kept()).toContain('__patchstack_probes');
    unwireProbes(join(dir, 'apps/web'));
    expect(reconcileAfterRemoval(probeWiringDirs(join(dir, 'apps/web'))).errors).toEqual([]);
    expect(kept()).toContain('__patchstack_probes');
    unwireProbes(join(dir, 'apps/api'));
    expect(reconcileAfterRemoval(probeWiringDirs(join(dir, 'apps/api'))).errors).toEqual([]);
    expect(kept()).toBe(LIB);
  });

  // An application another one depends on, linked into the workspace: its own node_modules serves both.
  describe.each([['apps/api', 'apps/web'], ['apps/web', 'apps/api']])('an application linked as a library by another, built %s then %s', (first, second) => {
    const PRIVATE = 'apps/web/node_modules/web-only/index.js';
    function linked(): string {
      const dir = workspace('none', ['apps/api', 'apps/web']);
      mkdirSync(join(dir, 'apps/web/node_modules/web-only'), { recursive: true });
      writeFileSync(join(dir, 'apps/web/node_modules/web-only/package.json'), JSON.stringify({ name: 'web-only', version: '1.0.0' }));
      writeFileSync(join(dir, PRIVATE), LIB);
      const web = JSON.parse(readFileSync(join(dir, 'apps/web/package.json'), 'utf8'));
      web.dependencies['web-only'] = '1.0.0';
      writeFileSync(join(dir, 'apps/web/package.json'), JSON.stringify(web));
      // The Express application depends on the Next.js one, linked as npm and Yarn link a workspace package.
      const api = JSON.parse(readFileSync(join(dir, 'apps/api/package.json'), 'utf8'));
      api.dependencies.web = '1.0.0';
      writeFileSync(join(dir, 'apps/api/package.json'), JSON.stringify(api));
      symlinkSync(join('..', 'apps', 'web'), join(dir, 'node_modules', 'web'), 'dir');
      return dir;
    }
    const tier = (dir: string): Tier => {
      const code = readFileSync(join(dir, PRIVATE), 'utf8');
      return code === LIB ? null : { patch: /__psf\.p\(/.test(code), ret: /__psv/.test(code) };
    };

    it('instruments the linked application\'s own node_modules for both, and for each after the other is removed', () => {
      const dir = linked();
      expect(instrumentingApps(join(dir, 'apps/web')).map((d) => relative(dir, d))).toEqual(['apps/api', 'apps/web']);
      for (const at of [first, second]) {
        build(dir, at, () => expect(tier(dir), `bundle of ${at}`).toBeNull());
        // Whichever builds, the Express application's default set reaches the Next.js one's own dependency.
        expect(tier(dir), `after ${at}`).not.toBeNull();
      }
      expectKept(dir, 'none', ['apps/api', 'apps/web'], `after ${first} > ${second}`);
      // Removing the Next.js application keeps its folder instrumented for the Express one, now everywhere.
      unwireProbes(join(dir, 'apps/web'));
      expect(reconcileAfterRemoval(probeWiringDirs(join(dir, 'apps/web'))).errors).toEqual([]);
      expect(tier(dir)).toEqual({ patch: true, ret: expect.any(Boolean) });
      expectKept(dir, 'none', ['apps/api'], 'after removing apps/web');
    });

    it('puts the linked application\'s own dependency back when the one that needed it is removed', () => {
      const dir = linked();
      for (const at of [first, second]) build(dir, at, () => {});
      unwireProbes(join(dir, 'apps/api'));
      expect(reconcileAfterRemoval(probeWiringDirs(join(dir, 'apps/api'))).errors).toEqual([]);
      // The Next.js application's own build alone never instruments it.
      expect(tier(dir)).toBeNull();
      expectKept(dir, 'none', ['apps/web'], 'after removing apps/api');
    });
  });

  it('keeps what the API added for an application only while the lockfiles it was looked up for are unchanged', () => {
    const dir = workspace('none', ['apps/api', 'apps/web']);
    const api = join(dir, 'apps', 'api');
    build(dir, 'apps/api', () => {}, true);
    expect(recordedProbeSettings(dir, api)?.advisory).toMatchObject({ packages: ['api-lib'], returnProbes: ['api-lib'] });
    // The other package's build, with no answer from the API for it: the first one's return probes stay.
    build(dir, 'apps/web', () => {});
    expect(tiers(dir)['api-lib/index.js']).toEqual({ patch: true, ret: true });
    // An install changes the lockfile: that answer no longer holds. The next build of another package
    // looks it up for the first as well; where the API gives nothing for it, its tier is left out until a
    // lookup does.
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ name: 'root', lockfileVersion: 3, packages: { 'node_modules/api-lib': { version: '1.0.1' } } }));
    expect(appProbeSettings(dir, api).advisory).toBeUndefined();
    expect(appsWithoutAdvisories(join(dir, 'apps', 'web'), join(dir, 'apps', 'web'))).toEqual([api]);
    build(dir, 'apps/web', () => {});
    expect(tiers(dir)['api-lib/index.js']).toEqual({ patch: true, ret: false });
    build(dir, 'apps/web', () => {}, true);
    expect(tiers(dir)['api-lib/index.js']).toEqual({ patch: true, ret: true });
    build(dir, 'apps/api', () => {}, true);
    expect(tiers(dir)['api-lib/index.js']).toEqual({ patch: true, ret: true });
  });

  it('leaves no journal or record file anywhere but the root node_modules', () => {
    const dir = workspace('none', ['apps/api', 'apps/web', 'apps/site']);
    for (const at of ['apps/api', 'apps/web', 'apps/site']) build(dir, at, () => {});
    expect(readdirSync(join(dir, 'node_modules')).filter((name) => name.startsWith('.patchstack')).sort()).toEqual(['.patchstack-probes', '.patchstack-probes-apps.json']);
  });
});
