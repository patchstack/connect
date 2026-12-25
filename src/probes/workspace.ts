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
  type RecordedAdvisories,
} from './disk.js';
import type { AdvisoryList } from './advisory-list.js';
import { DEFAULT_PATCH_SITES, includeEntryProblem } from './include.js';
import { lockfileDigest } from './locked-packages.js';
import { patchSitesSetting, probeSettings } from './settings.js';
import { PROBE_CONTRACT } from '../protect/probes/probe-contract.js';

/**
 * What one command reads once, however many applications share a folder: each application's step and
 * targets (one resolution of its dependency closure), the applications of each folder, each workspace's
 * index of the folders its applications work on, each folder's record, and each lockfile folder's
 * digest. One command's
 * lookups and its reconcile share it, so a workspace of n applications costs n reads, not n squared.
 */
export interface WorkspaceContext {
  steps: Map<string, string | null>;
  /** Each application's `instrumentTargets`. */
  targets: Map<string, string[]>;
  apps: Map<string, string[]>;
  /** Each workspace root's `consumersIndex`. */
  consumers: Map<string, Map<string, string[]>>;
  /** Each node_modules folder's record, parsed (see `recordedProbeSettings`); cleared when it is written. */
  records: Map<string, unknown>;
  /** Each lockfile folder's digest (see `lockfileDigest`). */
  digests: Map<string, string | null>;
  /** The time the command started: what an empty lookup's expiry is held against. */
  now: number;
}

export function workspaceContext(now: number = Date.now()): WorkspaceContext {
  return { steps: new Map(), targets: new Map(), apps: new Map(), consumers: new Map(), records: new Map(), digests: new Map(), now };
}

/**
 * How long a lookup that gave nothing holds for an application that has not built since: the default
 * lifetime of an answer, so an advisory published in the meantime is looked up again.
 */
export const EMPTY_ADVISORY_MS = PROBE_CONTRACT.advisory_lookup.limits.defaultTtl * 1000;

/** At most this many advisory lookups at once, for the applications a build looks up for. */
export const LOOKUP_CONCURRENCY = 4;

/**
 * `lookup` for each of `apps`, at most `limit` at once; the lists by application. A workspace of many
 * applications neither waits for each in turn nor sends them all at once.
 */
export async function lookupForApps(apps: readonly string[], lookup: (app: string) => Promise<AdvisoryList>, limit: number = LOOKUP_CONCURRENCY): Promise<Map<string, AdvisoryList>> {
  const out = new Map<string, AdvisoryList>();
  let next = 0;
  const worker = async () => {
    while (next < apps.length) {
      const app = apps[next++]!;
      out.set(app, await lookup(app));
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), apps.length) }, worker));
  return out;
}

/** `instrumentTargets`, once per application for whoever passes a context. */
export function targetsOf(app: string, context?: WorkspaceContext): string[] {
  if (context === undefined) return instrumentTargets(app);
  const key = resolve(app);
  let found = context.targets.get(key);
  if (found === undefined) {
    found = instrumentTargets(app);
    context.targets.set(key, found);
  }
  return [...found];
}

/** `ownInstrumentStep`, once per application for whoever passes a context. */
function stepOf(app: string, context?: WorkspaceContext): string | null {
  if (context === undefined) return ownInstrumentStep(app);
  if (!context.steps.has(app)) context.steps.set(app, ownInstrumentStep(app));
  return context.steps.get(app)!;
}
import { probesSwitchedOffByEnvironment } from '../protect/probes/switch.js';

/** A script part that runs `probes instrument`, through the bin or `npx`. */
export const NAMES_INSTRUMENT = /\bpatchstack-connect probes instrument\b|@patchstack\/connect(?:@[0-9A-Za-z.+-]+)? probes instrument\b/;
/** What a browser-only workspace package runs after its build: what the others need, not its own. */
const SIBLINGS_FLAG = /\s--siblings\b/;

/**
 * Whether one part of a script chain instruments its own application's dependencies: a `probes
 * instrument` without `--siblings` (a browser-only package's step, after which what it bundles stays
 * original).
 */
export function instrumentsOwn(part: string): boolean {
  return NAMES_INSTRUMENT.test(part) && !SIBLINGS_FLAG.test(part);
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
export function instrumentingApps(target: string, context?: WorkspaceContext): string[] {
  const root = resolve(target);
  const known = context?.apps.get(root);
  if (known !== undefined) return [...known];
  const apps = new Set<string>();
  if (stepOf(root, context) !== null) apps.add(root);
  const members = workspacePackageDirs(root);
  for (const dir of members) if (stepOf(resolve(dir), context) !== null) apps.add(resolve(dir));
  if (members.length === 0) for (const app of linkingApps(root, context)) apps.add(app);
  const out = [...apps].sort();
  context?.apps.set(root, out);
  return [...out];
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
function linkingApps(library: string, context?: WorkspaceContext): string[] {
  const real = realDir(library);
  for (let up = dirname(resolve(library)), i = 0; up !== dirname(up) && i < 8; up = dirname(up), i++) {
    const members = workspacePackageDirs(up);
    if (members.length === 0) continue;
    if (!members.some((dir) => realDir(dir) === real)) return [];
    return consumersIndex(up, members, context).get(real) ?? [];
  }
  return [];
}

/**
 * For the workspace at `root`, each node_modules folder its instrumenting applications work on (by real
 * path) and the applications that work on it: one resolution of each application's dependency closure,
 * read back for every folder asked about.
 */
export function consumersIndex(root: string, members: readonly string[] = workspacePackageDirs(root), context?: WorkspaceContext): Map<string, string[]> {
  const known = context?.consumers.get(resolve(root));
  if (known !== undefined) return known;
  const index = new Map<string, string[]>();
  const apps = [root, ...members].map((dir) => resolve(dir)).filter((app) => stepOf(app, context) !== null);
  for (const app of new Set(apps)) {
    for (const target of targetsOf(app, context)) {
      const real = realDir(target);
      const list = index.get(real);
      if (list === undefined) index.set(real, [app]);
      else if (!list.includes(app)) list.push(app);
    }
  }
  context?.consumers.set(resolve(root), index);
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
 * there, where its step is still the one it ran; else what its step says. With what the API's advisory
 * lookup added for it in that run, where its step and the lockfiles it was looked up for are unchanged.
 */
export function appProbeSettings(target: string, given: string, env: Record<string, string | undefined> = process.env, context: WorkspaceContext = workspaceContext()): { settings: AppProbeSettings; advisory?: RecordedAdvisories } {
  const app = resolve(given);
  const step = stepOf(app, context);
  const entry = recordedProbeSettings(target, app, context.records);
  if (entry === null || entry.step !== step) return { settings: stepSettings(app, step, env) };
  const held = entry.advisory !== undefined && (entry.advisory.expires === undefined || entry.advisory.expires > context.now);
  const advisory = held && entry.advisory!.lockfile === lockfileDigest(app, context.digests) ? entry.advisory : undefined;
  return { settings: usable(entry.settings), ...(advisory ? { advisory } : {}) };
}

/**
 * The applications other than `self` that run `probes instrument` wherever it works for `dir`, with no
 * advisory list recorded for their current step and lockfiles, and whose step looks one up: the ones a
 * build looks the list up for, as their own build would.
 */
export function appsWithoutAdvisories(dir: string, self: string | null, env: Record<string, string | undefined> = process.env, context: WorkspaceContext = workspaceContext()): string[] {
  const out = new Set<string>();
  const own = self === null ? null : resolve(self);
  for (const target of targetsOf(dir, context)) {
    for (const app of instrumentingApps(target, context)) {
      if (app === own || out.has(app)) continue;
      if (stepFlags(stepOf(app, context) ?? '').has('no-advisory-lookup')) continue;
      if (appProbeSettings(target, app, env, context).advisory === undefined) out.add(app);
    }
  }
  return [...out];
}

/**
 * One advisory list for the folder: what each application's lookup added, together. Undefined where none
 * added anything (the bundled list).
 */
function unionAdvisories(own: AdvisoryList | undefined, recorded: readonly (RecordedAdvisories | undefined)[]): AdvisoryList | undefined {
  // A lookup that gave nothing adds nothing: it is recorded only so that it is not looked up again.
  const lists = [...(own ? [own] : []), ...recorded.filter((one): one is RecordedAdvisories => one !== undefined && (one.packages.length > 0 || one.returnProbes.length > 0))];
  if (lists.length === 0) return undefined;
  if (lists.length === 1 && own) return own;
  const all = (pick: (one: { packages: string[]; returnProbes: string[] }) => string[]) => [...new Set(lists.flatMap(pick))].sort();
  return { source: own?.source ?? 'cache', packages: all((one) => one.packages), returnProbes: all((one) => one.returnProbes) };
}

export interface ReconcileOptions {
  /**
   * A build's own `probes instrument`: the application that runs it, what it asks for, and the advisory
   * list its lookup gave, recorded for the others.
   */
  run?: { app: string; settings: AppProbeSettings; advisoryList?: AdvisoryList };
  /**
   * Advisory lists looked up now for other applications with none recorded for their current lockfiles
   * (see `appsWithoutAdvisories`): an application that has not built since an install still gets its tier.
   */
  lookups?: ReadonlyMap<string, AdvisoryList>;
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
  /** What this command already read (see `WorkspaceContext`); a new one where none is given. */
  context?: WorkspaceContext;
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
  const context = options.context ?? workspaceContext();
  const removed = new Set((options.removed ?? []).map((dir) => resolve(dir)));
  const restored = options.restore && !options.dryRun ? restoreOnDisk(target) : null;
  if (removed.size > 0 && !options.dryRun) {
    forgetProbeSettings(target, [...removed]);
    context.records.clear();
  }
  if (options.instrument === false) return { target, apps: [], restored, result: null };
  const self = options.run ? resolve(options.run.app) : null;
  target = resolve(target);
  const others = instrumentingApps(target, context).filter((app) => app !== self && !removed.has(app));
  const apps = [...(self !== null ? [self] : []), ...others].sort();
  if (apps.length === 0) return { target, apps, restored, result: null };
  // In the applications' order, whichever of them runs: the folder's settings come out the same each time.
  const each = apps.map((app) => (app === self ? { settings: options.run!.settings } : appProbeSettings(target, app, env, context)));
  const looked = (app: string): RecordedAdvisories | undefined => {
    const list = options.lookups?.get(app);
    return list === undefined ? undefined : { lockfile: '', packages: list.packages, returnProbes: list.returnProbes };
  };
  const advisoryList = unionAdvisories(options.run?.advisoryList, each.map((one, i) => one.advisory ?? (apps[i] === self ? undefined : looked(apps[i]!))));
  const all = each.map((one) => one.settings);
  let settings = unionProbeSettings(all);
  settings = keepPatchSites(target, apps, all, settings);
  if (options.exclude !== undefined && options.exclude.length > 0) settings = { ...settings, exclude: [...new Set([...(settings.exclude ?? []), ...options.exclude])] };
  const alone = apps.length === 1 && apps[0] === resolve(target);
  const result = instrumentOnDisk(target, { ...(alone ? {} : { appDir: apps }), ...settings, dryRun: options.dryRun === true, ...(advisoryList ? { advisoryList } : {}) });
  if (options.run && !options.dryRun && result.roots.length > 0) {
    const list = options.run.advisoryList;
    // A list with packages holds while its lockfiles are unchanged; an answer that gave nothing (from the
    // API or its cache, not the bundled list) holds for a while, so the other builds do not ask again.
    const added = list !== undefined && (list.packages.length > 0 || list.returnProbes.length > 0);
    const answered = list !== undefined && (list.source === 'api' || list.source === 'cache');
    const lockfile = added || answered ? lockfileDigest(self!, context.digests) : null;
    recordProbeSettings(target, self!, {
      step: stepOf(self!, context),
      settings: options.run.settings,
      ...(lockfile !== null ? { advisory: { lockfile, packages: [...list!.packages], returnProbes: [...list!.returnProbes], ...(added ? {} : { expires: context.now + EMPTY_ADVISORY_MS }) } } : {}),
    });
    context.records.clear();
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
  // One context for every target: a package's and its workspace root's share the applications' steps,
  // targets and the workspace's index of them.
  const shared = { ...options, context: options.context ?? workspaceContext() };
  const targets = new Map<string, string>();
  for (const one of typeof dirs === 'string' ? [dirs] : dirs) {
    for (const target of targetsOf(one, shared.context)) if (!targets.has(resolve(target))) targets.set(resolve(target), target);
  }
  const out = { results: [] as ReconcileResult[], errors: [] as string[] };
  for (const target of targets.values()) {
    try {
      out.results.push(reconcileWorkspace(target, shared));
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
  // Switched off where it runs: the originals only, as a build step would leave them.
  const done = reconcileTargets(dirs, { restore: true, removed: dirs, env, ...(probesSwitchedOffByEnvironment() ? { instrument: false } : {}) });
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
