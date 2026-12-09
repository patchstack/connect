import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

// Local packages the app depends on that live OUTSIDE the directory being mapped.
//
// A map run inside one package of a workspace (`apps/web`) walks only that package. Its sibling
// `packages/db`, pulled in as `"@acme/db": "workspace:*"`, is the app's own code too, and whatever it
// imports ships with the app. Without this, the inventory read complete while missing every import in
// those siblings, and a package used only there came out "not imported". Each such dependency is counted
// as a coverage gap, which makes `importsComplete` false: the map does not walk the sibling itself,
// because the right fix is to run it at the workspace root, and the gap names the packages so a reader
// knows that.

const LOCAL_SPEC = /^(workspace|file|link|portal):/;
const GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Names of local dependencies whose source is outside `boundary` (or cannot be located). */
export function localPackagesOutside(cwd: string, boundary: string): string[] {
  return localPackageSourcesOutside(cwd, boundary).map((p) => p.name);
}

/**
 * The same packages, with where their source is: the real directory a workspace link points at, or null when
 * the package is declared local but its location is unknown (`workspace:*` and not installed).
 */
export function localPackageSourcesOutside(cwd: string, boundary: string): { name: string; dir: string | null }[] {
  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return [];
    manifest = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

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
      try {
        const link = join(cwd, 'node_modules', name);
        if (lstatSync(link).isSymbolicLink()) {
          const real = realpathSync(link);
          if (!real.split(/[\\/]/).includes('node_modules')) target = real;
        }
      } catch { /* not installed */ }

      if (target === null && LOCAL_SPEC.test(spec)) {
        const path = spec.replace(LOCAL_SPEC, '');
        // `file:`/`link:` name a path; `workspace:` names a version range, so its location is unknown.
        target = spec.startsWith('workspace:') || path === '' ? '' : resolve(realpathOr(cwd), path);
      }

      if (target !== null && (target === '' || !inside(root, target))) outside.set(name, target === '' ? null : target);
    }
  }

  return [...outside.keys()].sort().map((name) => ({ name, dir: outside.get(name) ?? null }));
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
