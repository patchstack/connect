import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PatchstackError, type PackageEntry } from '../types.js';
import { addEdge, newImporter, type DependencyGraph, type GraphImporter } from './graph.js';

interface LockfileV2Package {
  name?: string;
  version?: string;
  link?: boolean;
  resolved?: string;
  /** npm's own flag: reachable only through devDependencies, so `npm ci --omit=dev` leaves it out. */
  dev?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface LockfileV2 {
  lockfileVersion: number;
  packages?: Record<string, LockfileV2Package>;
  dependencies?: Record<string, LockfileV1Dependency>;
}

interface LockfileV1Dependency {
  version: string;
  dev?: boolean;
  dependencies?: Record<string, LockfileV1Dependency>;
}

/**
 * Read the lockfile's packages. With `graph`, also fill in the dependency graph it records: v2 and v3
 * lockfiles only, since a v1 lockfile's nesting describes neither the installed tree nor every edge.
 */
export async function parseNpmLockfile(lockfilePath: string, graph?: DependencyGraph): Promise<PackageEntry[]> {
  let raw: string;
  try {
    raw = await readFile(lockfilePath, 'utf8');
  } catch (cause) {
    throw new PatchstackError(`Could not read lockfile at ${lockfilePath}`, 'LOCKFILE_NOT_FOUND', cause);
  }

  let parsed: LockfileV2;
  try {
    parsed = JSON.parse(raw) as LockfileV2;
  } catch (cause) {
    throw new PatchstackError(`Lockfile at ${lockfilePath} is not valid JSON`, 'LOCKFILE_PARSE_ERROR', cause);
  }

  if (parsed.packages) {
    if (graph) readV2Graph(parsed.packages, graph);
    return extractFromV2(parsed.packages);
  }

  if (parsed.dependencies) {
    if (graph) graph.complete = false;
    return extractFromV1(parsed.dependencies);
  }

  throw new PatchstackError(
    `Lockfile at ${lockfilePath} has no "packages" or "dependencies" key`,
    'LOCKFILE_PARSE_ERROR',
  );
}

function extractFromV2(packages: Record<string, LockfileV2Package>): PackageEntry[] {
  const entries: PackageEntry[] = [];

  for (const [pkgPath, pkg] of Object.entries(packages)) {
    if (pkgPath === '') {
      continue;
    }
    if (pkg.link === true) {
      continue;
    }
    if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
      continue;
    }

    const name = pkg.name ?? extractNameFromPath(pkgPath);
    if (name === null) {
      continue;
    }

    entries.push({
      name,
      version: pkg.version,
      path: pkgPath,
      direct: isDirectV2(pkgPath),
      // `devOptional` (reached through dev AND an optional production dependency) stays false: a
      // production install can include it.
      dev: pkg.dev === true,
    });
  }

  return entries;
}

/**
 * A v1 lockfile reports NO install location, deliberately.
 *
 * Its nested `dependencies` map describes the dependency GRAPH, not the physical tree. npm hoists and
 * dedupes, so a package nested under `debug` in the lockfile is usually installed at the top level, and
 * the nesting only appears where a version conflict forced it. Reading the graph as the layout therefore
 * invents a path that is wrong in the common case.
 *
 * An invented path is worse than no path: `paths` exists so an advisory can be bound to the installed
 * instance the app's import actually resolves to, and a confident wrong location binds it to the wrong
 * one. That is the same failure the field exists to prevent, arrived at from the other side. So v1 emits
 * nothing here, `installPathsComplete` goes false for the whole payload, and a consumer reads "not
 * recorded" rather than a fabrication.
 *
 * Locations for a v1 project have to come from the `node_modules` walk, which reads the real tree.
 */
function extractFromV1(
  deps: Record<string, LockfileV1Dependency>,
  acc: PackageEntry[] = [],
  depth = 0,
): PackageEntry[] {
  for (const [name, dep] of Object.entries(deps)) {
    if (typeof dep.version === 'string' && dep.version.length > 0) {
      acc.push({ name, version: dep.version, direct: depth === 0, dev: dep.dev === true });
    }
    if (dep.dependencies) {
      extractFromV1(dep.dependencies, acc, depth + 1);
    }
  }
  return acc;
}

function extractNameFromPath(pkgPath: string): string | null {
  const segments = pkgPath.split('node_modules' + path.sep === pkgPath ? path.sep : '/');
  const parts = pkgPath.split('/');
  const nmIndex = parts.lastIndexOf('node_modules');
  if (nmIndex === -1 || nmIndex >= parts.length - 1) {
    return segments[segments.length - 1] ?? null;
  }
  const tail = parts.slice(nmIndex + 1);
  if (tail.length === 0) {
    return null;
  }
  const first = tail[0];
  if (first !== undefined && first.startsWith('@') && tail.length >= 2) {
    return `${first}/${tail[1]}`;
  }
  return first ?? null;
}

function isDirectV2(pkgPath: string): boolean {
  const parts = pkgPath.split('/');
  const nmCount = parts.filter((p) => p === 'node_modules').length;
  return nmCount === 1;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The v2/v3 graph. Every key is an install location, and a dependency of the package at `dir` resolves the
 * way Node resolves it: `dir/node_modules/<name>`, then the same under each enclosing package directory,
 * up to the project root.
 *
 * Importers are the root (`""`) and every workspace or local folder the lockfile lists outside
 * `node_modules`: their declared dependencies are the direct ones. A link entry (`node_modules/<ws>` →
 * `packages/<ws>`) points at such an importer, whose own dependencies are already roots, so an edge into
 * a workspace adds nothing and is not followed.
 */
function readV2Graph(packages: Record<string, LockfileV2Package>, graph: DependencyGraph): void {
  const has = (key: string) => Object.hasOwn(packages, key);
  const resolve = (dir: string, name: string): string | null => {
    const parts = dir === '' ? [] : dir.split('/');
    for (let end = parts.length; end >= 0; end--) {
      if (end > 0 && parts[end - 1] === 'node_modules') continue;
      const base = parts.slice(0, end).join('/');
      const key = `${base === '' ? '' : `${base}/`}node_modules/${name}`;
      if (has(key)) return key;
    }
    return null;
  };
  const isImporter = (key: string) => key === '' || !key.split('/').includes('node_modules');
  const group = (value: unknown): Record<string, unknown> => (isObject(value) ? value : {});

  for (const [key, pkg] of Object.entries(packages)) {
    if (!isObject(pkg) || key === '' || pkg.link === true) continue;
    if (typeof pkg.version !== 'string' || pkg.version.length === 0) continue;
    const name = typeof pkg.name === 'string' ? pkg.name : extractNameFromPath(key);
    if (name === null) continue;
    graph.nodes.set(key, { name, version: pkg.version });
    // A workspace (or local folder) is listed in the inventory like any package, and it is the project's
    // own: a root with no edges, so it reads as direct without becoming the parent of what it declares.
    if (isImporter(key)) graph.roots.push({ name, id: key, dev: false });
  }

  const importers = new Map<string, GraphImporter>();
  const unfollowed = new Set<string>();
  graph.importers = importers;
  graph.unfollowed = unfollowed;
  // What the declaration being resolved belongs to: an importer and the scope it declares the name in.
  let declaring: { importer: GraphImporter; dev: boolean } | null = null;

  const target = (from: string, dir: string, name: string, required: boolean): string | null => {
    const key = resolve(dir, name);
    if (key === null) {
      if (required) graph.complete = false;
      if (declaring !== null && required) declaring.importer.complete = false;
      return null;
    }
    const entry = packages[key];
    // A link resolves to a workspace or local folder. Its declared dependencies are roots of their own.
    if (isObject(entry) && entry.link === true) {
      const linked = typeof entry.resolved === 'string' ? entry.resolved : null;
      if (declaring === null) unfollowed.add(from);
      // A link to a folder the lockfile does not list as an importer leads nowhere this graph can follow.
      else if (linked === null || !has(linked) || !isImporter(linked)) declaring.importer.complete = false;
      else (declaring.dev ? declaring.importer.developmentLinks : declaring.importer.productionLinks).push(linked);
      return null;
    }
    if (!graph.nodes.has(key)) {
      if (required) graph.complete = false;
      return null;
    }
    if (from !== '') addEdge(graph, from, key);
    return key;
  };

  for (const [key, pkg] of Object.entries(packages)) {
    if (!isObject(pkg) || pkg.link === true) continue;
    if (isImporter(key)) {
      const prod = new Set([
        ...Object.keys(group(pkg.dependencies)),
        ...Object.keys(group(pkg.optionalDependencies)),
        ...Object.keys(group(pkg.peerDependencies)),
      ]);
      const own = newImporter();
      own.productionNames = prod;
      importers.set(key, own);
      for (const name of new Set([...prod, ...Object.keys(group(pkg.devDependencies))])) {
        const required = Object.hasOwn(group(pkg.dependencies), name) || !prod.has(name);
        const dev = !prod.has(name);
        declaring = { importer: own, dev };
        const id = target('', key, name, required);
        declaring = null;
        if (id !== null) {
          graph.roots.push({ name, id, dev });
          (dev ? own.development : own.production).push(id);
        }
      }
      continue;
    }
    if (!graph.nodes.has(key)) continue;
    for (const name of Object.keys(group(pkg.dependencies))) target(key, key, name, true);
    // An optional dependency can be absent on this platform, and a peer is absent under
    // `legacy-peer-deps`: neither one missing is a gap in the graph.
    for (const name of Object.keys(group(pkg.optionalDependencies))) target(key, key, name, false);
    for (const name of Object.keys(group(pkg.peerDependencies))) target(key, key, name, false);
  }
}
