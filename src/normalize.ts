import type { Manifest } from './types.js';
import { computeChains, DEFAULT_CHAIN_LIMITS, type ChainLimits, type ChainResult } from './parsers/graph.js';

export interface WirePackage {
  name: string;
  version: string;
  /**
   * Where this exact name+version is installed, repo-relative and sorted.
   *
   * The same package can be installed more than once at different versions — a workspace pinning an old
   * copy under `apps/api/node_modules`, a transitive dependency getting its own nested install. Without
   * the locations, `lodash@4.17.11` and `lodash@4.17.21` arrive as two bare pairs and nothing can say
   * WHICH one the app's own import resolves to. A consumer then has to treat every installed version as
   * if the code used it: it warns on a copy nothing reaches, or pins a rule to a route running the safe
   * one — a rule that never fires while reporting as protection.
   *
   * Node resolves an import by walking up from the importing file, so the map's import sites plus these
   * paths together answer the question. Neither half answers it alone.
   *
   * OPT-IN. Absent unless the caller asks for locations (`scan --install-paths`), and absent even then
   * when the scan source does not record them — see `installPathsComplete`, which is what separates
   * "not installed there" from "we were not told".
   *
   * Off by default because it changes what leaves the machine. The package's standing promise is that
   * `scan` sends names and versions and no paths of any kind; locations are a real widening of that, and
   * an upload that widens it should be an explicit choice rather than a consequence of upgrading.
   */
  paths?: string[];
  /**
   * Present, and true, when the lockfile reaches this package only through `devDependencies`: build,
   * lint and test tooling a production install leaves out. Absent otherwise. Only meaningful when the
   * payload's `devScope` is true; without it, absence says nothing.
   */
  dev?: true;
  /**
   * Whether the project, or one of its workspaces, declares this package itself, or this package is one
   * of its workspaces. Present on every package when the lockfile records its dependency graph, absent
   * when it does not.
   */
  direct?: boolean;
  /**
   * For a package the project does not declare itself: the shortest chains from a direct dependency down to
   * this package's parent, by name — `["express", "body-parser"]` for `qs` — one per direct dependency,
   * at most three across `chains` and `devChains` together, none longer than ten names.
   *
   * Package names only, the same names `packages` already lists: no path, no version range, nothing from
   * the project's source.
   */
  chains?: string[][];
  /** Chains like `chains` whose direct dependency is declared only under `devDependencies`. */
  devChains?: string[][];
  /**
   * How many direct dependencies reach this package, at any depth. More than the chains shown means they
   * are not all of them; equal means they are, provided `chainsComplete` is true. Absent, with no chains,
   * for a graph too large to walk within the scan's bound.
   */
  chainRoots?: number;
}

export interface WirePayload {
  ecosystem: Manifest['ecosystem'];
  packages: WirePackage[];
  /**
   * Whether every entry's `paths` is the complete set of locations for it.
   *
   * False when locations were not requested at all, when the scan source cannot supply them (a yarn.lock
   * is flat — hoisting is decided at install time and the file does not record it; a v1 npm lockfile
   * describes the dependency graph, not the tree), or when only some entries had one. A consumer MUST NOT
   * read a missing or short `paths` as "installed nowhere else" while this is false; absence is then "not
   * recorded", which is not an answer.
   *
   * The default is therefore `false`, and that is the safe direction: the field withholds a negative
   * rather than granting one.
   */
  installPathsComplete: boolean;
  /**
   * Whether `dev` was decided for every package. False when the scan source does not record dependency
   * scope (a yarn.lock, a v9 pnpm lockfile, a node_modules walk), and then a package without `dev` may
   * still be dev-only. Like `installPathsComplete`, false withholds a negative rather than granting one.
   * Not part of the build checksum: the fingerprint stays the sorted name and version pairs.
   */
  devScope: boolean;
  /**
   * Whether `direct`, `chains` and `chainRoots` were decided from the whole dependency graph: every package
   * has them, and every package's parents were found. False when the lockfile records no graph (a v1
   * `package-lock.json`, the `node_modules` walk, a workspace member read through its root's lockfile) or
   * could not be read as a whole. While false, a package without chains, or with fewer parents than it
   * really has, is "not recorded" rather than an answer. Optional on the server: a reader that predates
   * these fields ignores them, and the build checksum does not cover them.
   */
  chainsComplete: boolean;
}

export interface NormalizeStats {
  uniqueNames: number;
  duplicateNames: string[];
  totalEntries: number;
}

export interface NormalizeResult {
  payload: WirePayload;
  stats: NormalizeStats;
}

export interface WireOptions {
  /**
   * Include each package's install location. Off by default — see `WirePackage.paths`: it widens what
   * `scan` transmits, so it is the caller's explicit choice, not a side effect of upgrading.
   */
  installPaths?: boolean;
  /** Bounds on each package's chains. Defaults to three chains of at most ten names. */
  chainLimits?: ChainLimits;
  /** Bytes the chains may add across the whole payload. Defaults to `CHAIN_BYTE_BUDGET`. */
  chainByteBudget?: number;
}

export function buildWirePayload(manifest: Manifest, options: WireOptions = {}): NormalizeResult {
  const withPaths = options.installPaths === true;
  const seen = new Map<string, Set<string>>();
  const wirePackages: WirePackage[] = [];
  // One entry per name+version, as before — but the duplicate entries that used to be dropped outright
  // were the only record of the OTHER install locations, so their paths are collected onto the entry that
  // survives instead of discarded with them.
  const byIdentity = new Map<string, WirePackage>();
  // A name+version installed more than once is dev-only only when every copy is.
  const devByIdentity = new Map<string, boolean>();
  let entriesWithoutPath = 0;
  let entriesWithoutScope = 0;

  for (const entry of manifest.packages) {
    const identity = `${entry.name}@${entry.version}`;
    const location = withPaths && entry.path !== undefined && entry.path !== '' ? entry.path : undefined;
    if (location === undefined) entriesWithoutPath++;
    if (typeof entry.dev !== 'boolean') entriesWithoutScope++;
    devByIdentity.set(identity, (devByIdentity.get(identity) ?? true) && entry.dev === true);

    const existing = byIdentity.get(identity);
    if (existing) {
      if (location !== undefined) addPath(existing, location);
      continue;
    }

    const versions = seen.get(entry.name);
    if (versions) {
      versions.add(entry.version);
    } else {
      seen.set(entry.name, new Set([entry.version]));
    }
    const wire: WirePackage = { name: entry.name, version: entry.version };
    if (location !== undefined) addPath(wire, location);
    byIdentity.set(identity, wire);
    wirePackages.push(wire);
  }

  // Sorted so the payload is byte-stable across runs: the scan order follows a lockfile's key order or a
  // filesystem walk, and an unstable list looks to the server like a changed app on every rebuild.
  for (const wire of wirePackages) wire.paths?.sort();

  const devScope = entriesWithoutScope === 0 && manifest.packages.length > 0;
  if (devScope) {
    for (const wire of wirePackages) {
      if (devByIdentity.get(`${wire.name}@${wire.version}`) === true) wire.dev = true;
    }
  }

  // Who depends on whom, per name and version. Computed over the lockfile's own graph, so two installs of
  // the same version share one answer, as they share one entry.
  let chainsComplete = false;
  if (manifest.graph !== undefined && wirePackages.length > 0) {
    const limits = options.chainLimits ?? DEFAULT_CHAIN_LIMITS;
    const chains = computeChains(manifest.graph, limits);
    const keep = fitChainBudget(chains, limits.maxChains, options.chainByteBudget ?? CHAIN_BYTE_BUDGET);
    chainsComplete = attachChains(wirePackages, chains, keep) && chains.complete;
  }

  wirePackages.sort((a, b) => {
    if (a.name === b.name) {
      return compareVersions(a.version, b.version);
    }
    return a.name < b.name ? -1 : 1;
  });

  const duplicateNames: string[] = [];
  for (const [name, versions] of seen) {
    if (versions.size > 1) {
      duplicateNames.push(name);
    }
  }

  return {
    payload: {
      ecosystem: manifest.ecosystem,
      packages: wirePackages,
      // Every entry had a location, so a missing path anywhere means the package is not installed there.
      // One entry without one forfeits that for the whole payload: a consumer reading a short `paths` has
      // no way to tell which entry was the incomplete one.
      //
      // No separate check for "locations were not requested": with them off every entry counts as without
      // one, so this is already false — which is the default, and the safe direction. An explicit
      // `withPaths &&` here was a guard no test could distinguish from its absence.
      installPathsComplete: entriesWithoutPath === 0 && manifest.packages.length > 0,
      devScope,
      chainsComplete,
    },
    stats: {
      uniqueNames: seen.size,
      duplicateNames,
      totalEntries: manifest.packages.length,
    },
  };
}

/**
 * Bytes the chain lists may add to one manifest. The payload without them is about 50 bytes a package and
 * a thousand-package app's chains come to about 150 more, so this is reached only near the 5,000 packages
 * the API accepts, where it keeps the whole body under a megabyte.
 */
export const CHAIN_BYTE_BUDGET = 384 * 1024;

/**
 * How many chains each package may carry and stay inside the budget: the configured number, or fewer for
 * an app so large that it would not fit. Never below one, since the first chain is the one that explains
 * the package; when even one each does not fit, none are sent and `chainRoots` still says how many there are.
 */
function fitChainBudget(chains: ChainResult, maxChains: number, budget: number): number {
  for (let keep = maxChains; keep >= 1; keep--) {
    let bytes = 0;
    for (const entry of chains.byIdentity.values()) {
      const kept = entry.chains.slice(0, keep);
      for (const chain of kept) bytes += JSON.stringify(chain.path).length + 1;
      // Each field that carries a chain also costs its key and brackets: `,"chains":[…]`, `,"devChains":[…]`.
      if (kept.some((chain) => chain.dev !== true)) bytes += ',"chains":[]'.length;
      if (kept.some((chain) => chain.dev === true)) bytes += ',"devChains":[]'.length;
    }
    if (bytes <= budget) return keep;
  }
  return 0;
}

/** Set `direct`, `chains`, `devChains` and `chainRoots`. False when some package is not in the graph. */
function attachChains(wirePackages: WirePackage[], chains: ChainResult, keep: number): boolean {
  let everyPackage = true;
  for (const wire of wirePackages) {
    const found = chains.byIdentity.get(`${wire.name}@${wire.version}`);
    if (found === undefined) {
      everyPackage = false;
      continue;
    }
    wire.direct = found.direct;
    if (found.direct) continue;
    for (const chain of found.chains.slice(0, keep)) {
      if (chain.dev === true) (wire.devChains ??= []).push(chain.path);
      else (wire.chains ??= []).push(chain.path);
    }
    if (found.roots !== null) wire.chainRoots = found.roots;
  }
  return everyPackage;
}

function addPath(wire: WirePackage, installPath: string): void {
  if (wire.paths === undefined) wire.paths = [installPath];
  else if (!wire.paths.includes(installPath)) wire.paths.push(installPath);
}

export function compareVersions(a: string, b: string): number {
  if (a === b) {
    return 0;
  }

  const [aBase, aPre] = splitPrerelease(a);
  const [bBase, bPre] = splitPrerelease(b);

  const baseCmp = compareSegments(aBase.split('.'), bBase.split('.'));
  if (baseCmp !== 0) {
    return baseCmp;
  }

  if (aPre === null && bPre === null) {
    return 0;
  }
  if (aPre === null) {
    return 1;
  }
  if (bPre === null) {
    return -1;
  }
  return compareSegments(aPre.split('.'), bPre.split('.'));
}

function splitPrerelease(version: string): [string, string | null] {
  const cleaned = version.replace(/^[v=]+/, '').split('+')[0]!;
  const dashIndex = cleaned.indexOf('-');
  if (dashIndex === -1) {
    return [cleaned, null];
  }
  return [cleaned.slice(0, dashIndex), cleaned.slice(dashIndex + 1)];
}

function compareSegments(a: string[], b: string[]): number {
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const aPart = a[i];
    const bPart = b[i];
    if (aPart === undefined) {
      return -1;
    }
    if (bPart === undefined) {
      return 1;
    }
    const aNum = /^\d+$/.test(aPart);
    const bNum = /^\d+$/.test(bPart);
    if (aNum && bNum) {
      const diff = Number(aPart) - Number(bPart);
      if (diff !== 0) {
        return diff < 0 ? -1 : 1;
      }
      continue;
    }
    if (aNum) {
      return -1;
    }
    if (bNum) {
      return 1;
    }
    if (aPart < bPart) {
      return -1;
    }
    if (aPart > bPart) {
      return 1;
    }
  }
  return 0;
}
