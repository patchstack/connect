import { access } from 'node:fs/promises';
import path from 'node:path';
import { PatchstackError, type Manifest, type PackageEntry } from '../types.js';
import { disagreements, missingDependencies, readDeclaredDependencies, type DeclaredDependency } from './consistency.js';
import { parseBunLockfile } from './bun.js';
import { parseNpmLockfile } from './npm.js';
import { walkNodeModules } from './node_modules.js';
import { parsePnpmLockfile } from './pnpm.js';
import { parseYarnLockfile } from './yarn.js';
import { newReport, unreadableWarning, type ParseReport } from './report.js';
import { productionDependencyNames, startRunsDevTooling } from './run-commands.js';

type LockfileFilename =
  | 'package-lock.json'
  | 'bun.lock'
  | 'bun.lockb'
  | 'yarn.lock'
  | 'pnpm-lock.yaml';

type DetectionStrategy =
  | 'npm-lockfile'
  | 'bun-lockfile'
  | 'node-modules-walk'
  | 'pnpm-lockfile'
  | 'yarn-lockfile';

interface DetectedLockfile {
  ecosystem: 'npm';
  filePath: string;
  filename: LockfileFilename;
  strategy: DetectionStrategy;
}

interface LockfileCandidate {
  filename: LockfileFilename;
  strategy: DetectionStrategy;
}

// Checked in priority order: the first candidate present in `cwd` wins.
const LOCKFILE_CANDIDATES: readonly LockfileCandidate[] = [
  { filename: 'package-lock.json', strategy: 'npm-lockfile' },
  // Read directly, not walked. Bun's isolated layout puts packages under a dot-directory and makes the
  // top level symlinks into it, so a `node_modules` walk finds nothing there — and isolated is the default
  // for new workspaces.
  { filename: 'bun.lock', strategy: 'bun-lockfile' },
  { filename: 'bun.lockb', strategy: 'node-modules-walk' },
  { filename: 'pnpm-lock.yaml', strategy: 'pnpm-lockfile' },
  { filename: 'yarn.lock', strategy: 'yarn-lockfile' },
];

export async function detectLockfile(cwd: string): Promise<DetectedLockfile> {
  // Probe every candidate concurrently, then resolve by declaration order so
  // the result is identical to a sequential first-match scan — but bounded by a
  // single I/O round-trip instead of up to one `stat` per candidate.
  const probed = await Promise.all(
    LOCKFILE_CANDIDATES.map(async (candidate) => {
      const filePath = path.join(cwd, candidate.filename);
      return { ...candidate, filePath, present: await exists(filePath) };
    }),
  );

  const match = probed.find((candidate) => candidate.present);
  if (match) {
    return {
      ecosystem: 'npm',
      filePath: match.filePath,
      filename: match.filename,
      strategy: match.strategy,
    };
  }

  const expected = LOCKFILE_CANDIDATES.map((candidate) => candidate.filename).join(', ');
  throw new PatchstackError(
    `No lockfile found in ${cwd}. Expected one of: ${expected}.`,
    'LOCKFILE_NOT_FOUND',
  );
}

/**
 * Read the app's packages from its lockfile (or installed tree).
 *
 * When the command that serves the app runs a devDependency (`"start": "vite preview"`, a Replit
 * `npm run dev`), devDependencies are part of the live app, so "reached only through devDependencies"
 * no longer means "not in production". The scope is then withheld for every package, exactly as for a
 * lockfile that never recorded it.
 */
export async function scanLockfile(cwd: string): Promise<Manifest> {
  let manifest: Manifest;
  try {
    manifest = await scanLockfileSources(cwd);
  } catch (error) {
    const root = error instanceof PatchstackError && error.code === 'LOCKFILE_NOT_FOUND' ? await workspaceRootAbove(cwd) : null;
    if (root === null) throw error;
    // A workspace member (Vercel's "Root Directory = apps/web") has no lockfile of its own: the workspace
    // root's covers it. That file lists every member's packages, so this over-reports rather than going
    // silent, and which of them only devDependencies reach is left unsaid: the root's scope is not this
    // member's.
    const rootManifest = await scanLockfileSources(root);
    return {
      ...rootManifest,
      packages: rootManifest.packages.map(({ dev: _dev, ...entry }) => entry),
      warnings: [
        ...(rootManifest.warnings ?? []),
        `No lockfile here; read the workspace's at ${path.relative(cwd, root) || '.'}, which lists every workspace member's packages.`,
      ],
    };
  }
  if (startRunsDevTooling(cwd) === true) {
    return { ...manifest, packages: manifest.packages.map(({ dev: _dev, ...entry }) => entry) };
  }

  // A lockfile not regenerated since a package moved into `dependencies` still calls it dev. package.json
  // is the newer word on the app's own dependencies, so those names are production whatever it says.
  const production = productionDependencyNames(cwd);
  return {
    ...manifest,
    packages: manifest.packages.map((entry) => (entry.dev === true && production.has(entry.name) ? { ...entry, dev: false } : entry)),
  };
}

async function scanLockfileSources(cwd: string): Promise<Manifest> {
  const candidates = await presentLockfiles(cwd);
  if (candidates.length === 0) {
    // Preserve the exact historical error for the no-lockfile case.
    await detectLockfile(cwd);
  }

  // Validate each source against package.json before trusting it. A lockfile
  // missing declared dependencies is a fossil — e.g. `npm install` planted a
  // package-lock.json once on a bun-managed platform (Lovable), and the native
  // dependency flow never updates it again. Trusting it would freeze the
  // manifest and the build fingerprint while the real dependency set drifts.
  const declared = await readDeclaredDependencies(cwd);
  const warnings: string[] = [];
  let firstParsed: { packages: PackageEntry[]; filename: string } | null = null;
  // The installed tree, if some lockfile already routed us to it (a `bun.lockb` cannot be read, so it
  // does). Kept rather than just remembered as "tried": on a version conflict the installed tree is what
  // decides, and a flag meant that decision fell back to the lockfile it had just been overruled by.
  let walked: PackageEntry[] | null = null;
  let walkWasCandidate = false;

  // Every source is parsed before one is chosen, so a disagreement between two of them can be seen at all.
  // Taking the first source that merely lists the right NAMES is what let a stale lockfile decide the
  // version: a fossil that still names every dependency looks complete, and the version is what decides
  // whether a package is vulnerable.
  const parsedSources: Array<{ packages: PackageEntry[]; filename: string }> = [];

  for (const candidate of candidates) {
    let packages: PackageEntry[];
    const report = newReport();
    try {
      packages = await runStrategy(candidate, cwd, report);
    } catch {
      continue;
    }
    const unreadable = unreadableWarning(candidate.filename, report);
    if (unreadable !== null) warnings.push(unreadable);
    if (candidate.strategy === 'node-modules-walk') {
      walked = packages;
      walkWasCandidate = true;
    }
    firstParsed ??= { packages, filename: candidate.filename };
    parsedSources.push({ packages, filename: candidate.filename });
  }

  for (const source of parsedSources) {
    const missing = missingDependencies(declared, source.packages);
    if (missing.length > 0) {
      warnings.push(staleWarning(source.filename, missing));
      continue;
    }

    // Names complete. Now: does any other source that is also name-complete report a different VERSION for
    // a shared package? If so, one of the two is stale in a way no name check can see, and neither can be
    // preferred on the evidence available here — so the installed tree decides, and the disagreement is
    // reported either way.
    const conflicts = otherCompleteSources(parsedSources, source, declared).flatMap((other) =>
      disagreements(source.packages, other.packages).map((conflict) => ({ other: other.filename, conflict })),
    );

    if (conflicts.length === 0) {
      return manifestWith(source.packages, warnings);
    }

    warnings.push(conflictWarning(source.filename, conflicts));
    break; // fall through to node_modules, which is what the build actually loads
  }

  // Last resort: the installed truth. node_modules reflects what the build
  // actually compiles against, whichever package manager wrote it.
  if (walked === null) {
    try {
      walked = await walkNodeModules(cwd);
    } catch {
      walked = null; // no installed tree either — fall through to the best lockfile we parsed
    }
  }

  if (walked !== null) {
    const missing = missingDependencies(declared, walked);
    if (missing.length > 0) {
      warnings.push(staleWarning('node_modules/', missing));
    }
    warnings.push(
      walkWasCandidate
        ? 'Checked the installed packages in node_modules/, which is what the build loads.'
        : 'Checked the installed packages in node_modules/ instead. Delete the out-of-date package list file to stop this warning.',
    );

    return manifestWith(walked, warnings);
  }

  if (firstParsed === null) {
    const expected = LOCKFILE_CANDIDATES.map((candidate) => candidate.filename).join(', ');
    throw new PatchstackError(
      `No readable lockfile found in ${cwd}. Expected one of: ${expected}.`,
      'LOCKFILE_NOT_FOUND',
    );
  }

  warnings.push(
    `No package list matches package.json; checked ${firstParsed.filename}, so some packages may be missing. Reinstall your packages to fix this.`,
  );

  return manifestWith(firstParsed.packages, warnings);
}

function manifestWith(packages: PackageEntry[], warnings: string[]): Manifest {
  return warnings.length > 0
    ? { ecosystem: 'npm', packages, warnings }
    : { ecosystem: 'npm', packages };
}

/** The other sources that are themselves name-complete — the only ones whose versions are worth comparing. */
function otherCompleteSources(
  all: Array<{ packages: PackageEntry[]; filename: string }>,
  current: { filename: string },
  declared: DeclaredDependency[],
): Array<{ packages: PackageEntry[]; filename: string }> {
  return all.filter(
    (source) => source.filename !== current.filename && missingDependencies(declared, source.packages).length === 0,
  );
}

function conflictWarning(
  filename: string,
  conflicts: Array<{ other: string; conflict: { name: string; version: string; otherVersion: string } }>,
): string {
  const shown = conflicts
    .slice(0, 3)
    .map(({ other, conflict }) => `${conflict.name} ${conflict.version} vs ${conflict.otherVersion} in ${other}`)
    .join('; ');

  return (
    `${filename} and another package list file give different versions (${shown}` +
    `${conflicts.length > 3 ? `, +${conflicts.length - 3} more` : ''}). ` +
    'Checked node_modules/ instead. Delete the file your package manager does not use.'
  );
}

const INSTALL_BY_SOURCE: Record<string, string> = {
  'package-lock.json': 'npm install',
  'bun.lock': 'bun install',
  'bun.lockb': 'bun install',
  'pnpm-lock.yaml': 'pnpm install',
  'yarn.lock': 'yarn install',
};

function staleWarning(source: string, missing: string[]): string {
  const sample = missing.slice(0, 3).join(', ');
  const suffix = missing.length > 3 ? `, +${missing.length - 3} more` : '';
  return `${source} is out of date: it is missing ${missing.length} package${missing.length === 1 ? '' : 's'} listed in package.json (${sample}${suffix}). Run ${INSTALL_BY_SOURCE[source] ?? 'your install command'} to update it.`;
}

async function presentLockfiles(cwd: string): Promise<DetectedLockfile[]> {
  const probed = await Promise.all(
    LOCKFILE_CANDIDATES.map(async (candidate) => {
      const filePath = path.join(cwd, candidate.filename);
      return { ...candidate, filePath, present: await exists(filePath) };
    }),
  );

  return probed
    .filter((candidate) => candidate.present)
    .map(({ filename, strategy, filePath }) => ({ ecosystem: 'npm' as const, filename, strategy, filePath }));
}

async function runStrategy(
  detected: DetectedLockfile,
  cwd: string,
  report: ParseReport,
): Promise<PackageEntry[]> {
  switch (detected.strategy) {
    case 'npm-lockfile':
      return parseNpmLockfile(detected.filePath);
    case 'bun-lockfile':
      return parseBunLockfile(detected.filePath, report);
    // The hand-written scanners. Each meets entries it was not written for, and each is asked to say how
    // many it dropped, because a manifest short a package reads exactly like a project without it.
    case 'pnpm-lockfile':
      return parsePnpmLockfile(detected.filePath, report);
    case 'yarn-lockfile':
      return parseYarnLockfile(detected.filePath, report);
    case 'node-modules-walk':
      return walkNodeModules(cwd);
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * The nearest directory above `cwd` that declares a workspace (pnpm-workspace.yaml, or package.json
 * `workspaces`) and holds a lockfile. Bounded, and stops at a repository root.
 */
async function workspaceRootAbove(cwd: string): Promise<string | null> {
  let dir = path.resolve(cwd);
  // An app that is its own repository is not a member of anything above it.
  if (await exists(path.join(dir, '.git'))) return null;
  for (let i = 0; i < 8; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;

    const declares = await exists(path.join(dir, 'pnpm-workspace.yaml'))
      || (await readDeclaresWorkspaces(path.join(dir, 'package.json')));
    if (declares && (await presentLockfiles(dir)).some((candidate) => candidate.strategy !== 'node-modules-walk')) return dir;
    if (await exists(path.join(dir, '.git'))) return null;
  }

  return null;
}

async function readDeclaresWorkspaces(file: string): Promise<boolean> {
  try {
    const { readFile } = await import('node:fs/promises');
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && 'workspaces' in parsed;
  } catch {
    return false;
  }
}
