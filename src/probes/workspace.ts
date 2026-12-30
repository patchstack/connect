// What a shared `node_modules` carries, decided in one place. In a workspace, one `node_modules` (the
// root's) serves several applications: each runs `probes instrument` after its own build, and removing
// probes from one takes its step away. Every path that changes such a folder goes through
// `reconcileWorkspace`, which works out from the folder itself which applications instrument it (the
// root's own application among them) and instruments the union of their production dependencies. Where
// they all run the same step, with the settings of the run; where their steps differ, with the
// project's defaults, so a build of one never leaves out what another needs.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { workspacePackageDirs } from '../protect/install/workspaces.js';
import { instrumentOnDisk, instrumentTargets, restoreOnDisk, type AppProbeSettings, type DiskProbeResult } from './disk.js';
import type { AdvisoryList } from './advisory-list.js';
import { probeSettings } from './settings.js';
import { probesSwitchedOffByEnvironment } from '../protect/probes/switch.js';

/** A script part that runs `probes instrument`, through the bin, `npx`, or the installed CLI file (as a Deno task runs it). */
export const NAMES_INSTRUMENT = /\bpatchstack-connect probes instrument\b|@patchstack\/connect(?:@[0-9A-Za-z.+-]+|\/dist\/cli\.js)? probes instrument\b/;

/** Whether one part of a script chain instruments its own application's dependencies. */
export function instrumentsOwn(part: string): boolean {
  return NAMES_INSTRUMENT.test(part);
}

/** Scripts read first for the step: the ones the installer writes it into. */
/**
 * The scripts a `probes instrument` step counts in: the build, and the install and build lifecycle
 * scripts the package manager runs itself. A step in any other script (one run by hand) sets nothing up.
 */
export const STEP_SCRIPTS: readonly string[] = ['build', 'postinstall', 'prebuild', 'postbuild', 'install', 'prepare'];

/**
 * The `probes instrument` step in the scripts of the application at `dir`, as written; null where it has
 * none. In the order of `STEP_SCRIPTS`.
 */
export function ownInstrumentStep(dir: string): string | null {
  let scripts: unknown;
  try {
    scripts = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { scripts?: unknown }).scripts;
  } catch {
    return null;
  }
  if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
  for (const value of STEP_SCRIPTS.map((name) => (scripts as Record<string, unknown>)[name])) {
    if (typeof value !== 'string') continue;
    for (const part of value.split('&&')) if (instrumentsOwn(part)) return part.trim();
  }
  return null;
}

/**
 * The applications whose `probes instrument` works on the `node_modules` at `target`: the application at
 * `target` itself (a workspace root's own, or a package's own folder) and every workspace package under
 * it whose scripts run the step. Absolute paths, sorted.
 */
export function instrumentingApps(target: string): string[] {
  const root = resolve(target);
  const apps = new Set<string>();
  if (ownInstrumentStep(root) !== null) apps.add(root);
  for (const dir of workspacePackageDirs(root)) if (ownInstrumentStep(dir) !== null) apps.add(resolve(dir));
  return [...apps].sort();
}

export interface ReconcileOptions {
  /**
   * A build's own `probes instrument`: the application that runs it, what it asks for, and the advisory
   * list its lookup gave (the bundled list where unset).
   */
  run?: { app: string; settings: AppProbeSettings; advisoryList?: AdvisoryList };
  /** Put back every original first: what a removal does. */
  restore?: boolean;
  /** `false` leaves the folder with its originals (`probes restore` before a build). Default true. */
  instrument?: boolean;
  /** Applications whose step is being taken out: they are not instrumented for. */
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
 * originals where asked, then instrument the union of the production dependencies of every application
 * that still runs `probes instrument` there. With `run`'s settings where every one of them runs the same
 * step as `run`'s application (one application alone, most often); otherwise with the project's defaults
 * (`.patchstackrc.json`, the environment), whichever of them runs. Throws where the folder cannot be
 * locked or the compiler is missing, as `instrumentOnDisk` and `restoreOnDisk` do.
 */
export function reconcileWorkspace(target: string, options: ReconcileOptions = {}): ReconcileResult {
  const removed = new Set((options.removed ?? []).map((dir) => resolve(dir)));
  const restored = options.restore && !options.dryRun ? restoreOnDisk(target) : null;
  if (options.instrument === false) return { target, apps: [], restored, result: null };
  const self = options.run ? resolve(options.run.app) : null;
  const others = instrumentingApps(target).filter((app) => app !== self && !removed.has(app));
  const apps = [...(self !== null ? [self] : []), ...others].sort();
  if (apps.length === 0) return { target, apps, restored, result: null };
  const step = self !== null ? ownInstrumentStep(self) : null;
  const same = self !== null && others.every((app) => ownInstrumentStep(app) === step);
  const settings: AppProbeSettings = same ? options.run!.settings : projectDefaults(target, options.env ?? process.env);
  const alone = apps.length === 1 && apps[0] === resolve(target);
  const advisoryList = options.run?.advisoryList;
  const result = instrumentOnDisk(target, { ...(alone ? {} : { appDir: apps }), ...settings, dryRun: options.dryRun === true, ...(advisoryList ? { advisoryList } : {}) });
  return { target, apps, restored, result };
}

/** What `probes instrument` asks for with no flags in the project at `dir`: its excludes and patch sites. */
function projectDefaults(dir: string, env: Record<string, string | undefined>): AppProbeSettings {
  const { exclude, patchSites } = probeSettings(env, dir);
  return { ...(exclude !== undefined ? { exclude } : {}), ...(patchSites !== undefined ? { patchSites } : {}) };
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
 * After the steps of `dirs` were taken out: every original put back where they instrumented, and the
 * applications that still run `probes instrument` there instrumented again, with the project's defaults
 * (their own next build applies their own step).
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
