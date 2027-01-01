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
// originals back for browser builds, from the journal; a file that carries the transform's header and
// whose original is not there fails the build, with the way to recover (`probes restore`). Other bundlers
// should run before `probes instrument`.
import { ruleProbePackages } from './rule-files.js';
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
import { hostname, uptime } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { packageFileOf } from './build.js';
import { FRAMEWORK_PACKAGES, NEXT_DEFAULT_EXTERNALS, NEXT_EXTERNAL_TOOLS, fileFilter, patchSiteFilter } from './include.js';
import { compiler, planProbes, renderPlan, INSTRUMENTED_HEADER, type ProbePlan } from './transform.js';
import { STUB_SOURCE } from '../protect/probes/stub.js';
import { returnProbesFor } from './advisory-packages.js';
import { workspacePackageDirs } from '../protect/install/workspaces.js';
import { starterSource } from './starter.js';
import { writeWhole } from './write-whole.js';
import type { AdvisoryList } from './advisory-list.js';

/** The Connect version, defined by the builds and the test runner from package.json. */
declare const __PATCHSTACK_CONNECT_VERSION__: string | undefined;
const CONNECT_VERSION = typeof __PATCHSTACK_CONNECT_VERSION__ === 'string' && __PATCHSTACK_CONNECT_VERSION__ !== '' ? __PATCHSTACK_CONNECT_VERSION__ : 'unknown';

/** Where the journal and the originals live, inside the `node_modules` folder they describe. */
export const DISK_JOURNAL_DIR = '.patchstack-probes';
const JOURNAL_FILE = 'journal.ndjson';
/** The starter the instrumented files load where no guard runs the probe rules (`starter.ts`); goes with the folder. */
export const DISK_STARTER_FILE = 'start.cjs';
/** The settings the files in the journal were instrumented with. */
const SETTINGS_FILE = 'settings.json';
/**
 * What the last run left instrumented, for the guard to compare with what is installed when it starts
 * (`protect/probes/staleness.js`): the Connect version that ran, each instrumented package's folder and
 * version, and the application's direct dependencies at the time.
 */
export const INVENTORY_FILE = 'inventory.json';

export interface ProbeInventory {
  /** The Connect version whose transform the files carry. */
  connect: string;
  /** Each instrumented package, by its folder relative to `node_modules`: `name@version`. */
  packages: Record<string, string>;
  /** The application's direct runtime dependencies when it ran. */
  dependencies: string[];
  /** Whether a direct dependency added since would have been instrumented by the run's settings. */
  everyDependency: boolean;
  /**
   * The application folders whose dependencies those are, relative to the folder holding `node_modules`
   * (`packages/api` in a workspace); absent where it is that folder's own package.json.
   */
  apps?: string[];
}
// The lock sits beside the journal's folder, not in it: `restore` removes that folder while it still
// holds the lock, so no other run can start in between and lose its journal.
const LOCK_FILE = `${DISK_JOURNAL_DIR}.lock`;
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
  /**
   * The applications whose site and fallback probe rules the starter records (`starter.ts`), where they are
   * not `appDir`: a build that instruments a copy of its dependencies (Nitro). Default: `appDir`.
   */
  starterFor?: readonly string[];
  /** For tests: the packages the app's probe rules target, instead of reading its rules files. */
  rulePackages?: readonly string[];
  /** Report what would change without writing anything. */
  dryRun?: boolean;
  /**
   * How long to wait for another run (a parallel build of another workspace package) to finish with the
   * folder, in milliseconds. Default: two minutes.
   */
  lockWaitMs?: number;
  /**
   * The Connect version the run records, and compares with the version the files already carrying probes
   * were instrumented by. Default: this package's version.
   */
  connectVersion?: string;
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
   * they now get a higher tier (patch sites, return probes) than the journal records for them.
   */
  raised: string[];
  /** Packages named for patch sites that no `node_modules` here holds. */
  patchSitesMissing: string[];
  /**
   * Files an earlier version instrumented with another registry stub, planned again from their originals
   * (or put back as they were, where they no longer get probes).
   */
  repaired: number;
  /** Packages re-instrumented from their originals because another Connect version instrumented them. */
  reinstrumented: string[];
}

/**
 * Instrument the dependency scripts under `dir/node_modules` (or under `dir` itself when it is a
 * `node_modules` folder). Symlinked folders are not followed, so a pnpm layout is walked once, through
 * `node_modules/.pnpm` (Bun's isolated installs through `.bun`, Deno's through `.deno`); Yarn Plug'n'Play
 * zips are not on disk as files and are not touched.
 */
export function instrumentOnDisk(dir: string, options: DiskProbeOptions = {}): DiskProbeResult {
  const roots = nodeModulesRoots(dir);
  const result: DiskProbeResult = { roots, instrumented: 0, probes: 0, already: 0, unchanged: 0, failed: [], settingsChanged: false, raised: [], patchSitesMissing: [], repaired: 0, reinstrumented: [] };
  const version = options.connectVersion ?? CONNECT_VERSION;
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
  // bundled list), and a file it gives a higher tier is re-instrumented below instead.
  const advisories = options.advisoryList?.packages ?? [];
  const named = new Set(Array.isArray(options.patchSites) ? options.patchSites.filter((e) => /^(?:@[^/]+\/)?[^/*:]+$/.test(e)) : []);
  if (roots.length > 0 && !compiler()) throw new Error('the TypeScript compiler could not be loaded; install the `typescript` package');
  for (const root of roots) {
    // The default set: the production dependencies, framework internals left out unless named.
    const production = productionPackages(root, options.appDir);
    // The packages the app's probe rules target (bundled beside its guard, or cached from Patchstack) are
    // instrumented whatever the include says, at the advisory tier: a rule finds probes where it applies.
    const rulePackages = options.rulePackages ?? ruleProbePackages(typeof options.appDir === 'object' ? options.appDir : [options.appDir ?? dirname(root)]);
    const given = Array.isArray(options.include) && options.include.includes(NEXT_EXTERNALS)
      ? options.include.flatMap((entry) => (entry === NEXT_EXTERNALS ? nextExternals(root, production) : [entry]))
      : options.include;
    const include = Array.isArray(given) && rulePackages.length > 0 ? [...new Set([...given, ...rulePackages])] : given;
    const tiered = [...new Set([...advisories, ...rulePackages])];
    // The rule packages join the default set by name, so a rule on a framework package (next, react-dom)
    // gets probes there too; the always-excluded and `--exclude` still win.
    const fallback = [...(production ? [...production].filter((n) => !FRAMEWORK_PACKAGES.includes(n)) : ['*']), ...rulePackages];
    const selects = fileFilter(include, options.exclude, fallback, tiered);
    const patches = patchSiteFilter(patchSites, tiered);
    const release = options.dryRun ? () => {} : lock(root, options.lockWaitMs ?? LOCK_WAIT_MS);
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
    // A file instrumented earlier with these settings is planned again from its kept original where it now
    // gets a higher tier (patch sites, return probes) than its journal line records. A tier only rises: a
    // package the list drops keeps the probes it has. Where its original cannot be had, the file keeps its
    // probes and the next run tries again.
    const sameSettings = earlier === null || earlier === settings;
    let journal: Map<string, JournalEntry> | null = null;
    // Files another Connect version instrumented (a journal with no inventory is from a version that kept
    // none) are planned again from their originals with this version's transform.
    const before = readInventory(root);
    const upgraded = before !== null ? before.connect !== version : existsSync(join(root, DISK_JOURNAL_DIR, JOURNAL_FILE));
    // The folder of each package whose files carry probes after this run, for the inventory.
    const carried = new Map<string, string>();
    const carries = (file: string, rel: string) => {
      const folder = relative(root, file.slice(0, file.length - rel.length - 1)).split(sep).join('/');
      if (folder !== '' && !folder.startsWith('..')) carried.set(folder, '');
    };
    try {
      // Files an earlier version instrumented with another stub, before anything else.
      result.repaired += repairStubs(root, options, (name, rel) => (selects(name, rel)
        ? { patchSites: patches(name, rel), returnProbes: returnProbesFor(name, options.returnProbes, options.advisoryList?.returnProbes) }
        : null));
      for (const file of scripts(root)) {
        const found = packageFileOf(file);
        if (found !== null) named.delete(found.name);
        if (found === null || found.name.startsWith('.') || !selects(found.name, found.rel)) continue;
        const name = found.name;
        let bytes: Buffer;
        try {
          bytes = readFileSync(file);
        } catch {
          continue;
        }
        const returnProbes = returnProbesFor(name, options.returnProbes, options.advisoryList?.returnProbes);
        const sites = patches(found.name, found.rel);
        if (bytes.includes(MARKER) && upgraded) {
          const rel = relative(root, file).split(sep).join('/');
          const had = (journal ??= readJournal(root)).get(rel);
          const tier = had === undefined ? null : { patchSites: sites || had.patchSites, returnProbes: returnProbes || had.returnProbes };
          const again = had === undefined || tier === null ? null : planFromOriginal(root, file, had.hash, { ...tier, trivialFunctions: options.trivialFunctions === true });
          if (again !== null && had !== undefined && tier !== null) {
            carries(file, found.rel);
            if (again.code === bytes.toString('utf8')) {
              result.already++;
              continue;
            }
            result.instrumented++;
            result.probes += again.probes;
            if (!result.reinstrumented.includes(name)) result.reinstrumented.push(name);
            if (options.dryRun) continue;
            try {
              replaceFile(file, again.code);
              journalLine(root, rel, had.hash, tier);
            } catch {
              result.failed.push(file);
            }
            continue;
          }
        }
        if (bytes.includes(MARKER)) {
          carries(file, found.rel);
          // Carrying an earlier stub still, its original gone (`repairStubs` did the rest): the stub alone
          // is swapped, the probes and their registration do not depend on its text.
          const swapped = swapEarlierStub(bytes);
          if (swapped !== null) {
            result.repaired++;
            if (!options.dryRun) {
              try {
                replaceFile(file, swapped);
              } catch {
                result.repaired--;
                result.failed.push(file);
              }
            }
            continue;
          }
          const rel = relative(root, file).split(sep).join('/');
          const had = sameSettings && (sites || returnProbes) ? (journal ??= readJournal(root)).get(rel) : undefined;
          if (had === undefined || ((!sites || had.patchSites) && (!returnProbes || had.returnProbes))) {
            result.already++;
            continue;
          }
          const tier = { patchSites: sites || had.patchSites, returnProbes: returnProbes || had.returnProbes };
          const again = planFromOriginal(root, file, had.hash, { ...tier, trivialFunctions: options.trivialFunctions === true });
          if (again === null || again.code === bytes.toString('utf8')) {
            // Not planned (the next run tries again), or planned to what is there: recorded at its tier.
            if (again !== null && !options.dryRun) journalLine(root, rel, had.hash, tier);
            result.already++;
            continue;
          }
          result.instrumented++;
          result.probes += again.probes;
          if (!result.raised.includes(name)) result.raised.push(name);
          if (options.dryRun) continue;
          try {
            replaceFile(file, again.code);
            journalLine(root, rel, had.hash, tier);
          } catch {
            result.failed.push(file);
          }
          continue;
        }
        const source = utf8(bytes);
        let plan;
        try {
          plan = source === null ? null : planProbes(source, { file, returnProbes, trivialFunctions: options.trivialFunctions === true, patchSites: sites });
        } catch {
          plan = null;
        }
        if (!plan || source === null || plan.prefix.startsWith('(unknown)@')) {
          result.unchanged++;
          continue;
        }
        const code = renderOnDisk(root, file, source, plan);
        carries(file, found.rel);
        result.instrumented++;
        result.probes += plan.probes.length;
        if (options.dryRun) continue;
        try {
          // The file carries no probes, so this is its original, even where a reinstall replaced one the
          // journal already kept. It is recorded before the file changes.
          const hash = keepOriginal(root, bytes);
          journalLine(root, relative(root, file).split(sep).join('/'), hash, { patchSites: plan.patchSites, returnProbes: plan.returnProbes });
          replaceFile(file, code);
        } catch {
          result.failed.push(file);
        }
      }
      if (earlier !== null && earlier !== settings && result.already > alreadyBefore) result.settingsChanged = true;
      if (!options.dryRun && existsSync(join(root, DISK_JOURNAL_DIR))) {
        writeStarter(root, options.starterFor ?? (typeof options.appDir === 'object' ? options.appDir : [options.appDir ?? dirname(root)]));
        writeInventory(root, {
          connect: version,
          packages: Object.fromEntries([...carried.keys()].sort().flatMap((folder) => {
            const id = installedPackage(join(root, ...folder.split('/')));
            return id === null ? [] : [[folder, id]];
          })),
          dependencies: directDependencies(root, options.appDir),
          everyDependency: include === undefined || include === '*' || include.includes('*'),
          ...(options.appDir === undefined ? {} : { apps: appFolders(root, options.appDir) }),
        });
      }
      if (!options.dryRun && (earlier === null || (earlier !== settings && !result.settingsChanged)) && existsSync(join(root, DISK_JOURNAL_DIR))) {
        // What the files here were instrumented with, for a later run to compare with. Kept as it was while
        // files with the earlier settings remain: `probes restore` clears it.
        writeFileSync(join(root, DISK_JOURNAL_DIR, SETTINGS_FILE), settings);
      }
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
      for (const [rel, { hash }] of readJournal(root)) {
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

/** What a browser build says, failing, when a dependency carries probes it cannot take back out. */
export const RESTORE_ADVICE =
  'Run `npx @patchstack/connect probes restore` to put the original files back (and `probes instrument` again ' +
  'after the build, for the server); if the file is still instrumented after that, reinstall its package ' +
  '(remove it from node_modules and install again).';

/**
 * A browser build read a dependency `probes instrument` changed, and the journal does not give back its
 * original: the build stops rather than ship probe code to the browser.
 */
export class ProbeOriginalError extends Error {
  constructor(readonly file: string) {
    super(`${file} carries dormant probes, and its original is not at hand for a browser build. ${RESTORE_ADVICE}`);
    this.name = 'ProbeOriginalError';
  }
}

/**
 * What a browser build takes for `file`. `source` is the content the build has for it (a loader's or
 * plugin's input). Null where that content does not carry the transform's header (`INSTRUMENTED_HEADER`):
 * the build takes it as it is. Otherwise the original from the journal, only where the file on disk is
 * still that content (the journal holds the original of what is on disk, nothing else), or the file as it
 * is now where another run restored it since the build read it. Another run may be restoring or
 * instrumenting the file meanwhile, so it looks three times. Throws a `ProbeOriginalError` where none of
 * that gives a file without probes: the build fails rather than take probes, or another file's original.
 */
export function browserOriginal(file: string, source: string): string | null {
  if (!source.includes(INSTRUMENTED_HEADER)) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    let now: string;
    try {
      now = readFileSync(file, 'utf8');
    } catch {
      break;
    }
    if (!now.includes(INSTRUMENTED_HEADER)) return now;
    if (now !== source) break;
    const original = onDiskOriginal(file);
    if (original !== null) return original;
  }
  throw new ProbeOriginalError(file);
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
      const hash = journalFor(root)?.get(rel)?.hash ?? journalFor(root, true)?.get(rel)?.hash;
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

const journals = new Map<string, { mtimeMs: number; entries: Map<string, JournalEntry> } | null>();

function journalFor(root: string, fresh = false): Map<string, JournalEntry> | null {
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

const LOCK_WAIT_MS = 120_000;

/**
 * Take the folder's lock, waiting up to `waitMs` for another run to release it, or say who holds it.
 * Returns the release. A lock left by a run that died (its process is gone) is taken over.
 */
const lock = (root: string, waitMs = 0): (() => void) => lockFolder(root, waitMs, LOCK_FILE);

export function lockFolder(root: string, waitMs: number, name: string): () => void {
  const path = join(root, name);
  const until = Date.now() + waitMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(path, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!holderAlive(path)) {
        rmSync(path, { force: true });
        continue;
      }
      if (Date.now() >= until) {
        const seconds = Math.ceil(waitMs / 1000);
        const waited = waitMs > 0 ? ` and did not finish within ${seconds} second${seconds === 1 ? '' : 's'}` : '';
        throw new Error(`another \`probes instrument\` or \`probes restore\` is working on ${root}${waited}; if none is, remove ${path}`);
      }
      Atomics.wait(pause, 0, 0, 100);
    }
  }
  try {
    writeFileSync(fd, `${process.pid}\n${hostname()}\n${bootedAt()}`);
  } finally {
    closeSync(fd);
  }
  return () => rmSync(path, { force: true });
}

/** A lock with no process id this old was left by a run that died between creating it and writing its id. */
const EMPTY_LOCK_STALE_MS = 5_000;
/**
 * A lock this old is stale whatever process id it names: in a node_modules restored from a cache, or in a
 * new container, the id can belong to an unrelated process. Longer than any run holds the lock.
 */
const LOCK_STALE_MS = 10 * 60_000;

/** When this machine started, in milliseconds since the epoch: a process id names a process only until a restart. */
const bootedAt = (): number => {
  try {
    return Math.round(Date.now() - uptime() * 1000);
  } catch {
    return 0; // A sandbox that hides it: the same for every run there.
  }
};
/** How far two readings of the boot time of one machine may differ. */
const BOOT_DRIFT_MS = 60_000;

/**
 * Whether the run that wrote the lock may still be working. The lock names its process id, machine and
 * boot time: an id from another machine (a node_modules from a cache, in a new container) or from before
 * a restart names no run, whatever process has it now.
 */
function holderAlive(path: string): boolean {
  let pid: number;
  let age: number;
  let host: string | undefined;
  let boot: number;
  try {
    const [id, name, booted] = readFileSync(path, 'utf8').trim().split('\n');
    pid = Number(id || NaN);
    host = name;
    boot = Number(booted);
    age = Date.now() - statSync(path).mtimeMs;
  } catch {
    return true;
  }
  if (age > LOCK_STALE_MS) return false;
  // Written by this version: another machine's, or this one's before it restarted.
  if (host !== undefined && (host !== hostname() || !(Math.abs(boot - bootedAt()) <= BOOT_DRIFT_MS))) return false;
  if (!Number.isSafeInteger(pid) || pid <= 0) return age <= EMPTY_LOCK_STALE_MS;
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

/**
 * The registry stub versions 0.6.1 and 0.6.2 wrote, which looked up `Object`, `String` and `globalThis` in
 * the file's own scope.
 */
const EARLIER_STUBS = [
  '(function(g){var o=Object.prototype.hasOwnProperty,d=Object.defineProperty,' +
    'p=o.call(g,"__patchstack_probes")?g.__patchstack_probes:null;if(p&&typeof p=="object"&&p.v===2)return;' +
    'p={v:2,m:[],k:{},l:[],' +
    'r:function(k,c,x,f,n,h){k=String(k);var s=x+" "+c;if(o.call(this.k,k)){if(this.k[k]!==s)this.m.push([k,c,x,-1]);return}this.k[k]=s;' +
    'try{for(var i=0;i<c;i++){var q="$ps"+k+i.toString(36);if(!o.call(g,q))d(g,q,{value:0,writable:true,configurable:true})}}catch(e){return}' +
    'this.m.push([k,c,x,f|0,n,h])},' +
    'u:function(u){this.l.push(String(u))}};' +
    'try{d(g,"__patchstack_probes",{value:p,writable:true,configurable:true})}catch(e){}})(globalThis);',
];

/** The file with an earlier stub at its prelude swapped for this version's, or null where it has none. */
function swapEarlierStub(bytes: Buffer): string | null {
  if (bytes.includes(STUB_SOURCE)) return null;
  const text = bytes.toString('utf8');
  for (const earlier of EARLIER_STUBS) {
    const at = text.indexOf(`;${earlier};`);
    if (at !== -1) return `${text.slice(0, at + 1)}${STUB_SOURCE}${text.slice(at + 1 + earlier.length)}`;
  }
  return null;
}

/**
 * Plan again, from its kept original, every journaled file that carries probes with a registry stub other
 * than this version's: an earlier stub may not run in that file (one that looked up `Object` failed in a
 * module declaring its own). A file now left out, or that no longer gets probes, gets its original back.
 * A file whose original is not there is left to `swapEarlierStub`. Returns how many files changed.
 */
function repairStubs(
  root: string,
  options: DiskProbeOptions,
  tierOf: (name: string, rel: string) => { patchSites: boolean; returnProbes: boolean } | null,
): number {
  let repaired = 0;
  const inside = resolve(root) + sep;
  for (const [rel, had] of readJournal(root)) {
    const file = resolve(root, ...rel.split('/'));
    if (!file.startsWith(inside)) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      continue;
    }
    if (!bytes.includes(MARKER) || bytes.includes(STUB_SOURCE)) continue;
    let original: Buffer;
    try {
      original = readOriginal(root, had.hash);
      if (sha256(original) !== had.hash) continue;
    } catch {
      continue;
    }
    const found = packageFileOf(file);
    const tier = found === null || found.name.startsWith('.') ? null : tierOf(found.name, found.rel);
    const again = tier === null ? null : planFromOriginal(root, file, had.hash, {
      patchSites: tier.patchSites || had.patchSites,
      returnProbes: tier.returnProbes || had.returnProbes,
      trivialFunctions: options.trivialFunctions === true,
    });
    repaired++;
    if (options.dryRun) continue;
    try {
      replaceFile(file, again === null ? original : again.code);
      if (again !== null && tier !== null) journalLine(root, rel, had.hash, { patchSites: tier.patchSites || had.patchSites, returnProbes: tier.returnProbes || had.returnProbes });
    } catch {
      // Left as it is: the next run tries again.
      repaired--;
    }
  }
  return repaired;
}

/** A file's code with its probes, the registry stub and the way to the starter beside the journal. */
function renderOnDisk(root: string, file: string, source: string, plan: ProbePlan): string {
  const starter = relative(dirname(file), join(root, DISK_JOURNAL_DIR, DISK_STARTER_FILE)).split(sep).join('/');
  return renderPlan(source, plan, { prelude: 'inline', names: 'inline', starter }).code;
}

/** Write the starter for `apps`, where it changed. A folder that takes none leaves the probes to a guard. */
function writeStarter(root: string, apps: readonly string[]): void {
  try {
    const at = join(root, DISK_JOURNAL_DIR);
    const file = join(at, DISK_STARTER_FILE);
    const source = starterSource(apps, at, '../..');
    if (source !== null && (!existsSync(file) || readFileSync(file, 'utf8') !== source)) writeWhole(file, source);
  } catch {
    // The files are instrumented as they should be.
  }
}

/**
 * `file` planned again from its kept original with `settings`: the new code and its probe count,
 * or null where the original is not kept, does not match its hash, or no longer plans.
 */
function planFromOriginal(
  root: string,
  file: string,
  hash: string,
  settings: { returnProbes: boolean; trivialFunctions: boolean; patchSites: boolean },
): { code: string; probes: number } | null {
  try {
    const original = readOriginal(root, hash);
    if (sha256(original) !== hash) return null;
    const source = utf8(original);
    const plan = source === null ? null : planProbes(source, { file, ...settings });
    if (!plan || source === null || plan.prefix.startsWith('(unknown)@')) return null;
    return { code: renderOnDisk(root, file, source, plan), probes: plan.probes.length };
  } catch {
    return null;
  }
}

/** A changed file's original, by hash, and the tier it was instrumented with. */
interface JournalEntry {
  hash: string;
  patchSites: boolean;
  returnProbes: boolean;
}

/** A journal line for a changed file: its original's hash, and the tier it was instrumented with. A later line replaces an earlier one. */
function journalLine(root: string, rel: string, hash: string, tier: { patchSites: boolean; returnProbes: boolean }): void {
  appendFileSync(join(root, DISK_JOURNAL_DIR, JOURNAL_FILE), `${JSON.stringify({ file: rel, hash, ...tier })}\n`);
}

/** The journal: each line one changed file. A later line for the same file replaces an earlier one. */
function readJournal(root: string): Map<string, JournalEntry> {
  const entries = new Map<string, JournalEntry>();
  try {
    const path = join(root, DISK_JOURNAL_DIR, JOURNAL_FILE);
    if (!lstatSync(path).isFile()) return entries;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line === '') continue;
      try {
        const entry = JSON.parse(line) as { file?: unknown; hash?: unknown; patchSites?: unknown; returnProbes?: unknown };
        if (typeof entry.file === 'string' && typeof entry.hash === 'string' && HASH.test(entry.hash)) {
          entries.set(entry.file, { hash: entry.hash, patchSites: entry.patchSites === true, returnProbes: entry.returnProbes === true });
        }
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

/** The inventory the last run here wrote, or null. */
export function readInventory(root: string): ProbeInventory | null {
  try {
    const found = JSON.parse(readFileSync(join(root, DISK_JOURNAL_DIR, INVENTORY_FILE), 'utf8')) as Partial<ProbeInventory>;
    return typeof found.connect === 'string' && found.packages !== null && typeof found.packages === 'object' ? (found as ProbeInventory) : null;
  } catch {
    return null;
  }
}

function writeInventory(root: string, inventory: ProbeInventory): void {
  try {
    writeFileSync(join(root, DISK_JOURNAL_DIR, INVENTORY_FILE), `${JSON.stringify(inventory)}\n`);
  } catch {
    // The guard then reports no staleness: the files themselves are instrumented as they should be.
  }
}

/** `name@version` of the package in `folder`, or null. */
function installedPackage(folder: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
    return typeof manifest.name === 'string' && typeof manifest.version === 'string' ? `${manifest.name}@${manifest.version}` : null;
  } catch {
    return null;
  }
}

/** The application folders a run instruments for, relative to the folder holding `root`, with `/`. */
function appFolders(root: string, appDir: string | readonly string[]): string[] {
  const list = typeof appDir === 'object' ? [...appDir] : [appDir];
  return [...new Set(list.map((dir) => relative(dirname(root), resolve(dir)).split(sep).join('/') || '.'))].sort();
}

/** The direct runtime dependencies of the application(s) a run instruments for. */
function directDependencies(root: string, appDir?: string | readonly string[]): string[] {
  const bases = typeof appDir === 'object' ? [...appDir] : [appDir ?? dirname(root)];
  const names = new Set<string>();
  for (const base of bases) {
    try {
      for (const name of runtimeDependencies(JSON.parse(readFileSync(join(base, 'package.json'), 'utf8')) as Record<string, unknown>)) names.add(name);
    } catch {
      // No manifest: nothing to compare later.
    }
  }
  return [...names].sort();
}

