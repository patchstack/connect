// What a shared `node_modules` carries, decided in one place. In a workspace, one `node_modules` (the
// root's) serves several applications: each runs `probes instrument` after its own build, a browser-only
// one puts back the originals before its build, and removing probes from one takes its step away. Every
// path that changes such a folder goes through `reconcileWorkspace`, which works out from the folder
// itself which applications still instrument it (the root's own application among them) and instruments
// it for the union of what each of them asks for. No path instruments for one application alone where
// others share the folder, and none leaves another's files without the probes it needs.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { workspacePackageDirs } from '../protect/install/workspaces.js';
import {
  appProductionPackages,
  forgetProbeSettings,
  instrumentOnDisk,
  instrumentTargets,
  patchSitesEverywhere,
  recordedProbeSettings,
  recordProbeSettings,
  restoreOnDisk,
  unionProbeSettings,
  type AppProbeSettings,
  type DiskProbeResult,
} from './disk.js';
import { DEFAULT_PATCH_SITES, includeEntryProblem } from './include.js';
import { patchSitesSetting, probeSettings } from './settings.js';

/** A script part that runs `probes instrument`, through the bin or `npx`. */
export const NAMES_INSTRUMENT = /\bpatchstack-connect probes instrument\b|@patchstack\/connect probes instrument\b/;

/** Whether one part of a script chain instruments its own application's dependencies. */
export function instrumentsOwn(part: string): boolean {
  return NAMES_INSTRUMENT.test(part);
}

/** Scripts read first for the step: the ones the installer writes it into. */
const STEP_SCRIPTS = ['build', 'postinstall'];

/**
 * The `probes instrument` step in the scripts of the application at `dir`, as written; null where it has
 * none. `build` first, then `postinstall`, then the others by name.
 */
export function ownInstrumentStep(dir: string): string | null {
  let scripts: unknown;
  try {
    scripts = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts?: unknown }).scripts;
  } catch {
    return null;
  }
  if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
  const entries = Object.entries(scripts as Record<string, unknown>);
  const rank = (name: string) => (STEP_SCRIPTS.includes(name) ? STEP_SCRIPTS.indexOf(name) : STEP_SCRIPTS.length);
  entries.sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  for (const [, value] of entries) {
    if (typeof value !== 'string') continue;
    for (const part of value.split('&&')) if (instrumentsOwn(part)) return part.trim();
  }
  return null;
}

/**
 * The applications whose `probes instrument` works on the `node_modules` at `target`: the application at
 * `target` itself (a workspace root's own, or a package's own folder) and every workspace package under
 * it whose scripts run the step. For a folder linked into the workspace as a library (a package, or an
 * application another one depends on), whose node_modules keeps the copies it does not share, also the
 * workspace's applications that need it at run time (see `instrumentTargets`): each build there
 * instruments for itself and for them. Absolute paths, sorted.
 */
export function instrumentingApps(target: string): string[] {
  const root = resolve(target);
  const apps = new Set<string>();
  if (ownInstrumentStep(root) !== null) apps.add(root);
  const members = workspacePackageDirs(root);
  for (const dir of members) if (ownInstrumentStep(dir) !== null) apps.add(resolve(dir));
  if (members.length === 0) for (const app of linkingApps(root)) apps.add(app);
  return [...apps].sort();
}

function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/**
 * The applications of the workspace around `library` that run `probes instrument` and need it at run
 * time: those whose own targets (see `instrumentTargets`) include it, however many links away it is
 * from them (an application needs a library that needs it). None for a folder the workspace does not
 * declare as one of its packages, which costs no dependency walk.
 */
function linkingApps(library: string): string[] {
  const real = realDir(library);
  for (let up = dirname(resolve(library)), i = 0; up !== dirname(up) && i < 8; up = dirname(up), i++) {
    const members = workspacePackageDirs(up);
    if (members.length === 0) continue;
    if (!members.some((dir) => realDir(dir) === real)) return [];
    return consumersIndex(up, members).get(real) ?? [];
  }
  return [];
}

/**
 * For the workspace at `root`, each node_modules folder its instrumenting applications work on (by real
 * path) and the applications that work on it: one resolution of each application's dependency closure,
 * read back for every folder asked about.
 */
export function consumersIndex(root: string, members: readonly string[] = workspacePackageDirs(root)): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const apps = [root, ...members].map((dir) => resolve(dir)).filter((app) => ownInstrumentStep(app) !== null);
  for (const app of new Set(apps)) {
    for (const target of instrumentTargets(app)) {
      const real = realDir(target);
      const list = index.get(real);
      if (list === undefined) index.set(real, [app]);
      else if (!list.includes(app)) list.push(app);
    }
  }
  return index;
}

/** The words of a script part, with quotes taken off. */
function words(step: string): string[] {
  const out: string[] = [];
  for (const match of step.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(match[1] ?? match[2] ?? match[3]!);
  return out;
}

/** Flags of `probes instrument` that take a value. */
const VALUE_FLAGS = new Set(['include', 'exclude', 'patch-sites']);

/** The flags of a `probes instrument` step, as the command reads them. */
export function stepFlags(step: string): Map<string, string | true> {
  const flags = new Map<string, string | true>();
  const all = words(step);
  for (let i = 0; i < all.length; i++) {
    const word = all[i]!;
    if (!word.startsWith('--')) continue;
    const bare = word.slice(2);
    const eq = bare.indexOf('=');
    if (eq !== -1) flags.set(bare.slice(0, eq), bare.slice(eq + 1));
    else if (VALUE_FLAGS.has(bare) && all[i + 1] !== undefined && !all[i + 1]!.startsWith('--')) flags.set(bare, all[++i]!);
    else flags.set(bare, true);
  }
  return flags;
}

/** Entries of a list this version knows: a newer version may name a profile this one does not have. */
function known(entries: readonly string[] | undefined, exclude: boolean): string[] | undefined {
  return entries?.filter((entry) => includeEntryProblem(entry, { exclude }) === null);
}

/**
 * What the step `step` of the application at `dir` asks for, as `probes instrument` works it out from its
 * flags and the project's settings (`.patchstackrc.json`, the environment): for an application that has
 * not run since its step was written or changed.
 */
export function stepSettings(dir: string, step: string | null, env: Record<string, string | undefined> = process.env): AppProbeSettings {
  const flags = stepFlags(step ?? '');
  const list = (name: string, exclude: boolean) => {
    const value = flags.get(name);
    return typeof value === 'string' ? known(value.split(',').map((s) => s.trim()).filter(Boolean), exclude) : undefined;
  };
  const include = flags.has('all') ? '*' : list('include', false);
  const flagExclude = list('exclude', true);
  const configured = probeSettings(env, dir);
  const exclude = flagExclude === undefined && configured.exclude === undefined ? undefined : [...(flagExclude ?? []), ...(configured.exclude ?? [])];
  const patchFlag = flags.get('patch-sites');
  const patchSites = typeof patchFlag === 'string' ? patchSitesSetting(patchFlag, []) : configured.patchSites;
  return {
    ...(include === '*' ? { include } : include !== undefined && include.length > 0 ? { include } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(flags.has('return-probes') ? { returnProbes: true } : flags.has('no-return-probes') ? { returnProbes: false } : {}),
    ...(patchSites !== undefined ? { patchSites } : {}),
  };
}

/** Recorded settings with only the entries this version knows. */
function usable(settings: AppProbeSettings): AppProbeSettings {
  return {
    ...settings,
    ...(Array.isArray(settings.include) ? { include: known(settings.include, false) } : {}),
    ...(settings.exclude !== undefined ? { exclude: known(settings.exclude, true) } : {}),
  };
}

/**
 * What the application at `app` asks for in the `node_modules` at `target`: what its last run recorded
 * there, where its step is still the one it ran; else what its step says.
 */
export function appProbeSettings(target: string, app: string, env: Record<string, string | undefined> = process.env): AppProbeSettings {
  const step = ownInstrumentStep(app);
  const entry = recordedProbeSettings(target, app);
  return entry !== null && entry.step === step ? usable(entry.settings) : stepSettings(app, step, env);
}

export interface ReconcileOptions {
  /** A build's own `probes instrument`: the application that runs it and what it asks for, recorded for the others. */
  run?: { app: string; settings: AppProbeSettings };
  /** Put back every original first: what a removal does, and a build before its bundler reads the folder. */
  restore?: boolean;
  /** `false` leaves the folder with its originals (`probes restore` before a build). Default true. */
  instrument?: boolean;
  /** Excludes besides the applications' own. */
  exclude?: string[];
  /** Applications whose step is being taken out: they are not instrumented for, and their entries go. */
  removed?: readonly string[];
  dryRun?: boolean;
  env?: Record<string, string | undefined>;
}

export interface ReconcileResult {
  target: string;
  /** The applications the folder was instrumented for. */
  apps: string[];
  /** What was put back first, where `restore` asked for it. */
  restored: { restored: number; failed: string[] } | null;
  /** What was instrumented; null where no application instruments the folder. */
  result: DiskProbeResult | null;
}

/**
 * Bring the `node_modules` at `target` to what the applications that instrument it need: put back its
 * originals where asked, then instrument it for the union of what each application that still runs
 * `probes instrument` there asks for (`run`'s own settings for the application running now, the record
 * or the step for each other). An application's own `node_modules`, which only it uses, gets its own
 * default set. Throws where the folder cannot be locked or the compiler is missing, as `instrumentOnDisk`
 * and `restoreOnDisk` do.
 */
export function reconcileWorkspace(target: string, options: ReconcileOptions = {}): ReconcileResult {
  const env = options.env ?? process.env;
  const removed = new Set((options.removed ?? []).map((dir) => resolve(dir)));
  const restored = options.restore && !options.dryRun ? restoreOnDisk(target) : null;
  if (removed.size > 0 && !options.dryRun) forgetProbeSettings(target, [...removed]);
  if (options.instrument === false) return { target, apps: [], restored, result: null };
  const self = options.run ? resolve(options.run.app) : null;
  const others = instrumentingApps(target).filter((app) => app !== self && !removed.has(app));
  const apps = [...(self !== null ? [self] : []), ...others].sort();
  if (apps.length === 0) return { target, apps, restored, result: null };
  // In the applications' order, whichever of them runs: the folder's settings come out the same each time.
  const settingsOf = (app: string) => (app === self ? options.run!.settings : appProbeSettings(target, app, env));
  let settings = unionProbeSettings(apps.map(settingsOf));
  settings = keepPatchSites(target, apps, apps.map(settingsOf), settings);
  if (options.exclude !== undefined && options.exclude.length > 0) settings = { ...settings, exclude: [...new Set([...(settings.exclude ?? []), ...options.exclude])] };
  const alone = apps.length === 1 && apps[0] === resolve(target);
  const result = instrumentOnDisk(target, { ...(alone ? {} : { appDir: apps }), ...settings, dryRun: options.dryRun === true });
  if (options.run && !options.dryRun && result.roots.length > 0) {
    recordProbeSettings(target, options.run.app, { step: ownInstrumentStep(options.run.app), settings: options.run.settings });
  }
  return { target, apps, restored, result };
}

/**
 * Patch sites for the packages only applications that put them everywhere use, where the union narrows
 * the folder's to the default set (another application's Next.js profile keeps the two tiers its bundles
 * need): each application keeps in its own packages the tier its own run gives them. Packages another
 * application uses too keep the union's tier.
 */
function keepPatchSites(target: string, apps: readonly string[], all: readonly AppProbeSettings[], union: AppProbeSettings): AppProbeSettings {
  if (union.patchSites === false || patchSitesEverywhere(union)) return union;
  const wide = apps.filter((_, i) => patchSitesEverywhere(all[i]!));
  if (wide.length === 0) return union;
  const packages = (list: readonly string[]) => {
    const names = new Set<string>();
    for (const app of list) {
      const one = appProductionPackages(target, app);
      if (one === null) return null;
      for (const name of one) names.add(name);
    }
    return names;
  };
  const ours = packages(wide);
  const theirs = packages(apps.filter((app) => !wide.includes(app)));
  // Every package is one of another's, or theirs cannot be named: the union's tier holds.
  if (ours === null || theirs === null) return union;
  const only = [...ours].filter((name) => !theirs.has(name)).sort();
  if (only.length === 0) return union;
  const named = Array.isArray(union.patchSites) ? union.patchSites : [...DEFAULT_PATCH_SITES];
  return { ...union, patchSites: [...new Set([...named, ...only])] };
}

/**
 * `reconcileWorkspace` for every `node_modules` `probes instrument` works on for each of `dirs` (in a
 * workspace package, the root's too), each once. A target that cannot be done (its lock held, no
 * compiler) is named in `errors`, and the others are still done.
 */
export function reconcileTargets(dirs: string | readonly string[], options: ReconcileOptions = {}): { results: ReconcileResult[]; errors: string[] } {
  const targets = new Map<string, string>();
  for (const one of typeof dirs === 'string' ? [dirs] : dirs) {
    for (const target of instrumentTargets(one)) if (!targets.has(resolve(target))) targets.set(resolve(target), target);
  }
  const out = { results: [] as ReconcileResult[], errors: [] as string[] };
  for (const target of targets.values()) {
    try {
      out.results.push(reconcileWorkspace(target, options));
    } catch (error) {
      out.errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return out;
}

/**
 * After the steps of `dirs` were taken out: every original put back where they instrumented, and what the
 * applications that still run `probes instrument` there need instrumented again.
 */
export function reconcileAfterRemoval(dirs: readonly string[], env: Record<string, string | undefined> = process.env): {
  restored: number;
  failed: string[];
  errors: string[];
  reinstrumented: number;
  /** Files that could not be instrumented again: the next build of their application does it. */
  reinstrumentFailed: string[];
  apps: string[];
} {
  const done = reconcileTargets(dirs, { restore: true, removed: dirs, env });
  const out = { restored: 0, failed: [] as string[], errors: done.errors, reinstrumented: 0, reinstrumentFailed: [] as string[], apps: [] as string[] };
  for (const one of done.results) {
    out.restored += one.restored?.restored ?? 0;
    out.failed.push(...(one.restored?.failed ?? []));
    if (one.result !== null) {
      out.reinstrumented += one.result.instrumented;
      out.reinstrumentFailed.push(...one.result.failed);
      for (const app of one.apps) if (!out.apps.includes(app)) out.apps.push(app);
    }
  }
  return out;
}
