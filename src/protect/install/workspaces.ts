// Monorepo support for `protect`: a builder like Hostinger Horizons generates a workspace repo whose
// framework app lives in a package (e.g. `apps/web`), while the prompt — and so the setup — runs at the
// root. The root is not the app, so no adapter matches there; the guard has to be wired where the app is.
//
// This resolves the workspace package directories a root declares (its `package.json` and its
// pnpm-workspace.yaml), so the orchestrator can look for an app in each. Best-effort: a repo it cannot read
// simply has none.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { isWorkspaceMember, pnpmPackages, workspacePatterns } from '../../workspace-patterns.js';

/**
 * The directories of the packages a workspace root `cwd` declares: those its `package.json` lists in
 * `workspaces` (a bare array, or `{ workspaces: { packages: [...] } }`) and those its pnpm-workspace.yaml
 * lists under `packages:`. This is the one list of members: setup, wiring and removing the guard and
 * probes, the workspace reconcile and installer cleanup all read it, so they always see the same packages.
 *
 * Patterns are matched as the lockfile reader matches them (`*` within a segment, `**` across segments,
 * never into `node_modules` or a dot folder), and each source keeps its own `!` exclusions: a negation in
 * pnpm-workspace.yaml does not take out what package.json lists. Only directories that themselves contain
 * a `package.json` are returned — an empty or stray folder under `apps/` is not a package.
 */
export function workspacePackageDirs(cwd: string): string[] {
  const dirs = new Set<string>();
  for (const patterns of [manifestPatterns(cwd), pnpmPatterns(cwd)]) for (const dir of declaredDirs(cwd, patterns)) dirs.add(dir);
  return [...dirs];
}

/** The folders one list of workspace patterns declares under `cwd`. */
function declaredDirs(cwd: string, patterns: string[]): string[] {
  const isPackageDir = (dir: string): boolean => {
    try {
      return lstatSync(dir).isDirectory() && existsSync(join(dir, 'package.json'));
    } catch {
      return false;
    }
  };

  const dirs = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) continue;
    const parts = pattern.split(/[\\/]/).filter((part) => part !== '' && part !== '.');
    if (parts.includes('..')) continue;
    for (const dir of candidateDirs(cwd, parts)) {
      const member = relative(cwd, dir).replace(/\\/g, '/');
      if (isWorkspaceMember(patterns, member) && isPackageDir(dir)) dirs.add(dir);
    }
  }

  return [...dirs];
}

/** The `workspaces` patterns of the `package.json` in `cwd`, in either shape. */
function manifestPatterns(cwd: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { workspaces?: unknown };
    const list = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces as { packages?: unknown } | undefined)?.packages;
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** The `packages:` patterns of the pnpm-workspace.yaml in `cwd`. */
function pnpmPatterns(cwd: string): string[] {
  try {
    return pnpmPackages(readFileSync(join(cwd, 'pnpm-workspace.yaml'), 'utf8'));
  } catch {
    return [];
  }
}

/**
 * The directories a pattern could name: every child for a segment with `*`, any depth (bounded) for `**`.
 * Installed packages and hidden directories are never searched.
 */
function candidateDirs(base: string, parts: string[], depth = 0): string[] {
  const [part, ...rest] = parts;
  if (part === undefined) return [base];
  if (!part.includes('*')) return candidateDirs(join(base, part), rest, depth);

  let children: string[] = [];
  try {
    children = readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => join(base, entry.name));
  } catch {
    // Not a directory that can be listed: nothing below it matches.
  }
  if (part !== '**') return children.flatMap((child) => candidateDirs(child, rest, depth));

  const deeper = depth < 8 ? children.flatMap((child) => candidateDirs(child, parts, depth + 1)) : [];
  return [...candidateDirs(base, rest, depth), ...deeper];
}

/** Whether `cwd` is the root of a pnpm workspace, where `pnpm add` needs `--workspace-root`. */
export function isPnpmWorkspaceRoot(cwd: string): boolean {
  return existsSync(join(cwd, 'pnpm-workspace.yaml')) && (workspacePatterns(cwd)?.length ?? 0) > 0;
}

/**
 * The workspace root whose site this package belongs to, when `cwd` is a workspace package that records no
 * site of its own and an enclosing workspace root does.
 *
 * Setup records the site at the root of a workspace repo. A command run inside one of its packages
 * (`apps/web`) would otherwise read the package's own config, find no site, and either write its choices
 * where nothing else reads them or provision a second site for the same app. Null when `cwd` names its own
 * site, is not a declared package of an enclosing root, or that root records no site.
 *
 * Adopting a root means running there — reading its config and, on a first setup, its package manager — so
 * only a root that is plainly this user's own repository is adopted. The walk never leaves the repository
 * (it goes no higher than a directory holding `.git`), and on a platform that has user ids it stops at a
 * directory someone else owns or can write to, and refuses a root whose `package.json` or
 * `.patchstackrc.json` is like that. A parent another local user controls, such as a project made directly
 * under `/tmp`, is therefore never adopted.
 */
export function workspaceRootWithSite(cwd: string): string | null {
  if (siteUuidIn(cwd) !== null) return null;
  const here = realDir(cwd);
  let dir = cwd;
  // Bounded like the guard's own config search.
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, '.git'))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
    if (!ownedByThisUser(dir)) return null;
    if (siteUuidIn(dir) === null) continue;
    if (!ownedByThisUser(join(dir, 'package.json')) || !ownedByThisUser(join(dir, '.patchstackrc.json'))) return null;
    return workspacePackageDirs(dir).some((pkg) => realDir(pkg) === here) ? dir : null;
  }

  return null;
}

/**
 * Whether `path` belongs to the user running this process and nobody else can write to it: owned by this
 * user, not writable by others, and writable by its group only when that group is this process's own
 * (the per-user group many systems create files under). True where the platform has no user ids, which
 * leaves the repository boundary as the only limit there.
 */
function ownedByThisUser(path: string): boolean {
  if (typeof process.getuid !== 'function') return true;
  try {
    const stats = statSync(path);
    if (stats.uid !== process.getuid()) return false;
    if (stats.mode & 0o002) return false;
    return !(stats.mode & 0o020) || stats.gid === process.getgid?.();
  } catch {
    return false;
  }
}

const SITE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function siteUuidIn(dir: string): string | null {
  try {
    const uuid: unknown = JSON.parse(readFileSync(join(dir, '.patchstackrc.json'), 'utf8')).siteUuid;
    return typeof uuid === 'string' && SITE_UUID.test(uuid) ? uuid : null;
  } catch {
    return null;
  }
}

function realDir(dir: string): string {
  try {
    return realpathSync(resolve(dir));
  } catch {
    return resolve(dir);
  }
}
