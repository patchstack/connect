import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export interface PackageInfo {
  name: string;
  version: string;
  /** Directory holding the package's `package.json`. */
  dir: string;
}

interface Manifest {
  name: string | null;
  version: string | null;
  /** The exact versions its dependency lists pin, by package name. */
  pinned: Map<string, string>;
}

const byDir = new Map<string, PackageInfo | null>();
const manifests = new Map<string, Manifest | null>();

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * The package a file belongs to: the nearest `package.json` above it that has both a name and a version.
 * A `package.json` without them (the `{"type":"module"}` files some packages put in their build folders)
 * is skipped, so a file in `dist/esm/` is still attributed to the package.
 *
 * A copy of another package vendored inside one (Next.js's `dist/compiled/<name>`) carries a
 * `package.json` with its own name and no version. It is attributed to its own name where the package
 * holding it pins that name to an exact version in its dependency lists (as Next.js's devDependencies do
 * for what it vendors), so a rule for the vendored package reaches the copy. Where no exact version is
 * known it stays attributed to the package holding it, as before: no version is guessed.
 */
export function packageInfo(file: string): PackageInfo {
  const start = dirname(file);
  const known = byDir.get(start);
  if (known) return known;
  let vendored: { name: string; dir: string } | null = null;
  for (let dir = start; ; ) {
    const manifest = readManifest(dir);
    if (manifest?.name && manifest.version) {
      const pinned = vendored && vendored.name !== manifest.name ? manifest.pinned.get(vendored.name) : undefined;
      const found = vendored && pinned ? { name: vendored.name, version: pinned, dir: vendored.dir } : { name: manifest.name, version: manifest.version, dir };
      byDir.set(start, found);
      return found;
    }
    if (manifest?.name && !vendored) vendored = { name: manifest.name, dir };
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return { name: '(unknown)', version: '0.0.0', dir: start };
}

function readManifest(dir: string): Manifest | null {
  const cached = manifests.get(dir);
  if (cached !== undefined) return cached;
  let manifest: Manifest | null = null;
  try {
    const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
    const pinned = new Map<string, string>();
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const list = json[field];
      if (list === null || typeof list !== 'object') continue;
      for (const [name, spec] of Object.entries(list as Record<string, unknown>)) {
        // `npm:name@1.2.3` names the package it installs: exact only where that is the same name.
        const alias = typeof spec === 'string' ? /^npm:((?:@[^/@]+\/)?[^@]+)@(.+)$/.exec(spec) : null;
        const version = alias ? (alias[1] === name ? alias[2]! : '') : spec;
        if (typeof version === 'string' && EXACT.test(version)) pinned.set(name, version);
      }
    }
    manifest = { name: text(json.name), version: text(json.version), pinned };
  } catch {
    // No package.json here, or one that does not parse: keep looking upwards.
  }
  manifests.set(dir, manifest);
  return manifest;
}

/** `package@version:relative/file:`, the part of a probe ID every function in the file shares. */
export function probeIdPrefix(pkg: PackageInfo, file: string): string {
  const rel = relative(pkg.dir, file).split(sep).join('/');
  return `${pkg.name}@${pkg.version}:${rel}:`;
}

/** Forget cached lookups (tests, and long-lived watch builds after an install). */
export function clearPackageCache(): void {
  byDir.clear();
  manifests.clear();
}
