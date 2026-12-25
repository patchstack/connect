import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { lockfileDigest } from '../../src/probes/locked-packages.js';
import { appsWithoutAdvisories, instrumentingApps, lookupForApps, reconcileTargets, reconcileWorkspace, workspaceContext } from '../../src/probes/workspace.js';
import type { AdvisoryList } from '../../src/probes/advisory-list.js';
import { scratchDir } from './helpers.js';

// Every file a command reads, counted by name: what the workspace code reads goes through node:fs.
const reads = new Map<string, number>();
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((file: unknown, ...rest: unknown[]) => {
    const name = String(file);
    reads.set(name, (reads.get(name) ?? 0) + 1);
    return (actual.readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

const STEP = 'patchstack-connect probes instrument --include "*,profile:advisories" --best-effort';

/** A workspace root with a lockfile and `n` packages that instrument, each with a recorded lookup. */
function workspace(n: number): { dir: string; apps: string[]; remove: () => void } {
  const { dir, remove } = scratchDir('workspace-reads');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ name: 'root', lockfileVersion: 3, packages: { '': { name: 'root' } } }));
  mkdirSync(join(dir, 'node_modules', 'lib'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'lib', 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'index.js' }));
  writeFileSync(join(dir, 'node_modules', 'lib', 'index.js'), 'exports.parse = function parse(s) { return String(s).split("&"); };\n');
  const apps: string[] = [];
  const lockfile = lockfileDigest(dir)!;
  const record: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) {
    const app = join(dir, 'apps', `a${i}`);
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: `a${i}`, version: '1.0.0', dependencies: { lib: '1.0.0' }, scripts: { build: STEP } }));
    apps.push(app);
    // Half recorded a lookup that found something, half one that found nothing and still holds.
    record[`apps/a${i}`] = {
      step: STEP,
      settings: { include: ['*', 'profile:advisories'] },
      advisory: i % 2 === 0 ? { lockfile, packages: ['lib'], returnProbes: [] } : { lockfile, packages: [], returnProbes: [], expires: Date.now() + 60_000 },
    };
  }
  writeFileSync(join(dir, 'node_modules', '.patchstack-probes-apps.json'), JSON.stringify({ version: 2, apps: record }));
  return { dir, apps, remove };
}

/** What one build of the first package reads: its lookups' discovery, then the reconcile of the root. */
function oneBuild(n: number): { total: number; record: number; lockfile: number; apps: number; without: string[] } {
  const { dir, apps, remove } = workspace(n);
  try {
    reads.clear();
    const context = workspaceContext();
    const without = appsWithoutAdvisories(apps[0]!, apps[0]!, process.env, context);
    const done = reconcileWorkspace(dir, { run: { app: apps[0]!, settings: { include: ['*', 'profile:advisories'] } }, context, dryRun: true });
    const count = (suffix: string) => [...reads].filter(([name]) => name.endsWith(suffix)).reduce((sum, [, k]) => sum + k, 0);
    return { total: [...reads.values()].reduce((a, b) => a + b, 0), record: count('.patchstack-probes-apps.json'), lockfile: count('package-lock.json'), apps: done.apps.length, without };
  } finally {
    remove();
  }
}

describe('what one command reads in a workspace', () => {
  it('reads each record and lockfile once, and every other file a number of times that grows with the packages, not their square', () => {
    const small = oneBuild(10);
    const large = oneBuild(100);
    expect(small.apps).toBe(10);
    expect(large.apps).toBe(100);
    // Every recorded lookup holds, the one that found nothing too: nothing to look up again.
    expect(large.without).toEqual([]);
    for (const one of [small, large]) {
      expect(one.record).toBe(1);
      expect(one.lockfile).toBe(1);
    }
    // Ten times the packages, about ten times the reads (a hundred times, where each package read the others').
    expect(large.total).toBeLessThanOrEqual(small.total * 12);
  });

  it('resolves each application\'s dependencies once where they share linked libraries, and reads linearly', () => {
    // `n` applications, each needing its own library and a shared one, every library keeping its own
    // node_modules: one build's discovery and reconcile, and a lookup of every library's applications.
    const linked = (n: number) => {
      const { dir, remove } = scratchDir('workspace-reads-linked');
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*', 'libs/*'] }));
      mkdirSync(join(dir, 'node_modules'), { recursive: true });
      const lib = (name: string) => {
        const at = join(dir, 'libs', name);
        mkdirSync(join(at, 'node_modules', `${name}-dep`), { recursive: true });
        writeFileSync(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0', dependencies: { [`${name}-dep`]: '1' } }));
        writeFileSync(join(at, 'node_modules', `${name}-dep`, 'package.json'), JSON.stringify({ name: `${name}-dep`, version: '1.0.0' }));
        fs.symlinkSync(join('..', 'libs', name), join(dir, 'node_modules', name), 'dir');
        return at;
      };
      const shared = lib('shared');
      const apps: string[] = [];
      const libs: string[] = [shared];
      for (let i = 0; i < n; i++) {
        libs.push(lib(`l${i}`));
        const app = join(dir, 'apps', `a${i}`);
        mkdirSync(app, { recursive: true });
        writeFileSync(join(app, 'package.json'), JSON.stringify({ name: `a${i}`, version: '1.0.0', dependencies: { shared: '1', [`l${i}`]: '1' }, scripts: { build: STEP } }));
        apps.push(app);
      }
      try {
        reads.clear();
        const context = workspaceContext();
        expect(instrumentingApps(shared, context)).toHaveLength(n);
        for (let i = 0; i < n; i++) expect(instrumentingApps(libs[i + 1]!, context)).toEqual([apps[i]]);
        appsWithoutAdvisories(apps[0]!, apps[0]!, process.env, context);
        const done = reconcileTargets(apps[0]!, { run: { app: apps[0]!, settings: { include: ['*', 'profile:advisories'] } }, context, dryRun: true });
        expect(done.errors).toEqual([]);
        // Each application's manifest: read a fixed number of times, however many share the libraries.
        const perApp = apps.map((app) => reads.get(join(app, 'package.json')) ?? 0);
        return { total: [...reads.values()].reduce((a, b) => a + b, 0), most: Math.max(...perApp) };
      } finally {
        remove();
      }
    };
    const small = linked(10);
    const large = linked(100);
    expect(large.most).toBe(small.most);
    expect(large.total).toBeLessThanOrEqual(small.total * 12);
    // Two hundred packages written and linked: more than the default time on a busy machine.
  }, 60_000);

  it('looks up for a lookup that found nothing again once it expires', () => {
    const { dir, apps, remove } = workspace(3);
    try {
      expect(appsWithoutAdvisories(apps[0]!, apps[0]!, process.env, workspaceContext())).toEqual([]);
      // An hour later: the empty answer for a1 no longer holds; a2's list with packages does.
      expect(appsWithoutAdvisories(apps[0]!, apps[0]!, process.env, workspaceContext(Date.now() + 3_600_000))).toEqual([apps[1]]);
    } finally {
      remove();
    }
    void dir;
  });

  it('runs at most a few lookups at once, and every one', async () => {
    let running = 0;
    let most = 0;
    const list: AdvisoryList = { source: 'api', packages: [], returnProbes: [] };
    const apps = Array.from({ length: 25 }, (_, i) => `app-${i}`);
    const out = await lookupForApps(apps, async () => {
      most = Math.max(most, ++running);
      await new Promise((done) => setTimeout(done, 2));
      running--;
      return list;
    });
    expect([...out.keys()].sort()).toEqual([...apps].sort());
    expect(most).toBe(4);
  });

  it('records a lookup that found nothing, with an expiry, so the next build does not ask again', () => {
    const { dir, apps, remove } = workspace(2);
    try {
      const list: AdvisoryList = { source: 'api', packages: [], returnProbes: [] };
      reconcileWorkspace(dir, { run: { app: apps[1]!, settings: {}, advisoryList: list } });
      const record = JSON.parse(fs.readFileSync(join(dir, 'node_modules', '.patchstack-probes-apps.json'), 'utf8') as string) as { apps: Record<string, { advisory?: { packages: string[]; expires?: number } }> };
      expect(record.apps['apps/a1']?.advisory).toMatchObject({ packages: [], expires: expect.any(Number) });
      expect(record.apps['apps/a1']!.advisory!.expires!).toBeGreaterThan(Date.now());
      // The bundled list (no lookup made) is not recorded as an answer.
      reconcileWorkspace(dir, { run: { app: apps[1]!, settings: {}, advisoryList: { source: 'bundled', packages: [], returnProbes: [] } } });
      const again = JSON.parse(fs.readFileSync(join(dir, 'node_modules', '.patchstack-probes-apps.json'), 'utf8') as string) as typeof record;
      expect(again.apps['apps/a1']?.advisory).toBeUndefined();
    } finally {
      remove();
    }
  });
});
