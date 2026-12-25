// Monorepo support for `protect`: a builder like Hostinger Horizons generates a workspace repo whose
// framework app lives in a package (e.g. `apps/web`), while the prompt — and so the setup — runs at the
// root. The root is not the app, so no adapter matches there; the guard has to be wired where the app is.
//
// This resolves the workspace package directories a root declares (its `package.json` and its
// pnpm-workspace.yaml), so the orchestrator can look for an app in each. Best-effort: a repo it cannot read
// simply has none.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isWorkspaceMember, pnpmPackages } from '../../parsers/index.js';

/**
 * The directories of the packages a workspace root `cwd` declares: those its `package.json` lists in
 * `workspaces` (a bare array, or `{ workspaces: { packages: [...] } }`) and those its pnpm-workspace.yaml
 * lists under `packages:`. This is the one list of members: wiring and removing the guard and probes,
 * the workspace reconcile and installer cleanup all read it, so they always see the same packages.
 *
 * A pattern is an exact path (`apps/web`), a single trailing wildcard (`apps/*`) or a trailing globstar
 * (`packages/**`, at most five levels down, never into `node_modules` or a dot folder). Any other shape or a
 * path out of the root adds nothing rather than being mis-expanded. A negation (`!packages/legacy`, or one
 * with wildcards) takes out every folder it matches, as pnpm and the lockfile reader take it. Only
 * folders that hold a `package.json` count. Best-effort: a root it cannot read has no members.
 */
export function workspacePackageDirs(cwd: string): string[] {
  const dirs = new Set<string>();
  // Each source with its own exclusions: a `!` in pnpm-workspace.yaml does not take out what package.json lists.
  for (const patterns of [manifestPatterns(cwd), pnpmPatterns(cwd)]) for (const dir of declaredDirs(cwd, patterns)) dirs.add(dir);
  return [...dirs];
}

/** The folders one list of workspace patterns declares under `cwd`. */
function declaredDirs(cwd: string, patterns: readonly string[]): string[] {
  const dirs = new Set<string>();
  const add = (dir: string) => {
    try {
      if (lstatSync(dir).isDirectory() && existsSync(join(dir, 'package.json'))) dirs.add(dir);
    } catch {
      // Not there.
    }
  };
  const below = (dir: string, depth: number, all: boolean) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      add(join(dir, entry.name));
      if (all && depth < 4) below(join(dir, entry.name), depth + 1, all);
    }
  };
  for (const raw of patterns) {
    const pattern = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (pattern === '' || pattern.startsWith('!') || pattern.startsWith('/') || pattern.split('/').includes('..')) continue;
    if (!pattern.includes('*')) add(join(cwd, pattern));
    else if (/^[^*]*\/\*$/.test(pattern)) below(join(cwd, pattern.slice(0, -2)), 0, false);
    else if (/^(?:[^*]*\/)?\*\*$/.test(pattern)) below(join(cwd, pattern.slice(0, -2)), 0, true);
  }
  // Exclusions as the lockfile reader applies them: a folder a `!` pattern matches is no member.
  const negations = patterns.filter((p) => p.startsWith('!'));
  if (negations.length === 0) return [...dirs];
  return [...dirs].filter((dir) => isWorkspaceMember(['**', ...negations], relative(cwd, dir).split(sep).join('/')));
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

function siteUuidIn(dir: string): string | null {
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
