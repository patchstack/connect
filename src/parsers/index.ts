import { access } from 'node:fs/promises';
import path from 'node:path';
import { PatchstackError, type Manifest, type PackageEntry } from '../types.js';
import { disagreements, missingDependencies, readDeclaredDependencies, type DeclaredDependency } from './consistency.js';
import { parseBunLockfile } from './bun.js';
import { parseNpmLockfile } from './npm.js';
import { walkNodeModules } from './node_modules.js';
import { parsePnpmLockfile } from './pnpm.js';
import { parseYarnLockfile } from './yarn.js';
import { identityOf, memberScope, newGraph, type DependencyGraph } from './graph.js';
import { newReport, unreadableWarning, type ParseReport } from './report.js';
import { productionDependencyNames, readText, startRunsDevTooling } from './run-commands.js';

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
    manifest = await scanWorkspaceMember(cwd, root);
  }
  const production = productionDependencyNames(cwd);
  // If a production dependency outgrew the lockfile's scope, its children can have outgrown it too.
  const staleScope = manifest.packages.some((entry) => entry.dev === true && production.has(entry.name));
  // Anything but a confident `false` (an unreadable package.json is null) leaves the run command unknown.
  if (startRunsDevTooling(cwd) !== false || staleScope) {
    return {
      ...manifest,
      packages: manifest.packages.map(({ dev: _dev, ...entry }) => entry),
      // The chains stay, since who depends on whom is unchanged, but none of them is dev-only any more.
      ...(manifest.graph ? { graph: { ...manifest.graph, roots: manifest.graph.roots.map((root) => ({ ...root, dev: false })) } } : {}),
    };
  }
  return manifest;
}

/**
 * A workspace member (Vercel's "Root Directory = apps/web") has no lockfile of its own: the workspace
 * root's covers it. That file lists every member's packages, so this over-reports rather than going
 * silent.
 *
 * Scope is the member's own, not the root's: a package is development-only when this member's
 * production dependencies do not reach it, and either its devDependencies do (or the root's, which are
 * tooling for every member) or no member installs it for production. A package another member ships and
 * this one never declares is left as production, as it would be with no scope at all. When the member's
 * scope cannot be read with certainty, no package gets one.
 *
 * The root's graph is left out: its direct dependencies are every member's.
 */
async function scanWorkspaceMember(cwd: string, root: string): Promise<Manifest> {
  const { graph, ...rootManifest } = await scanLockfileSources(root);
  const scope = graph === undefined ? null : memberScope(graph, path.relative(root, cwd).split(path.sep).join('/'));
  // The lockfile's record of this member has to match its package.json: a production dependency added
  // since would have its packages read as someone else's. And the root can declare the command that runs
  // the member, so a root command that runs dev tooling leaves scope as unknown as the member's own would.
  const trusted = scope !== null
    && [...productionDependencyNames(cwd, { peers: false })].every((name) => scope.productionNames.has(name))
    && startRunsDevTooling(root) === false;

  return {
    ...rootManifest,
    packages: rootManifest.packages.map(({ dev: everywhere, ...entry }) => {
      if (!trusted) return entry;
      const identity = identityOf(entry);
      // Development-only for the whole workspace is development-only for each member of it.
      return { ...entry, dev: !scope.production.has(identity) && (everywhere === true || scope.development.has(identity)) };
    }),
    warnings: [
      ...(rootManifest.warnings ?? []),
      `No lockfile here; read the workspace's at ${path.relative(cwd, root) || '.'}, which lists every workspace member's packages.`,
    ],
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
  const parsedSources: Array<{ packages: PackageEntry[]; filename: string; graph: DependencyGraph | null }> = [];

  for (const candidate of candidates) {
    let packages: PackageEntry[];
    const report = newReport();
    const graph = candidate.strategy === 'node-modules-walk' ? null : newGraph();
    try {
      packages = await runStrategy(candidate, cwd, report, graph ?? undefined);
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
    // A scanner that dropped entries read only part of the graph as well.
    if (graph !== null && report.unreadable > 0) graph.complete = false;
    parsedSources.push({ packages, filename: candidate.filename, graph });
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
      return manifestWith(source.packages, warnings, source.graph);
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

  // A package added since this lockfile was written pulls in dependencies it never recorded, and the
  // stale file can call one of them dev-only: its scope is not evidence.
  return manifestWith(firstParsed.packages.map(({ dev: _dev, ...entry }) => entry), warnings);
}

function manifestWith(packages: PackageEntry[], warnings: string[], graph: DependencyGraph | null = null): Manifest {
  return {
    ecosystem: 'npm',
    packages,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(graph !== null ? { graph } : {}),
  };
}

/** The other sources that are themselves name-complete — the only ones whose versions are worth comparing. */
function otherCompleteSources<T extends { packages: PackageEntry[]; filename: string }>(
  all: T[],
  current: { filename: string },
  declared: DeclaredDependency[],
): T[] {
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
  graph?: DependencyGraph,
): Promise<PackageEntry[]> {
  switch (detected.strategy) {
    case 'npm-lockfile':
      return parseNpmLockfile(detected.filePath, graph);
    case 'bun-lockfile':
      return parseBunLockfile(detected.filePath, report, graph);
    // The hand-written scanners. Each meets entries it was not written for, and each is asked to say how
    // many it dropped, because a manifest short a package reads exactly like a project without it.
    case 'pnpm-lockfile':
      return parsePnpmLockfile(detected.filePath, report, graph);
    case 'yarn-lockfile':
      return parseYarnLockfile(detected.filePath, report, graph);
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
 * `workspaces`) and holds a lockfile, when `cwd` is one of that workspace's members. Bounded, and stops at
 * a repository root. A workspace that does not list `cwd` (a monorepo or home directory that merely
 * contains it) is not its root: its lockfile describes other packages.
 */
async function workspaceRootAbove(cwd: string): Promise<string | null> {
  const start = path.resolve(cwd);
  let dir = start;
  // An app that is its own repository is not a member of anything above it.
  if (await exists(path.join(dir, '.git'))) return null;
  for (let i = 0; i < 8; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;

    const patterns = workspacePatterns(dir);
    if (patterns !== null && (await presentLockfiles(dir)).some((candidate) => candidate.strategy !== 'node-modules-walk')) {
      return isWorkspaceMember(patterns, path.relative(dir, start).split(path.sep).join('/')) ? dir : null;
    }
    if (await exists(path.join(dir, '.git'))) return null;
  }

  return null;
}

/**
 * The member patterns a directory declares, from package.json `workspaces` (an array, or `{ packages }`)
 * and pnpm-workspace.yaml `packages:`. Null when it declares no workspace; a declaration that cannot be
 * read gives no patterns, so nothing is its member.
 */
function workspacePatterns(dir: string): string[] | null {
  let declares = false;
  const patterns: string[] = [];
  const strings = (value: unknown) => {
    if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') patterns.push(item);
  };

  const pnpm = readText(path.join(dir, 'pnpm-workspace.yaml'));
  if (pnpm !== undefined) {
    declares = true;
    if (pnpm !== null) for (const item of pnpmPackages(pnpm)) patterns.push(item);
  }

  const text = readText(path.join(dir, 'package.json'));
  if (typeof text === 'string') {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null && Object.hasOwn(parsed, 'workspaces')) {
        declares = true;
        const workspaces = (parsed as { workspaces: unknown }).workspaces;
        strings(Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | null)?.packages);
      }
    } catch {
      // Not JSON: declares nothing, as before.
    }
  }

  return declares ? patterns : null;
}

/** The `packages:` list of a pnpm-workspace.yaml, block or flow style. */
export function pnpmPackages(text: string): string[] {
  const unquote = (item: string) => item.split(/\s#/)[0]!.trim().replace(/^"(.*)"$|^'(.*)'$/, '$1$2');
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => /^packages[ \t]*:/.test(line));
  if (at === -1) return [];
  const rest = lines[at]!.slice(lines[at]!.indexOf(':') + 1).trim();
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    return close === -1 ? [] : rest.slice(1, close).split(',').map(unquote).filter((item) => item !== '');
  }
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (/^[ \t]*(#.*)?$/.test(line)) continue;
    const item = /^[ \t]*-[ \t]+(.*)$/.exec(line);
    if (item === null) break; // the next top-level key
    out.push(unquote(item[1]!));
  }
  return out;
}

/**
 * Whether the relative path `member` is listed by the workspace patterns: an exact path, `*` within one
 * segment, `**` across any number, and `!` patterns excluding. Any other glob syntax matches nothing.
 */
export function isWorkspaceMember(patterns: string[], member: string): boolean {
  const segments = member.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.includes('..')) return false;
  const matches = (pattern: string) => {
    const parts = pattern.replace(/\\/g, '/').split('/').filter((part) => part !== '' && part !== '.');
    if (parts.length === 0 || parts.some((part) => /[?[\]{}()!+@]/.test(part) || part === '..')) return false;
    return globSegments(parts, segments);
  };
  let included = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (matches(pattern.slice(1))) return false;
    } else if (!included && matches(pattern)) {
      included = true;
    }
  }
  return included;
}

/** Path segments against glob segments, `**` spanning any number of them. Dynamic programming: linear in both. */
function globSegments(parts: string[], segments: string[]): boolean {
  // next[j]: parts from i+1 match segments from j.
  let next = segments.map(() => false).concat(true);
  for (let i = parts.length - 1; i >= 0; i--) {
    const current = new Array<boolean>(segments.length + 1).fill(false);
    for (let j = segments.length; j >= 0; j--) {
      current[j] = parts[i] === '**'
        ? next[j]! || (j < segments.length && current[j + 1]!)
        : j < segments.length && wildcard(parts[i]!, segments[j]!) && next[j + 1]!;
    }
    next = current;
  }
  return next[0]!;
}

/** One segment against a pattern whose only special character is `*`, without backtracking blow-up. */
function wildcard(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] !== '*' && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}
