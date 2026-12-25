import { readFile } from 'node:fs/promises';
import { PatchstackError, type PackageEntry } from '../types.js';
import { recordUnreadable, type ParseReport } from './report.js';
import { addEdge, newImporter, type DependencyGraph, type GraphImporter } from './graph.js';

/**
 * Parses `bun.lock` — Bun's text lockfile — without a JSON5 dependency.
 *
 * Reading the lockfile matters more here than for the other package managers, because Bun's isolated
 * layout defeats a `node_modules` walk entirely: packages live under a dot-directory and the top level is
 * symlinks into it, so a walker that skips dotfiles and symlinks (both correct on their own — one avoids
 * caches, the other avoids symlink cycles) finds nothing at all and reports a project with no packages.
 * Isolated is the default for new workspaces, so that is not an edge case.
 *
 * The file is JSON with trailing commas, which `JSON.parse` rejects. Rather than take a parser dependency
 * for one file, the commas are stripped with a string-aware pass; anything else in the file is ordinary
 * JSON.
 *
 * ## Shape
 *
 * ```
 * "packages": {
 *   "lodash": ["lodash@4.17.21", "", {}, "sha512-…"],
 *   "@scope/pkg": ["@scope/pkg@1.2.3", "", {}, "sha512-…"],
 * }
 * ```
 *
 * The first element is the resolved descriptor. Entries whose descriptor is not a registry version —
 * `workspace:`, `file:`, a git URL — are skipped: they are not registry packages, and inventing a version
 * for them would put something in a vulnerability inventory that no advisory can ever match.
 */
export async function parseBunLockfile(
  lockfilePath: string,
  report?: ParseReport,
  graph?: DependencyGraph,
): Promise<PackageEntry[]> {
  let raw: string;
  try {
    raw = await readFile(lockfilePath, 'utf8');
  } catch (cause) {
    throw new PatchstackError(`Could not read lockfile at ${lockfilePath}`, 'LOCKFILE_NOT_FOUND', cause);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripTrailingCommas(raw));
  } catch (cause) {
    throw new PatchstackError(`Lockfile at ${lockfilePath} is not valid JSON`, 'LOCKFILE_PARSE_ERROR', cause);
  }

  const packages = (parsed as { packages?: unknown } | null)?.packages;
  if (typeof packages !== 'object' || packages === null) {
    throw new PatchstackError(`Lockfile at ${lockfilePath} has no "packages" entries`, 'LOCKFILE_PARSE_ERROR');
  }

  const direct = directDependencyNames(parsed);
  const devOnly = devOnlyKeys(parsed, packages as Record<string, unknown>);
  if (graph) readBunGraph(parsed, packages as Record<string, unknown>, graph);
  const entries: PackageEntry[] = [];
  let skipped = 0;

  for (const [key, value] of Object.entries(packages as Record<string, unknown>)) {
    const descriptor = Array.isArray(value) ? value[0] : value;
    if (typeof descriptor !== 'string') {
      skipped++;
      // Not a shape this scanner reads. Counted out loud, because a manifest short a package reads exactly
      // like a project that does not have it.
      recordUnreadable(report, key);
      continue;
    }

    const split = splitDescriptor(descriptor);
    if (split === null) {
      skipped++;
      // Only the ones this scanner did not UNDERSTAND. A workspace, a `file:` entry or a git URL resolved
      // to no version on purpose, and reporting those would put a warning on every monorepo.
      if (!isDeliberatelyExcluded(descriptor)) recordUnreadable(report, key);
      continue;
    }

    // A workspace key can be a path rather than a package name (`"packages/api"`), so the name comes from
    // the descriptor. The key is what the file is indexed by, not what the package is called.
    entries.push({
      name: split.name,
      version: split.version,
      ...(direct.has(split.name) ? { direct: true } : {}),
      ...(key === split.name ? {} : { path: key }),
      ...(devOnly === null ? {} : { dev: devOnly.has(key) }),
    });
  }

  if (entries.length === 0) {
    throw new PatchstackError(
      `Lockfile at ${lockfilePath} lists no registry packages${skipped > 0 ? ` (${skipped} non-registry entr${skipped === 1 ? 'y' : 'ies'} skipped)` : ''}`,
      'LOCKFILE_PARSE_ERROR',
    );
  }

  return entries;
}

/**
 * `name@version` split on the LAST `@`, so a scoped name keeps its leading one.
 *
 * Returns null when the version is not a registry version. `workspace:`, `file:`, `link:` and git or URL
 * descriptors all resolve to something that is installed but is not a published release, and a
 * vulnerability inventory that carried them would be naming things no advisory can match.
 */
function splitDescriptor(descriptor: string): { name: string; version: string } | null {
  const at = descriptor.lastIndexOf('@');
  if (at <= 0) return null;

  const name = descriptor.slice(0, at);
  const version = descriptor.slice(at + 1);
  if (name === '' || version === '') return null;
  if (NON_REGISTRY_VERSION.test(version)) return null;

  return { name, version };
}

/** A protocol instead of a version, or a URL or path — installed, but not a published release. */
const NON_REGISTRY_VERSION = /^[a-z][a-z0-9+.-]*:|\//i;

/**
 * Was this descriptor left out on purpose?
 *
 * A workspace, a local path, a git URL: all resolve to something installed that no advisory can be about,
 * so excluding it is correct and silent. Anything else that failed to split is a shape this scanner does
 * not read, which is a package that may be installed and missing from the inventory.
 */
function isDeliberatelyExcluded(descriptor: string): boolean {
  const at = descriptor.lastIndexOf('@');
  if (at <= 0) return false;

  return NON_REGISTRY_VERSION.test(descriptor.slice(at + 1));
}

/**
 * Names declared as direct dependencies by any workspace in the file.
 *
 * Used only to mark entries; a name that cannot be resolved here just goes unmarked.
 */
function directDependencyNames(parsed: unknown): Set<string> {
  const names = new Set<string>();
  const workspaces = (parsed as { workspaces?: unknown } | null)?.workspaces;
  if (typeof workspaces !== 'object' || workspaces === null) return names;

  for (const workspace of Object.values(workspaces as Record<string, unknown>)) {
    if (typeof workspace !== 'object' || workspace === null) continue;
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = (workspace as Record<string, unknown>)[group];
      if (typeof deps !== 'object' || deps === null) continue;
      for (const name of Object.keys(deps as Record<string, unknown>)) names.add(name);
    }
  }

  return names;
}

const PRODUCTION_GROUPS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

/**
 * The package keys reachable only from a workspace's `devDependencies`, or null when the graph could not
 * be walked with confidence.
 *
 * Bun keys a package by its install position: `debug` at the top, `debug/ms` for a copy nested under it.
 * A dependency of the package at `a/b` resolves the way Node does, nearest first: `a/b/dep`, then `a/dep`,
 * then `dep`. A production dependency that resolves to nothing makes the whole answer null, because a
 * production package the walk missed would be reported as dev-only, and that is the direction that hides
 * a finding.
 */
function devOnlyKeys(parsed: unknown, packages: Record<string, unknown>): Set<string> | null {
  const resolver = bunResolver(parsed, packages);
  if (resolver === null) return null;
  const { byPath, groupsOf, resolve, dependenciesOf } = resolver;

  const walk = (roots: Array<{ chain: string[]; dep: string; required: boolean }>): Set<string> | null => {
    const seen = new Set<string>();
    const queue = [...roots];
    // Read by index: `shift()` moves every remaining entry, which makes a large lockfile's walk quadratic.
    for (let head = 0; head < queue.length; head++) {
      const next = queue[head]!;
      const resolved = resolve(next.chain, next.dep);
      if (resolved === null) {
        if (next.required) return null;
        continue;
      }
      if (seen.has(resolved.key)) continue;
      seen.add(resolved.key);
      const groups = dependenciesOf(resolved.key);
      if (groups === null) return null;
      for (const group of PRODUCTION_GROUPS) {
        for (const dep of Object.keys(groups[group] ?? {})) {
          queue.push({ chain: resolved.chain, dep, required: group === 'dependencies' });
        }
      }
    }
    return seen;
  };

  const productionRoots: Array<{ chain: string[]; dep: string; required: boolean }> = [];
  const devRoots: Array<{ chain: string[]; dep: string; required: boolean }> = [];
  for (const [workspacePath, workspace] of Object.entries(byPath)) {
    const groups = groupsOf(workspace);
    const name = (workspace as { name?: unknown } | null)?.name;
    // The root workspace resolves from the top; another resolves from under its own name first.
    const chain = workspacePath === '' || typeof name !== 'string' ? [] : [name];
    for (const group of PRODUCTION_GROUPS) {
      for (const dep of Object.keys(groups[group] ?? {})) {
        productionRoots.push({ chain, dep, required: group === 'dependencies' });
      }
    }
    for (const dep of Object.keys(groups.devDependencies ?? {})) {
      devRoots.push({ chain, dep, required: false });
    }
  }

  const production = walk(productionRoots);
  if (production === null) return null;
  const development = walk(devRoots) ?? new Set<string>();

  const devOnly = new Set<string>();
  for (const key of development) {
    if (!production.has(key)) devOnly.add(key);
  }
  return devOnly;
}


type DependencyGroups = Record<string, Record<string, unknown>>;

/**
 * How bun.lock resolves a dependency, shared by the scope walk and the graph. Null when the lockfile has no
 * workspaces block to start from.
 */
function bunResolver(parsed: unknown, packages: Record<string, unknown>): {
  byPath: Record<string, unknown>;
  groupsOf: (value: unknown) => DependencyGroups;
  resolve: (chain: string[], dep: string) => { key: string; chain: string[] } | null;
  dependenciesOf: (key: string) => DependencyGroups | null;
} | null {
  const workspaces = (parsed as { workspaces?: unknown } | null)?.workspaces;
  if (typeof workspaces !== 'object' || workspaces === null) return null;
  const byPath = workspaces as Record<string, unknown>;

  const groupsOf = (value: unknown): Record<string, Record<string, unknown>> => {
    if (typeof value !== 'object' || value === null) return {};
    const out: Record<string, Record<string, unknown>> = {};
    // Only the groups read here, each an own property: a `__proto__` key in the lockfile must not become
    // this object's prototype.
    for (const group of [...PRODUCTION_GROUPS, 'devDependencies']) {
      if (!Object.hasOwn(value, group)) continue;
      const deps = (value as Record<string, unknown>)[group];
      if (typeof deps === 'object' && deps !== null && !Array.isArray(deps)) {
        out[group] = deps as Record<string, unknown>;
      }
    }
    return out;
  };

  const resolve = (chain: string[], dep: string): { key: string; chain: string[] } | null => {
    for (let depth = chain.length; depth >= 0; depth--) {
      const candidate = [...chain.slice(0, depth), dep];
      const key = candidate.join('/');
      if (Object.prototype.hasOwnProperty.call(packages, key)) return { key, chain: candidate };
    }
    return null;
  };

  // A package's own dependency groups. Where they sit depends on the kind of entry: npm-registry entries
  // are [descriptor, registry, info, integrity], while git, github, tarball, file and link entries are
  // [descriptor, info, ...]. Either way it is the first plain object after the descriptor. A workspace
  // package uses the workspace block its `workspace:` descriptor points at. An entry with no such object
  // is a shape this walk does not know, and makes the whole answer unknown.
  const dependenciesOf = (key: string): Record<string, Record<string, unknown>> | null => {
    const value = packages[key];
    if (!Array.isArray(value)) return null;
    const descriptor = value[0];
    if (typeof descriptor === 'string') {
      const marker = descriptor.indexOf('@workspace:');
      if (marker > 0) {
        // A workspace the lockfile does not list is unknown, not dependency-free: reading it as empty
        // would let its production dependencies fall to the dev side.
        const workspacePath = descriptor.slice(marker + '@workspace:'.length);
        // An own property only: `x@workspace:constructor` must not read Object.prototype's as an empty workspace.
        return Object.hasOwn(byPath, workspacePath) ? groupsOf(byPath[workspacePath]) : null;
      }
    }
    const info = value.slice(1).find((part) => typeof part === 'object' && part !== null && !Array.isArray(part));
    return info === undefined ? null : groupsOf(info);
  };

  return { byPath, groupsOf, resolve, dependenciesOf };
}

/**
 * The graph bun.lock records: every package key is a node, its dependency groups are its edges (resolved
 * nearest-first, as Node does), and each workspace's declared dependencies are the roots. A `workspace:`
 * entry is a workspace, whose dependencies are roots of their own, so it is not a node.
 */
function readBunGraph(parsed: unknown, packages: Record<string, unknown>, graph: DependencyGraph): void {
  const resolver = bunResolver(parsed, packages);
  if (resolver === null) {
    graph.complete = false;
    return;
  }
  const { byPath, groupsOf, resolve, dependenciesOf } = resolver;
  for (const [key, value] of Object.entries(packages)) {
    const descriptor = Array.isArray(value) ? value[0] : undefined;
    const split = typeof descriptor === 'string' ? splitDescriptor(descriptor) : null;
    if (split !== null) graph.nodes.set(key, split);
  }

  const link = (from: string | null, chain: string[], dep: string, required: boolean) => {
    const resolved = resolve(chain, dep);
    if (resolved === null || !graph.nodes.has(resolved.key)) {
      if (required && (resolved === null || !isWorkspaceEntry(packages[resolved.key]))) graph.complete = false;
      return null;
    }
    if (from !== null) addEdge(graph, from, resolved.key);
    return resolved.key;
  };
  const importers = new Map<string, GraphImporter>();
  const unfollowed = new Set<string>();
  graph.importers = importers;
  graph.unfollowed = unfollowed;

  for (const key of graph.nodes.keys()) {
    const groups = dependenciesOf(key);
    if (groups === null) {
      graph.complete = false;
      continue;
    }
    const chain = key.split('/').reduce<string[]>((acc, part) => {
      // Scoped names occupy two segments of the key.
      if (acc.length > 0 && acc[acc.length - 1]!.startsWith('@') && !acc[acc.length - 1]!.includes('/')) acc[acc.length - 1] += `/${part}`;
      else acc.push(part);
      return acc;
    }, []);
    for (const group of PRODUCTION_GROUPS) {
      for (const dep of Object.keys(groups[group] ?? {})) {
        link(key, chain, dep, group === 'dependencies');
        const resolved = resolve(chain, dep);
        if (resolved !== null && isWorkspaceEntry(packages[resolved.key])) unfollowed.add(key);
      }
    }
  }

  for (const [workspacePath, workspace] of Object.entries(byPath)) {
    const groups = groupsOf(workspace);
    const name = (workspace as { name?: unknown } | null)?.name;
    const chain = workspacePath === '' || typeof name !== 'string' ? [] : [name];
    const prod = new Set(PRODUCTION_GROUPS.flatMap((group) => Object.keys(groups[group] ?? {})));
    const own = newImporter();
    own.productionNames = prod;
    importers.set(workspacePath, own);
    for (const dep of new Set([...prod, ...Object.keys(groups.devDependencies ?? {})])) {
      const dev = !prod.has(dep);
      const required = Object.hasOwn(groups.dependencies ?? {}, dep) || dev;
      const id = link(null, chain, dep, required);
      if (id !== null) {
        graph.roots.push({ name: dep, id, dev });
        (dev ? own.development : own.production).push(id);
        continue;
      }
      const resolved = resolve(chain, dep);
      if (resolved === null) {
        if (required) own.complete = false;
        continue;
      }
      // A dependency on another workspace: followed to that workspace's own declarations.
      const linked = workspacePathOf(packages[resolved.key]);
      if (linked !== null && Object.hasOwn(byPath, linked)) (dev ? own.developmentLinks : own.productionLinks).push(linked);
      else own.complete = false;
    }
  }
}

/** The workspace path a `name@workspace:<path>` entry points at, or null for any other entry. */
function workspacePathOf(value: unknown): string | null {
  if (!isWorkspaceEntry(value)) return null;
  const descriptor = (value as string[])[0]!;
  return descriptor.slice(descriptor.indexOf('@workspace:') + '@workspace:'.length);
}

function isWorkspaceEntry(value: unknown): boolean {
  return Array.isArray(value) && typeof value[0] === 'string' && value[0].includes('@workspace:');
}

/**
 * Remove trailing commas before `}` or `]`, leaving anything inside a string alone.
 *
 * The only difference between this file and JSON. Done by hand rather than with a regex because a regex
 * cannot tell a comma in a string from a comma in the structure, and integrity hashes are strings full of
 * characters that look structural.
 */
export function stripTrailingCommas(source: string): string {
  const out: string[] = [];
  let inString = false;
  let pendingComma = -1; // index in `out` of a comma not yet known to be trailing

  for (let i = 0; i < source.length; i++) {
    const ch = source[i] as string;

    if (inString) {
      out.push(ch);
      if (ch === '\\') {
        const next = source[i + 1];
        if (next !== undefined) {
          out.push(next);
          i++;
        }
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      pendingComma = -1;
      out.push(ch);
      continue;
    }

    if (ch === ',') {
      pendingComma = out.length;
      out.push(ch);
      continue;
    }

    if (ch === '}' || ch === ']') {
      if (pendingComma !== -1) out[pendingComma] = ' ';
      pendingComma = -1;
      out.push(ch);
      continue;
    }

    // Whitespace between a comma and the closing bracket keeps the comma pending; anything else settles it.
    if (!/\s/.test(ch)) pendingComma = -1;
    out.push(ch);
  }

  return out.join('');
}
