// Dormant probes written into `node_modules` on disk, for runtimes that load dependencies with neither a
// bundler nor load-time hooks: Bun, Deno with a `node_modules` folder, and output that
// a tool copied from `node_modules` as it was (Lambda zips, Docker images, unbundled serverless functions).
//
//   npx @patchstack/connect probes instrument [dir]     after install and after any build, before the app starts
//   npx @patchstack/connect probes restore [dir]        puts every original file back
//
// Each instrumented file carries the registry stub and its probe names, so it registers itself wherever
// it runs, whether or not Connect's runtime has loaded yet. Running it again is safe: a file that already
// carries probes is left as it is. By default only the application's production dependencies are
// instrumented (the closure of `dependencies` in the package.json beside `node_modules`), not its build
// tools, and not framework internals.
//
// Every original is kept, and recorded in an append-only journal before its file is replaced, so
// `restore` gives back the files byte for byte even after an interrupted run. A lock file keeps two runs
// from working on one folder at once. A file is never written in place: the new content goes to a fresh
// file that then replaces the old one, so a hard link into a shared store (pnpm's content-addressable
// store) is replaced by the new file rather than written through, and other projects keep their copy.
//
// A build that bundles these files for the browser would carry the probes. The build plugins put the
// originals back for browser builds; other bundlers should run before `probes instrument`.
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  chownSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { packageFileOf } from './build.js';
import { DEFAULT_PATCH_SITES, FRAMEWORK_PACKAGES, NEXT_DEFAULT_EXTERNALS, NEXT_EXTERNAL_TOOLS, fileFilter, patchSiteFilter } from './include.js';
import { compiler, planProbes, renderPlan } from './transform.js';
import { returnProbesFor } from './advisory-packages.js';
import { workspacePackageDirs } from '../protect/install/workspaces.js';
import type { AdvisoryList } from './advisory-list.js';

/** Where the journal and the originals live, inside the `node_modules` folder they describe. */
export const DISK_JOURNAL_DIR = '.patchstack-probes';
const JOURNAL_FILE = 'journal.ndjson';
/** The settings the files in the journal were instrumented with. */
const SETTINGS_FILE = 'settings.json';
/** The packages the advisory lookup has given the full tier (and return probes) to, over every run. */
const TIERS_FILE = 'advisory-tiers.json';
// The lock sits beside the journal's folder, not in it: `restore` removes that folder while it still
// holds the lock, so no other run can start in between and lose its journal.
const LOCK_FILE = `${DISK_JOURNAL_DIR}.lock`;
// What each application that instruments a folder asked for, beside the journal's folder too: `restore`
// removes the journal, and a later run for any of them still knows what the others need.
const APPS_FILE = `${DISK_JOURNAL_DIR}-apps.json`;
const ORIGINALS = 'originals';
const SCRIPT = /\.(c|m)?js$/;
const MARKER = '__patchstack_probes';
const HASH = /^[0-9a-f]{64}$/;

export interface DiskProbeOptions {
  /**
   * What to instrument: package names, file patterns (`next/dist/server/**`), profiles (`profile:nextjs`);
   * `'*'` in the list stands for the default set, and the string `'*'` for every package in
   * `node_modules`, framework internals included. Default: the production dependencies of the
   * package.json beside `node_modules` (every package where there is none), framework internals left out.
   */
  include?: string[] | '*';
  /** Package names or file patterns never to instrument, in addition to Connect itself and its compiler. */
  exclude?: string[];
  /** Also compile return-value probes in — for every package, or only the listed ones. */
  returnProbes?: boolean | string[];
  /** Also instrument trivial functions. */
  trivialFunctions?: boolean;
  /**
   * Which instrumented files get patch sites (probes that take a patch rule's new parameter values and
   * early returns): every file (`true`), none (`false`), or the package names, file patterns and profiles
   * listed. Default `DEFAULT_PATCH_SITES` (in `include.ts`): the packages with advisories and the frameworks' profiles. The
   * rest get block-only sites, which are smaller and run block and report rules.
   */
  patchSites?: boolean | string[];
  /**
   * The application whose production dependencies make the default set, where it is not the folder
   * beside `node_modules`: a workspace package, when the workspace root's `node_modules` is instrumented
   * for it. A root's own package.json usually declares none of them.
   *
   * Several applications where one `node_modules` serves them all (a workspace root's, for every workspace
   * package whose build instruments it): the default set is the union of their production dependencies,
   * so a run for one leaves out nothing another needs.
   */
  appDir?: string | readonly string[];
  /** Report what would change without writing anything. */
  dryRun?: boolean;
  /**
   * The packages the API's advisory lookup added to the bundled advisory list (`resolveAdvisoryList`):
   * they join `profile:advisories` and the default patch sites, and those of the `return` tier get return
   * probes. Unset is the bundled list alone.
   */
  advisoryList?: AdvisoryList;
}

export interface DiskProbeResult {
  /** The `node_modules` folders walked. */
  roots: string[];
  /** Files instrumented by this run. */
  instrumented: number;
  /** Probes those files carry. */
  probes: number;
  /** Files that already carried probes. */
  already: number;
  /** Files with nothing to instrument, that do not parse, are not UTF-8, or belong to no package. */
  unchanged: number;
  /** Files that could not be written (read-only file systems, permissions). */
  failed: string[];
  /**
   * Files instrumented earlier with other settings (include, exclude, patch sites, return probes) keep
   * the probes they had: `probes restore` first, for the new settings to apply to them.
   */
  settingsChanged: boolean;
  /**
   * Packages whose files carried probes from an earlier run, re-instrumented from their originals because
   * the advisory list now gives them a higher tier (patch sites, return probes).
   */
  raised: string[];
  /**
   * Packages the advisory list gives a higher tier whose files could not all be planned again (an
   * original no longer kept, or not matching its hash) or written: their tier is not recorded, so the
   * next run tries again.
   */
  raiseFailed: string[];
  /** Packages named for patch sites that no `node_modules` here holds. */
  patchSitesMissing: string[];
}

/**
 * Instrument the dependency scripts under `dir/node_modules` (or under `dir` itself when it is a
 * `node_modules` folder). Symlinked folders are not followed, so a pnpm layout is walked once, through
 * `node_modules/.pnpm` (Bun's isolated installs through `.bun`, Deno's through `.deno`); Yarn Plug'n'Play
 * zips are not on disk as files and are not touched.
 */
export function instrumentOnDisk(dir: string, options: DiskProbeOptions = {}): DiskProbeResult {
  const roots = nodeModulesRoots(dir);
  const result: DiskProbeResult = { roots, instrumented: 0, probes: 0, already: 0, unchanged: 0, failed: [], settingsChanged: false, raised: [], raiseFailed: [], patchSitesMissing: [] };
  // Patch sites everywhere by default where every dependency is instrumented: a Node server that loads
  // them from node_modules, where their size costs nothing. A narrower set (profiles, named packages)
  // may be read by a bundler (Next.js middleware, an edge build), where the two tiers keep bundles small.
  // Next.js bundles middleware for the edge from these files, so its runs keep the two tiers.
  const include = options.include;
  const nextjs = Array.isArray(include) && include.some((e) => e === 'profile:nextjs' || e === 'profile:next-externals');
  const patchSites = options.patchSites ?? (include === undefined || (include.includes('*') && !nextjs) ? true : undefined);
  const settings = JSON.stringify({
    include: options.include ?? null,
    exclude: options.exclude ?? [],
    patchSites: patchSites ?? null,
    returnProbes: options.returnProbes ?? null,
    trivialFunctions: options.trivialFunctions === true,
  });
  // The advisory list is not one of the settings: it changes from build to build (the API, the cache, the
  // bundled list), and a package it raises is re-instrumented below instead.
  const advisories = options.advisoryList?.packages ?? [];
  const named = new Set(Array.isArray(options.patchSites) ? options.patchSites.filter((e) => /^(?:@[^/]+\/)?[^/*:]+$/.test(e)) : []);
  if (roots.length > 0 && !compiler()) throw new Error('the TypeScript compiler could not be loaded; install the `typescript` package');
  for (const root of roots) {
    // The default set: the production dependencies, framework internals left out unless named.
    const production = productionPackages(root, options.appDir);
    const include = Array.isArray(options.include) && options.include.includes(NEXT_EXTERNALS)
      ? options.include.flatMap((entry) => (entry === NEXT_EXTERNALS ? nextExternals(root, production) : [entry]))
      : options.include;
    const selects = fileFilter(include, options.exclude, production ? [...production].filter((n) => !FRAMEWORK_PACKAGES.includes(n)) : ['*'], advisories);
    const patches = patchSiteFilter(patchSites, advisories);
    const release = options.dryRun ? () => {} : lock(root);
    try {
      if (!options.dryRun) mkdirSync(join(root, DISK_JOURNAL_DIR), { recursive: true });
    } catch (error) {
      release();
      throw error;
    }
    let earlier: string | null = null;
    try {
      earlier = readFileSync(join(root, DISK_JOURNAL_DIR, SETTINGS_FILE), 'utf8');
    } catch {
      // Nothing instrumented here yet, or by a version that kept no settings.
    }
    const alreadyBefore = result.already;
    // Packages the list gives a higher tier than any earlier run here did. Their instrumented files are
    // planned again from their originals, where the settings are the ones they were instrumented with.
    const tiers = readTiers(root);
    const raised = new Set<string>(earlier === null || earlier === settings
      ? [...(options.advisoryList?.packages ?? []).filter((n) => !tiers.packages.has(n)), ...(options.advisoryList?.returnProbes ?? []).filter((n) => !tiers.returnProbes.has(n))]
      : []);
    let journal: Map<string, string> | null = null;
    const raisedHere = new Set<string>();
    // Raised packages with a file left at its earlier tier: their tier is kept out of the record.
    const leftBehind = new Set<string>();
    // Recorded packages with a fresh original (a reinstall put it back) instrumented below their recorded tier
    // here: the record no longer holds for their files, so it is dropped and the next run with the list
    // plans them again.
    const stale = { packages: new Set<string>(), returnProbes: new Set<string>() };
    try {
      for (const file of scripts(root)) {
        const found = packageFileOf(file);
        if (found !== null) named.delete(found.name);
        if (found === null || found.name.startsWith('.') || !selects(found.name, found.rel)) continue;
        const name = found.name;
        let bytes: Buffer;
        try {
          bytes = readFileSync(file);
        } catch {
          // A file of a package being raised that cannot be read now is left at its earlier tier: the raise
          // is incomplete, so the package is not recorded and the next run tries it again.
          if (raised.has(name)) {
            result.failed.push(file);
            leftBehind.add(name);
          }
          continue;
        }
        const returnProbes = returnProbesFor(name, options.returnProbes, options.advisoryList?.returnProbes);
        if (bytes.includes(MARKER)) {
          const again = raised.has(name) ? replan(root, file, bytes, (journal ??= readJournal(root)), { returnProbes, trivialFunctions: options.trivialFunctions === true, patchSites: patches(found.name, found.rel) }) : SAME;
          if (again === SAME) {
            result.already++;
            continue;
          }
          if (again === REPLAN_FAILED) {
            result.already++;
            leftBehind.add(name);
            continue;
          }
          result.instrumented++;
          result.probes += again.probes;
          raisedHere.add(name);
          if (options.dryRun) continue;
          try {
            replaceFile(file, again.code);
          } catch {
            result.failed.push(file);
            leftBehind.add(name);
          }
          continue;
        }
        const source = utf8(bytes);
        let plan;
        try {
          plan = source === null ? null : planProbes(source, { file, returnProbes, trivialFunctions: options.trivialFunctions === true, patchSites: patches(found.name, found.rel) });
        } catch {
          plan = null;
        }
        if (!plan || source === null || plan.prefix.startsWith('(unknown)@')) {
          result.unchanged++;
          continue;
        }
        const code = renderPlan(source, plan, { prelude: 'inline', names: 'inline' }).code;
        result.instrumented++;
        result.probes += plan.probes.length;
        if (options.dryRun) continue;
        try {
          // The file carries no probes, so this is its original, even where a reinstall replaced one the
          // journal already kept. It is recorded before the file changes.
          const hash = keepOriginal(root, bytes);
          appendFileSync(join(root, DISK_JOURNAL_DIR, JOURNAL_FILE), `${JSON.stringify({ file: relative(root, file).split(sep).join('/'), hash })}\n`);
          replaceFile(file, code);
          if (tiers.packages.has(name) && !advisories.includes(name)) stale.packages.add(name);
          if (tiers.returnProbes.has(name) && !returnProbes) stale.returnProbes.add(name);
        } catch {
          result.failed.push(file);
        }
      }
      if (earlier !== null && earlier !== settings && result.already > alreadyBefore) result.settingsChanged = true;
      if (!options.dryRun && (earlier === null || (earlier !== settings && !result.settingsChanged)) && existsSync(join(root, DISK_JOURNAL_DIR))) {
        // What the files here were instrumented with, for a later run to compare with. Kept as it was while
        // files with the earlier settings remain: `probes restore` clears it.
        writeFileSync(join(root, DISK_JOURNAL_DIR, SETTINGS_FILE), settings);
      }
      const staleFound = stale.packages.size > 0 || stale.returnProbes.size > 0;
      if (!options.dryRun && (raised.size > 0 || staleFound) && existsSync(join(root, DISK_JOURNAL_DIR))) {
        // Every tier given so far: a package the list drops keeps the probes it has, and is not planned again.
        // A package with a file left at its earlier tier is not recorded, so the next run plans it again, and
        // nor is one whose fresh original was instrumented below its tier here.
        const recorded = (names: string[] | undefined) => (names ?? []).filter((n) => !leftBehind.has(n));
        const kept = (earlier: Set<string>, dropped: Set<string>) => [...earlier].filter((n) => !dropped.has(n));
        writeTiers(root, {
          packages: [...new Set([...kept(tiers.packages, stale.packages), ...(raised.size > 0 ? recorded(options.advisoryList?.packages) : [])])].sort(),
          returnProbes: [...new Set([...kept(tiers.returnProbes, stale.returnProbes), ...(raised.size > 0 ? recorded(options.advisoryList?.returnProbes) : [])])].sort(),
        });
      }
      for (const name of raisedHere) if (!leftBehind.has(name) && !result.raised.includes(name)) result.raised.push(name);
      for (const name of leftBehind) if (!result.raiseFailed.includes(name)) result.raiseFailed.push(name);
    } finally {
      release();
    }
  }
  result.patchSitesMissing = [...named];
  return result;
}

/** What one application's `probes instrument` asks for: the settings that decide what carries which probes. */
export interface AppProbeSettings {
  include?: string[] | '*';
  exclude?: string[];
  returnProbes?: boolean | string[];
  patchSites?: boolean | string[];
}

const unique = (lists: readonly (readonly string[])[]): string[] => [...new Set(lists.flat())];

/**
 * The settings that give every application what its own settings would, where one `node_modules` serves
 * them all (a workspace root's): every package or profile any of them includes (`*` for one that sets
 * none, its default set), every exclude (a file shared by all must not carry what one of them leaves
 * out), return probes and patch sites wherever any of them asks for them. Patch sites left to their
 * default stay so: with the Next.js profile among the includes, that keeps the two tiers Next.js needs.
 */
export function unionProbeSettings(all: readonly AppProbeSettings[]): AppProbeSettings {
  if (all.length === 1) return all[0]!;
  const out: AppProbeSettings = {};
  if (all.some((one) => one.include === '*')) out.include = '*';
  else if (all.some((one) => one.include !== undefined)) out.include = unique(all.map((one) => (one.include as string[] | undefined) ?? ['*']));
  if (all.some((one) => one.exclude !== undefined)) out.exclude = unique(all.map((one) => one.exclude ?? []));
  const lists = <T extends boolean | string[] | undefined>(values: T[], unset: readonly string[] | null): boolean | string[] | undefined => {
    if (values.some((v) => v === true)) return true;
    const named = values.filter((v): v is T & string[] => Array.isArray(v));
    // An explicit false is that application's own: another's setting still applies to the files it needs.
    if (named.length > 0) return unique([...named, ...(unset !== null && values.some((v) => v === undefined) ? [unset] : [])]);
    if (values.some((v) => v === undefined)) return undefined;
    return values.length > 0 ? false : undefined;
  };
  // Unset return probes are the default packages, which a list adds anyway.
  const returnProbes = lists(all.map((one) => one.returnProbes), []);
  if (returnProbes !== undefined) out.returnProbes = returnProbes;
  // Some put patch sites everywhere (an `--all` or `*` include, or `--patch-sites` everywhere), others keep
  // tiers (Next.js, whose bundles read these files, or a named set): a shared package keeps the tiers, and
  // the workspace reconcile gives patch sites everywhere only to the packages only the first ones use. An
  // explicit false is that application's own, as above, and narrows nothing.
  const wide = all.map(patchSitesEverywhere);
  const tiered = all.filter((one, i) => !wide[i] && one.patchSites !== false);
  if (wide.some(Boolean) && tiered.length > 0) {
    out.patchSites = unique(tiered.map((one) => (Array.isArray(one.patchSites) ? one.patchSites : DEFAULT_PATCH_SITES)));
    return out;
  }
  const patchSites = lists(all.map((one) => one.patchSites), DEFAULT_PATCH_SITES);
  if (patchSites !== undefined) out.patchSites = patchSites;
  return out;
}

/**
 * Whether one application's settings put patch sites in every file they instrument, as `instrumentOnDisk`
 * decides where they name none: where every dependency is instrumented and the Next.js profile is not
 * among the includes.
 */
export function patchSitesEverywhere(settings: AppProbeSettings): boolean {
  if (Array.isArray(settings.patchSites)) return settings.patchSites.includes('*');
  if (settings.patchSites !== undefined) return settings.patchSites === true;
  const include = settings.include;
  const nextjs = Array.isArray(include) && include.some((e) => e === 'profile:nextjs' || e === 'profile:next-externals');
  return include === undefined || (include.includes('*') && !nextjs);
}

/**
 * The production dependencies of the application at `app` (its dependencies and theirs), as the default set
 * reads them in the `node_modules` at `dir`; null where that is every package (no package.json, Deno).
 */
export function appProductionPackages(dir: string, app: string): Set<string> | null {
  const root = nodeModulesRoots(dir)[0];
  return root === undefined ? null : productionPackages(root, resolve(app));
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((e) => typeof e === 'string');

/** A record's entry as settings, only in the shapes a run writes; null for anything else. */
function recorded(one: unknown): AppProbeSettings | null {
  if (one === null || typeof one !== 'object' || Array.isArray(one)) return null;
  const { include, exclude, returnProbes, patchSites } = one as Record<string, unknown>;
  if (include !== undefined && include !== '*' && !strings(include)) return null;
  if (exclude !== undefined && !strings(exclude)) return null;
  if (returnProbes !== undefined && typeof returnProbes !== 'boolean' && !strings(returnProbes)) return null;
  if (patchSites !== undefined && typeof patchSites !== 'boolean' && !strings(patchSites)) return null;
  return {
    ...(include !== undefined ? { include } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(returnProbes !== undefined ? { returnProbes } : {}),
    ...(patchSites !== undefined ? { patchSites } : {}),
  };
}

/**
 * One application's entry in the record: the `probes instrument` step its scripts held when it ran, and
 * the settings that run used. An entry whose step has changed since (the installer rewrote it, or it was
 * taken out) no longer says what the application asks for.
 */
export interface AppRecord {
  step: string | null;
  settings: AppProbeSettings;
  /**
   * What the API's advisory lookup added for the application in that run (`AdvisoryList`), with the
   * lockfiles it was looked up for (`lockfileDigest`): it holds while those are unchanged, and an install
   * that changes them leaves it out until the application's next build looks again.
   */
  advisory?: RecordedAdvisories;
}

export interface RecordedAdvisories {
  lockfile: string;
  packages: string[];
  returnProbes: string[];
  /**
   * Until when it holds, for a lookup that gave nothing: an advisory published since is looked up again.
   * A list with packages holds while its lockfiles are unchanged.
   */
  expires?: number;
}

type AppsRecord = { version: 2; apps: Record<string, unknown> };

function readApps(root: string): AppsRecord {
  try {
    const parsed = JSON.parse(readFileSync(join(root, APPS_FILE), 'utf8')) as AppsRecord;
    if (parsed?.version === 2 && parsed.apps !== null && typeof parsed.apps === 'object' && !Array.isArray(parsed.apps)) return parsed;
  } catch {
    // None yet, or one this version does not read: start again.
  }
  return { version: 2, apps: {} };
}

/** A record's entry, only in the shape a run writes; null for anything else. */
function recordedEntry(one: unknown): AppRecord | null {
  if (one === null || typeof one !== 'object' || Array.isArray(one)) return null;
  const { step, settings, advisory } = one as Record<string, unknown>;
  if (step !== null && typeof step !== 'string') return null;
  const kept = recorded(settings);
  if (kept === null) return null;
  const entry: AppRecord = { step, settings: kept };
  if (advisory !== undefined) {
    const { lockfile, packages, returnProbes, expires } = (advisory ?? {}) as Record<string, unknown>;
    if (typeof lockfile !== 'string' || !strings(packages) || !strings(returnProbes)) return null;
    if (expires !== undefined && (typeof expires !== 'number' || !Number.isFinite(expires))) return null;
    entry.advisory = { lockfile, packages, returnProbes, ...(expires !== undefined ? { expires } : {}) };
  }
  return entry;
}

/** An application's folder as the record names it: relative to the folder that holds `node_modules` (`.` for that folder). */
const appKey = (root: string, app: string) => relative(dirname(root), resolve(app)).split(sep).join('/') || '.';

/** Change the record of every `node_modules` at `dir`, under its lock, replacing the file whole. */
function changeApps(dir: string, change: (apps: Record<string, unknown>, root: string) => boolean): void {
  for (const root of nodeModulesRoots(dir)) {
    const release = lock(root);
    try {
      const record = readApps(root);
      if (!change(record.apps, root)) continue;
      const temp = join(root, `${APPS_FILE}.${process.pid}.tmp`);
      writeFileSync(temp, `${JSON.stringify(record)}\n`);
      renameSync(temp, join(root, APPS_FILE));
    } finally {
      release();
    }
  }
}

/**
 * Keep what `app`'s `probes instrument` asked for in the `node_modules` at `dir`, for every later run there:
 * a build of another application that shares the folder instruments it with these settings too, and so
 * does a run after `probes restore`, which leaves the record in place (it is beside the journal folder,
 * not in it).
 */
export function recordProbeSettings(dir: string, app: string, entry: AppRecord): void {
  changeApps(dir, (apps, root) => {
    apps[appKey(root, app)] = entry;
    return true;
  });
}

/** Take the entries of `apps` out of the record at `dir`: their steps are gone, and what they asked for with them. */
export function forgetProbeSettings(dir: string, apps: readonly string[]): void {
  changeApps(dir, (record, root) => {
    let changed = false;
    for (const app of apps) {
      const key = appKey(root, app);
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        delete record[key];
        changed = true;
      }
    }
    return changed;
  });
}

/** What `app` last asked for in the `node_modules` at `dir` (see `recordProbeSettings`); null where nothing usable is recorded. */
export function recordedProbeSettings(dir: string, app: string, records?: Map<string, unknown>): AppRecord | null {
  for (const root of nodeModulesRoots(dir)) {
    // Read once per folder for whoever passes `records` (one command, every application in it).
    let record = records?.get(root) as AppsRecord | undefined;
    if (record === undefined) {
      record = readApps(root);
      records?.set(root, record);
    }
    const key = appKey(root, app);
    const entry = Object.prototype.hasOwnProperty.call(record.apps, key) ? recordedEntry(record.apps[key]) : null;
    if (entry !== null) return entry;
  }
  return null;
}

/** Put back every file `instrumentOnDisk` changed under `dir`, and remove the journal. Returns how many. */
export function restoreOnDisk(dir: string): { restored: number; failed: string[] } {
  const out = { restored: 0, failed: [] as string[] };
  for (const root of nodeModulesRoots(dir)) {
    if (!existsSync(join(root, DISK_JOURNAL_DIR))) continue;
    const release = lock(root);
    let failed = false;
    try {
      // Another run may have restored this folder while this one waited for nothing: read it again.
      if (!existsSync(join(root, DISK_JOURNAL_DIR))) continue;
      for (const [rel, hash] of readJournal(root)) {
        const file = join(root, ...rel.split('/'));
        try {
          // Only a path inside this folder, and only from an original whose content still matches its hash.
          if (!resolve(file).startsWith(resolve(root) + sep)) throw new Error('outside');
          // A file a reinstall has since replaced, or one an interrupted run never reached, carries no
          // probes and is already what should be there.
          if (!existsSync(file) || !readFileSync(file).includes(MARKER)) continue;
          const original = readOriginal(root, hash);
          if (sha256(original) !== hash) throw new Error('changed');
          replaceFile(file, original);
          out.restored++;
        } catch {
          failed = true;
          out.failed.push(file);
        }
      }
      if (!failed) {
        holdForTest('PATCHSTACK_PROBES_TEST_HOLD_RESTORE');
        rmSync(join(root, DISK_JOURNAL_DIR), { recursive: true, force: true });
      }
    } finally {
      release();
    }
  }
  return out;
}

/**
 * The original of a file `probes instrument` changed, for builds that must not carry probes (a browser
 * bundle). Null for any other file, or where the original is gone or does not match its hash.
 */
export function onDiskOriginal(file: string): string | null {
  const found = originalAt(resolve(file));
  if (found !== undefined) return found;
  // A build that keeps symlinks (pnpm's layout, `preserveSymlinks`) names the file by its link; the
  // journal holds the path `probes instrument` found it at, which is the real one.
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return null;
  }
  return real === resolve(file) ? null : originalAt(real) ?? null;
}

/**
 * What a browser build takes for `file`, which it read carrying probes: the original, or, where another
 * run restored the file since it was read (and may have removed the journal with it), what is there now.
 * Where a run instruments it again in between, it looks again, three times in all. Null where neither
 * is found.
 */
export function browserOriginal(file: string): string | null {
  for (let attempt = 0; attempt < 3; attempt++) {
    const original = onDiskOriginal(file);
    if (original !== null) return original;
    let now: Buffer;
    try {
      now = readFileSync(file);
    } catch {
      return null;
    }
    if (!now.includes(MARKER)) return now.toString('utf8');
  }
  return null;
}

/** The original of `file` from the journal of a node_modules folder above it; undefined where none has it. */
function originalAt(file: string): string | null | undefined {
  try {
    const parts = file.split(sep);
    for (let i = parts.length - 2; i >= 0; i--) {
      if (parts[i] !== 'node_modules') continue;
      const root = parts.slice(0, i + 1).join(sep) || sep;
      const rel = parts.slice(i + 1).join('/');
      // A journal read just before another run appended this file's line can carry the same mtime on a
      // file system that keeps coarse times: read it again before deciding the file has no original.
      const hash = journalFor(root)?.get(rel) ?? journalFor(root, true)?.get(rel);
      if (!hash) continue;
      // A reinstall since may have put a new file there, which is what the build should take.
      if (!readFileSync(file).includes(MARKER)) return null;
      const original = readOriginal(root, hash);
      return sha256(original) === hash ? original.toString('utf8') : null;
    }
  } catch {
    return null; // No original to give.
  }
  return undefined;
}

/**
 * Where `probes instrument` works for `dir`: its own node_modules, and, in a workspace, the root's, where
 * the package manager hoists most dependencies, and the node_modules of each workspace library the app
 * needs at run time, where a library keeps the copies it does not share (another version than the one
 * hoisted). Only an ancestor that declares workspaces counts, never any folder above that happens to hold
 * a node_modules. One folder is named once, however it is reached. The build plugins look for
 * instrumented files in the same places, so an app whose dependencies are all hoisted to the root, or
 * kept by a library, gets the originals too.
 */
export function instrumentTargets(dir: string): string[] {
  const targets = baseTargets(dir);
  const seen = new Set(targets.map(realDir));
  for (const library of linkedLibraries(dir)) {
    const real = realDir(library);
    if (seen.has(real)) continue;
    seen.add(real);
    targets.push(library);
  }
  return targets;
}

/** `dir`'s own node_modules folder and its workspace root's: the targets that need no package read. */
function baseTargets(dir: string): string[] {
  const own = existsSync(join(resolve(dir), 'node_modules')) ? [dir] : [];
  const up = declaringWorkspace(dir);
  if (up === null) return own.length > 0 ? own : [dir];
  const targets = existsSync(join(up, 'node_modules')) ? [...own, up] : own;
  return targets.length > 0 ? targets : [dir];
}

/**
 * The nearest folder above `dir` (up to 8 levels) that declares workspaces, in its package.json or a
 * pnpm-workspace.yaml; null where none does.
 */
function declaringWorkspace(dir: string): string | null {
  for (let up = dirname(resolve(dir)), i = 0; up !== dirname(up) && i < 8; up = dirname(up), i++) {
    if (declaresWorkspaces(up)) return up;
  }
  return null;
}

function declaresWorkspaces(dir: string): boolean {
  if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return true;
  try {
    return (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { workspaces?: unknown }).workspaces !== undefined;
  } catch {
    return false; // No package.json there, or not one this reads.
  }
}

/**
 * Whether `dir` is a workspace root or inside one: it, or a folder above it, declares workspaces. Other
 * apps of the workspace instrument and restore the node_modules folders it shares with them at any time,
 * so what is on disk when its build starts says nothing about later. Reads no journal.
 */
export function inWorkspace(dir: string = process.cwd()): boolean {
  return declaresWorkspaces(resolve(dir)) || declaringWorkspace(dir) !== null;
}

/**
 * The workspace libraries `dir`'s application needs at run time that keep a node_modules folder of their
 * own: the packages of its production dependency closure that resolve, through a link, to a folder
 * outside every node_modules and that are members of the workspace `dir` belongs to (their real path
 * under the workspace root, and one of the packages it declares). Their real paths.
 *
 * A link to a folder outside the workspace (a checkout elsewhere on the machine, linked with `npm link`
 * or a `file:` path) is never a target: `probes instrument` changes only folders the workspace declares.
 * Such a library is instrumented by naming it: `probes instrument <its folder>` and `probes restore <its
 * folder>`.
 */
function linkedLibraries(dir: string): string[] {
  const base = resolve(dir);
  const root = declaringWorkspace(base);
  if (root === null) return [];
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return [];
  }
  const own = realDir(base);
  const out: string[] = [];
  let members: Set<string> | null = null;
  for (const found of resolvedClosure(base, runtimeDependencies(manifest)).dirs) {
    if (found === own || found.split(sep).includes('node_modules')) continue;
    if (!existsSync(join(found, 'node_modules'))) continue;
    members ??= workspaceMembers(root);
    if (members.has(found)) out.push(found);
  }
  return out;
}

/** The real folders of the packages the workspace at `root` declares, each under the root's real path. */
function workspaceMembers(root: string): Set<string> {
  const top = realDir(root);
  const inside = (real: string) => real.startsWith(top.endsWith(sep) ? top : top + sep);
  const out = new Set<string>();
  for (const member of workspacePackageDirs(root)) {
    const real = realDir(member);
    if (inside(real)) out.add(real);
  }
  return out;
}

/**
 * Put back what `probes instrument` changed wherever it works for `dir` (see `instrumentTargets`): in a
 * workspace package, the root's node_modules too, where hoisted dependencies live. Every target is tried;
 * a target that cannot be restored (its lock held, a file that cannot be written) is named in `errors`.
 * Several directories (an app and its workspace packages) put back every target of each, once.
 */
export function restoreTargetsOnDisk(dir: string | readonly string[]): { restored: number; failed: string[]; errors: string[] } {
  const out = { restored: 0, failed: [] as string[], errors: [] as string[] };
  const targets = new Map<string, string>();
  for (const one of typeof dir === 'string' ? [dir] : dir) {
    for (const target of instrumentTargets(one)) if (!targets.has(realDir(target))) targets.set(realDir(target), target);
  }
  for (const target of targets.values()) {
    try {
      const one = restoreOnDisk(target);
      out.restored += one.restored;
      out.failed.push(...one.failed);
    } catch (error) {
      out.errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return out;
}

function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/**
 * Whether `probes instrument` has changed files in a `node_modules` folder it works on for `dir`: its own,
 * its workspace root's, or a workspace library's it needs.
 */
export function instrumentedOnDisk(dir: string = process.cwd()): boolean {
  const journalled = (target: string) => existsSync(join(resolve(target), 'node_modules', DISK_JOURNAL_DIR, JOURNAL_FILE));
  // The folders that need no package read first: where an app is instrumented, they say so.
  return baseTargets(dir).some(journalled) || linkedLibraries(dir).some(journalled);
}

const journals = new Map<string, { mtimeMs: number; entries: Map<string, string> } | null>();

function journalFor(root: string, fresh = false): Map<string, string> | null {
  const path = join(root, DISK_JOURNAL_DIR, JOURNAL_FILE);
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return null;
  }
  const known = journals.get(root);
  if (!fresh && known && known.mtimeMs === mtimeMs) return known.entries;
  const entries = readJournal(root);
  journals.set(root, { mtimeMs, entries });
  return entries;
}

function nodeModulesRoots(dir: string): string[] {
  const at = resolve(dir);
  if (basename(at) === 'node_modules') return existsSync(at) ? [at] : [];
  const nested = join(at, 'node_modules');
  return existsSync(nested) ? [nested] : [];
}

const NEXT_EXTERNALS = 'profile:next-externals';

/**
 * What `profile:next-externals` stands for under `root`: the production dependencies that Next.js keeps
 * out of its server build — its default `serverExternalPackages`, from the installed Next.js where it can
 * be read and from the list known to this version — and the packages those load in turn. Framework
 * internals and build tools are left out. Empty where the app does not depend on Next.js.
 */
function nextExternals(root: string, production: Set<string> | null): string[] {
  const next = resolvePackage(dirname(root), 'next');
  if (next === null) return [];
  const listed = new Set(NEXT_DEFAULT_EXTERNALS);
  for (const name of ['server-external-packages.jsonc', 'server-external-packages.json']) {
    try {
      // JSON with line comments: Next.js 15 and later. A package name never holds `//`.
      const text = readFileSync(join(next, 'dist', 'lib', name), 'utf8').replace(/\/\/.*$/gm, '').replace(/,(\s*\])/, '$1');
      for (const entry of JSON.parse(text) as unknown[]) if (typeof entry === 'string') listed.add(entry);
      break;
    } catch {
      // Not in this version; the known list stands.
    }
  }
  for (const tool of NEXT_EXTERNAL_TOOLS) listed.delete(tool);
  const used = [...listed].filter((name) => production === null || production.has(name));
  const closure = dependencyClosure(dirname(root), used);
  return [...closure].filter((name) => !FRAMEWORK_PACKAGES.includes(name) && !NEXT_EXTERNAL_TOOLS.includes(name) && (production === null || production.has(name)));
}

/**
 * The names of the packages the application needs at run time: `dependencies`, `optionalDependencies`
 * and `peerDependencies` of the package.json beside `node_modules` (or in `appDir`), and theirs, resolved
 * the way Node resolves them. Null where there is no such package.json, which means every package. Null
 * too for a Deno project (a `deno.json` or `deno.jsonc` there): Deno puts in `node_modules` only the npm
 * packages the app imports, through its import map, its package.json or `npm:` specifiers in its source,
 * so every one of them is the app's.
 */
function productionPackages(root: string, appDir?: string | readonly string[]): Set<string> | null {
  if (typeof appDir === 'object') {
    // Every application's: one that needs every package (no package.json, or Deno) makes it every package.
    const union = new Set<string>();
    for (const one of new Set(appDir.map((d) => resolve(d)))) {
      const names = productionPackages(root, one);
      if (names === null) return null;
      for (const name of names) union.add(name);
    }
    return union;
  }
  const base = appDir ?? dirname(root);
  if (existsSync(join(base, 'deno.json')) || existsSync(join(base, 'deno.jsonc'))) return null;
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  return dependencyClosure(base, runtimeDependencies(manifest));
}

function runtimeDependencies(pkg: Record<string, unknown>): string[] {
  return [
    ...Object.keys((pkg.dependencies as object | undefined) ?? {}),
    ...Object.keys((pkg.optionalDependencies as object | undefined) ?? {}),
    ...Object.keys((pkg.peerDependencies as object | undefined) ?? {}),
  ];
}

/** `start` and every package they need at run time, resolved from `from` the way Node resolves them. */
function dependencyClosure(base: string, start: readonly string[]): Set<string> {
  return resolvedClosure(base, start).names;
}

/** `dependencyClosure`'s names, and the real folders they resolved to. */
function resolvedClosure(base: string, start: readonly string[]): { names: Set<string>; dirs: Set<string> } {
  const names = new Set<string>();
  const seen = new Set<string>();
  const queue: Array<[string, string]> = start.map((name) => [base, name]);
  while (queue.length > 0) {
    const [from, name] = queue.pop()!;
    const dir = resolvePackage(from, name);
    names.add(name);
    if (dir === null || seen.has(dir)) continue;
    seen.add(dir);
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
      for (const dep of runtimeDependencies(pkg)) queue.push([dir, dep]);
    } catch {
      // A package without a readable package.json brings nothing else in.
    }
  }
  return { names, dirs: seen };
}

/** Where `name` resolves from `from`, through `node_modules` folders up the tree; its real path. */
function resolvePackage(from: string, name: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', ...name.split('/'));
    if (existsSync(join(candidate, 'package.json'))) {
      try {
        return realpathSync(candidate);
      } catch {
        return null;
      }
    }
    if (dirname(dir) === dir) return null;
  }
}

/** The dot folders under `node_modules` that are package stores: `<name>@<version>/node_modules/<name>`. */
const STORES = new Set(['.pnpm', '.bun', '.deno']);

/** Every script below a `node_modules` folder, without following symlinks or entering tool folders. */
function* scripts(root: string): Generator<string> {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        // Dot folders hold tool output (`.cache`, `.vite`, our own journal), except the package stores of
        // pnpm, Bun's isolated installs and Deno's node_modules folder, which hold the packages themselves.
        if (entry.name.startsWith('.') && !STORES.has(entry.name)) continue;
        stack.push(path);
      } else if (entry.isFile() && SCRIPT.test(entry.name)) {
        yield path;
      }
    }
  }
}

/** The text of a file that is valid UTF-8, its byte order mark kept; null for any other bytes. */
function utf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Write `content` to a new file beside `file` and move it over `file`, keeping its mode and, when run as
 * root, its owner. The new file is created exclusively, so nothing already at its path (a link placed
 * there) is written through.
 */
function replaceFile(file: string, content: string | Buffer): void {
  const stat = statSync(file);
  const mode = stat.mode & 0o777;
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.patchstack-tmp`;
  try {
    writeFileSync(temp, content, { mode, flag: 'wx' });
    chmodSync(temp, mode);
    if (typeof process.getuid === 'function' && process.getuid() === 0) chownSync(temp, stat.uid, stat.gid);
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * For tests only: where the variable names a folder, say `ready` there and wait until it holds `go`, so a
 * test can start a second run at this exact point. Does nothing otherwise.
 */
function holdForTest(variable: string): void {
  const at = process.env[variable];
  if (!at) return;
  writeFileSync(join(at, 'ready'), String(process.pid));
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 6000 && !existsSync(join(at, 'go')); i++) Atomics.wait(wait, 0, 0, 10);
}

/**
 * Take the folder's lock, or say who holds it. Returns the release. A lock left by a run that died (its
 * process is gone) is taken over.
 */
function lock(root: string): () => void {
  const path = join(root, LOCK_FILE);
  let fd: number | undefined;
  for (let attempt = 0; fd === undefined; attempt++) {
    try {
      fd = openSync(path, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt === 0 && !holderAlive(path)) {
        rmSync(path, { force: true });
        continue;
      }
      throw new Error(`another \`probes instrument\` or \`probes restore\` is working on ${root}; if none is, remove ${path}`);
    }
  }
  try {
    writeFileSync(fd, String(process.pid));
  } finally {
    closeSync(fd);
  }
  return () => rmSync(path, { force: true });
}

function holderAlive(path: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(path, 'utf8'));
  } catch {
    return true;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive, owned by someone else.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Keeps a file's original, compressed: it is kept in the deployment's image as long as the probes are. */
function keepOriginal(root: string, bytes: Buffer): string {
  const hash = sha256(bytes);
  const dir = join(root, DISK_JOURNAL_DIR, ORIGINALS);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${hash}.gz`);
  if (!existsSync(path) && !existsSync(join(dir, hash))) writeFileSync(path, gzipSync(bytes, { level: 9 }), { flag: 'wx' });
  return hash;
}

/** A kept original: compressed, or as an earlier version kept it. Its hash is checked by the caller. */
function readOriginal(root: string, hash: string): Buffer {
  const dir = join(root, DISK_JOURNAL_DIR, ORIGINALS);
  const compressed = join(dir, `${hash}.gz`);
  if (existsSync(compressed)) return gunzipSync(readFileSync(compressed), { maxOutputLength: 256 * 1024 * 1024 });
  return readFileSync(join(dir, hash));
}

/** The advisory tiers the files here were instrumented with, over every run. */
function readTiers(root: string): { packages: Set<string>; returnProbes: Set<string> } {
  const none = { packages: new Set<string>(), returnProbes: new Set<string>() };
  try {
    const path = join(root, DISK_JOURNAL_DIR, TIERS_FILE);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 1024 * 1024) return none;
    const data = JSON.parse(readFileSync(path, 'utf8')) as { packages?: unknown; returnProbes?: unknown };
    const names = (value: unknown) => new Set(Array.isArray(value) ? value.filter((n): n is string => typeof n === 'string') : []);
    return { packages: names(data.packages), returnProbes: names(data.returnProbes) };
  } catch {
    return none;
  }
}

function writeTiers(root: string, tiers: { packages: string[]; returnProbes: string[] }): void {
  try {
    writeFileSync(join(root, DISK_JOURNAL_DIR, TIERS_FILE), JSON.stringify(tiers));
  } catch {
    // The next run plans those files again, and finds them as they should be.
  }
}

/** A file planned again that comes out as it already is. */
const SAME = Symbol('same');
/** A file that could not be planned again: its original is not kept, does not match, or does not plan. */
const REPLAN_FAILED = Symbol('replan failed');

/**
 * An instrumented file planned again from its kept original with `settings`: the new code and its probe
 * count, SAME where that changes nothing, or REPLAN_FAILED where the original is not kept, does not match
 * its hash, or no longer plans.
 */
function replan(
  root: string,
  file: string,
  current: Buffer,
  journal: Map<string, string>,
  settings: { returnProbes: boolean; trivialFunctions: boolean; patchSites: boolean },
): { code: string; probes: number } | typeof SAME | typeof REPLAN_FAILED {
  const hash = journal.get(relative(root, file).split(sep).join('/'));
  if (hash === undefined) return REPLAN_FAILED;
  try {
    const original = readOriginal(root, hash);
    if (sha256(original) !== hash) return REPLAN_FAILED;
    const source = utf8(original);
    if (source === null) return REPLAN_FAILED;
    const plan = planProbes(source, { file, ...settings });
    if (!plan || plan.prefix.startsWith('(unknown)@')) return REPLAN_FAILED;
    const code = renderPlan(source, plan, { prelude: 'inline', names: 'inline' }).code;
    return code === current.toString('utf8') ? SAME : { code, probes: plan.probes.length };
  } catch {
    return REPLAN_FAILED;
  }
}

/** The journal: each line one changed file. A later line for the same file replaces an earlier one. */
function readJournal(root: string): Map<string, string> {
  const entries = new Map<string, string>();
  try {
    const path = join(root, DISK_JOURNAL_DIR, JOURNAL_FILE);
    if (!lstatSync(path).isFile()) return entries;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line === '') continue;
      try {
        const entry = JSON.parse(line) as { file?: unknown; hash?: unknown };
        if (typeof entry.file === 'string' && typeof entry.hash === 'string' && HASH.test(entry.hash)) entries.set(entry.file, entry.hash);
      } catch {
        // A line cut off by an interrupted run: its file was not changed yet.
      }
    }
  } catch {
    // No journal yet.
  }
  return entries;
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
