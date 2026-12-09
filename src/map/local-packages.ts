import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

// Local packages the app depends on that live OUTSIDE the directory being mapped.
//
// A map run inside one package of a workspace (`apps/web`) walks only that package. Its sibling
// `packages/db`, pulled in as `"@acme/db": "workspace:*"`, is the app's own code too, and whatever it
// imports ships with the app. Without this, the inventory read complete while missing every import in
// those siblings, and a package used only there came out "not imported". A sibling whose source is found
// is walked for its imports and calls (extract.ts); one that cannot be found is a coverage gap, which makes
// `importsComplete` false.
//
// The source is found through the link the package manager installed: in the member's own node_modules
// (pnpm) or hoisted into an ancestor's (npm, yarn), the first one Node's resolution would reach. A package
// listed with a plain range ("*", "^1.0.0") is a workspace sibling exactly when that link leaves every
// node_modules folder.

const LOCAL_SPEC = /^(workspace|file|link|portal):/;
const GROUPS = ['dependencies', 'optionalDependencies'] as const;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Nearest repository or workspace boundary that can contain sibling package sources. */
export function localPackageBoundary(cwd: string): string {
  const app = realpathOr(cwd);
  let dir = app;
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const workspaces = readManifest(dir)?.workspaces;
    if (Array.isArray(workspaces) || (workspaces && typeof workspaces === 'object'
        && Array.isArray((workspaces as { packages?: unknown }).packages))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return app;
}

/** Names of local dependencies whose source is outside `boundary` (or cannot be located). */
export function localPackagesOutside(cwd: string, boundary: string): string[] {
  return localPackageSourcesOutside(cwd, boundary).map((p) => p.name);
}

/**
 * The same packages, with where their source is: the real directory a workspace link points at, or null when
 * the package is declared as a local runtime dependency but its location is unknown.
 */
export function localPackageSourcesOutside(cwd: string, boundary: string): { name: string; dir: string | null }[] {
  const manifest = readManifest(cwd);
  if (manifest === null) return [];

  let root = boundary;
  try { root = realpathSync(boundary); } catch { /* compare as given */ }
  const outside = new Map<string, string | null>();
  for (const group of GROUPS) {
    const deps = manifest[group];
    if (typeof deps !== 'object' || deps === null) continue;
    for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof spec !== 'string') continue;
      let target: string | null = null;

      // Installed: a workspace or linked package is a symlink out of node_modules to its source.
      const link = installedLink(cwd, name);
      if (link !== undefined) {
        if (link !== null && !link.split(/[\\/]/).includes('node_modules')) target = link;
        else if (!LOCAL_SPEC.test(spec)) continue; // an ordinary installed package
      }

      if (target === null && LOCAL_SPEC.test(spec)) {
        const path = spec.replace(LOCAL_SPEC, '');
        // `file:`/`link:` name a path; `workspace:` names a version range, so its location is unknown.
        target = spec.startsWith('workspace:') || path === '' ? '' : realpathOr(resolve(realpathOr(cwd), path));
      }

      // Walk only a package (a directory with a package.json), never the app or a directory above it: a
      // `file:..` or a mistyped path would otherwise read source that is no package of the app's.
      if (target !== null && target !== '' && !inside(root, target)
        && (readManifest(target) === null || inside(target, realpathOr(cwd)))) target = '';
      if (target !== null && (target === '' || !inside(root, target))) outside.set(name, target === '' ? null : target);
    }
  }

  return [...outside.keys()].sort().map((name) => ({ name, dir: outside.get(name) ?? null }));
}

function readManifest(cwd: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Where `name` resolves from `cwd`, walking up through ancestor node_modules folders as Node does (bounded,
 * and not past a repository root): the real path when it is a symlink, null when it is an ordinary
 * directory, undefined when it is not installed anywhere on the way up.
 */
function installedLink(cwd: string, name: string): string | null | undefined {
  let dir = realpathOr(cwd);
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'node_modules', name);
    try {
      return lstatSync(candidate).isSymbolicLink() ? realpathSync(candidate) : null;
    } catch { /* not here */ }
    if (existsSync(join(dir, '.git'))) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
