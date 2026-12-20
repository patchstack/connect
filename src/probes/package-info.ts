import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export interface PackageInfo {
  name: string;
  version: string;
  /** Directory holding the package's `package.json`. */
  dir: string;
}

const byDir = new Map<string, PackageInfo | null>();

/**
 * The package a file belongs to: the nearest `package.json` above it that has both a name and a version.
 * A `package.json` without them (the `{"type":"module"}` files some packages put in their build folders)
 * is skipped, so a file in `dist/esm/` is still attributed to the package.
 */
export function packageInfo(file: string): PackageInfo {
  const visited: string[] = [];
  let dir = dirname(file);
  for (;;) {
    const known = byDir.get(dir);
    if (known !== undefined) {
      if (known !== null) {
        for (const d of visited) byDir.set(d, known);
        return known;
      }
    } else {
      visited.push(dir);
      const found = readPackage(dir);
      if (found) {
        for (const d of visited) byDir.set(d, found);
        return found;
      }
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return { name: '(unknown)', version: '0.0.0', dir: dirname(file) };
}

function readPackage(dir: string): PackageInfo | null {
  try {
    const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
    if (typeof json.name === 'string' && json.name !== '' && typeof json.version === 'string' && json.version !== '') {
      return { name: json.name, version: json.version, dir };
    }
  } catch {
    // No package.json here, or one that does not parse: keep looking upwards.
  }
  return null;
}

/** `package@version:relative/file:`, the part of a probe ID every function in the file shares. */
export function probeIdPrefix(pkg: PackageInfo, file: string): string {
  const rel = relative(pkg.dir, file).split(sep).join('/');
  return `${pkg.name}@${pkg.version}:${rel}:`;
}

/** Forget cached lookups (tests, and long-lived watch builds after an install). */
export function clearPackageCache(): void {
  byDir.clear();
}
