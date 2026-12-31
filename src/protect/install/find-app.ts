// Locate the source file + variable where an app instance is created, for the register-into-app
// adapters (Express/Fastify/NestJS). Dependency-free: walk the project for a source
// file matching `re`, which MUST capture the app variable name in group 1.

import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { guardFilesIn, readGuardRecord } from './rules-record.js';
import { workspacePackageDirs } from './workspaces.js';

// Build/output/test dirs are skipped so we never patch a COMPILED artifact (e.g. dist/main.js) —
// which would leave the real src/ entry unprotected and vary by machine.
const SKIP_DIRS = new Set([
  'node_modules', 'patchstack', 'dist', 'build', 'out', 'coverage', '.next', '.output', '.svelte-kit',
  'test', 'tests', '__tests__', 'e2e', 'examples', 'fixtures', '__fixtures__',
]);
const MAX_DEPTH = 8;

/**
 * A test kept beside the code it covers (`entry.test.ts`, `entry.spec.js`), skipped for the same reason as
 * the test directories above: an app a test starts serves no traffic, so a guard there protects nothing.
 */
const TEST_FILE = /\.(?:test|spec)\.(?:tsx?|jsx?|mjs|cjs)$/;

export interface AppInstance {
  relPath: string;
  appVar: string;
  /**
   * Other files that create a server of their own and listen on it. Each needs its own guard.
   *
   * The app variable comes with the path, because the questions asked of the wired entry — is the guard
   * bound, is it registered on that instance, is it after the parser, is any route above it — are the same
   * questions for a second server, and none of them can be asked from a filename alone.
   */
  others: Array<{ relPath: string; appVar: string }>;
}

/**
 * The app instance to wire, plus any OTHER server this project starts.
 *
 * A project can have more than one server — an API and an admin app, a worker with its own port. Taking the
 * first file in alphabetical order picks one of them for reasons that have nothing to do with which one
 * serves the traffic, and wires it while reporting the project protected. So every match is collected: the
 * one that looks most like the main entry is wired, and the rest are named, because a guard on one server
 * is not a guard on the other.
 *
 * "Another server" means a file that both creates an instance and listens on it. An instance created and
 * handed back to a caller is a plugin or a factory, and is served through whichever app mounts it.
 */
export function findAppInstance(cwd: string, re: RegExp): AppInstance | null {
  const found: Array<{ relPath: string; appVar: string; listens: boolean; source: string }> = [];
  // A frontend src/ directory can coexist with a root server entry or another server directory.
  eachSource(cwd, (relPath, source) => {
    const m = re.exec(source);
    if (m) found.push({ relPath, appVar: m[1]!, listens: listensOn(source, m[1]!), source });
  });
  if (found.length === 0) return null;

  const members = memberDirs(cwd);
  const elsewhere = new Set(found.filter((f) => memberOf(members, f.relPath) !== undefined && !servesRoot(cwd, members, f)));
  const declared = declaredEntries(cwd);
  const chosen = found
    .filter((f) => !elsewhere.has(f))
    .sort((a, b) => rankEntry({ ...a, declared: declared.has(a.relPath) }, { ...b, declared: declared.has(b.relPath) }))[0];
  if (chosen === undefined) return null;

  return {
    relPath: chosen.relPath,
    appVar: chosen.appVar,
    // A workspace package with a guard of its own is checked there.
    others: found.filter((f) => f !== chosen && f.listens && !hasOwnGuard(cwd, memberOf(members, f.relPath))).map((f) => ({ relPath: f.relPath, appVar: f.appVar })),
  };
}

/** Each source file of the app under `cwd`, in the same order on every machine. */
function eachSource(cwd: string, visit: (relPath: string, source: string) => void): void {
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
      const p = join(dir, name);
      let st;
      try {
        st = lstatSync(p); // lstat, not stat — do NOT follow symlinks (avoids symlink-cycle recursion)
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p, depth + 1);
      else if (/\.(?:tsx?|jsx?|mjs|cjs)$/.test(name) && !TEST_FILE.test(name)) {
        try {
          visit(relative(cwd, p).replace(/\\/g, '/'), readFileSync(p, 'utf8'));
        } catch {
          continue;
        }
      }
    }
  };
  walk(cwd, 0);
}

/** The packages the workspace root `cwd` declares, relative to it. */
const memberDirs = (cwd: string): string[] => workspacePackageDirs(cwd).map((dir) => relative(cwd, dir).replace(/\\/g, '/')).filter((dir) => dir !== '');

const memberOf = (members: string[], relPath: string): string | undefined => members.find((dir) => relPath.startsWith(`${dir}/`));

const hasOwnGuard = (cwd: string, member: string | undefined): boolean =>
  member !== undefined && (guardFilesIn(join(cwd, member)).length > 0 || typeof readGuardRecord(join(cwd, member)) === 'object');

/**
 * Whether a file of a workspace package is the app of the root: `protect` run at the root wires an app it
 * finds in a package, with the guard at the root. Before that, any may be; after it, the one on record, or,
 * with none on record, one that loads the root's guard or whose root has no server of its own.
 */
function servesRoot(cwd: string, members: string[], file: { relPath: string; source: string }): boolean {
  const record = readGuardRecord(cwd);
  if (typeof record === 'object') return record.member === memberOf(members, file.relPath);
  return guardFilesIn(cwd).length === 0 || loadsRootGuard(cwd, members, file.relPath, file.source) || !rootServes(cwd, members);
}

function loadsRootGuard(cwd: string, members: string[], relPath: string, source: string): boolean {
  return [...source.matchAll(/(?:\bfrom\s*|\brequire\s*\(\s*)["'](\.[^"'\n]*patchstack\/[^"'\n]+)["']/g)]
    .some((m) => memberOf(members, relative(cwd, resolve(cwd, dirname(relPath), m[1]!)).replace(/\\/g, '/')) === undefined);
}

function rootServes(cwd: string, members: string[]): boolean {
  if ([...declaredEntries(cwd)].some((entry) => memberOf(members, entry) === undefined)) return true;
  let serves = false;
  eachSource(cwd, (relPath, source) => { serves ||= memberOf(members, relPath) === undefined && /\.\s*listen\s*\(/.test(source); });
  return serves;
}

/** The workspace package whose app loads the guard at the root `cwd`, where none of the root's own files does. */
export function guardedMember(cwd: string): string | undefined {
  const members = memberDirs(cwd);
  if (members.length === 0) return undefined;
  const loading = new Set<string | undefined>();
  eachSource(cwd, (relPath, source) => { if (loadsRootGuard(cwd, members, relPath, source)) loading.add(memberOf(members, relPath)); });
  return loading.has(undefined) ? undefined : [...loading][0];
}

/** Does this file start a server on `appVar`, or only build one for somebody else to mount? */
function listensOn(source: string, appVar: string): boolean {
  return new RegExp(`\\b${appVar}\\s*\\.\\s*listen\\s*\\(`).test(source);
}

/** Basenames that conventionally name a server entry, best first. */
const ENTRY_NAMES = ['server', 'index', 'main', 'app'];

/**
 * Most-likely main entry first: the file the package itself names, then one that listens, then a
 * conventional entry name, then the shallowest path, then alphabetical.
 *
 * Alphabetical last only so the choice does not vary between machines — on its own it is not a reason to
 * prefer one server over another, which is why the ones not chosen are reported rather than dropped.
 */
function rankEntry(
  a: { relPath: string; listens: boolean; declared: boolean },
  b: { relPath: string; listens: boolean; declared: boolean },
): number {
  if (a.declared !== b.declared) return a.declared ? -1 : 1;
  if (a.listens !== b.listens) return a.listens ? -1 : 1;
  const named = entryRank(a.relPath) - entryRank(b.relPath);
  if (named !== 0) return named;
  const depth = a.relPath.split('/').length - b.relPath.split('/').length;
  if (depth !== 0) return depth;

  return a.relPath < b.relPath ? -1 : 1;
}

function entryRank(relPath: string): number {
  const base = (relPath.split('/').pop() ?? '').replace(/\.(?:tsx?|jsx?|mjs|cjs)$/, '');
  const index = ENTRY_NAMES.indexOf(base);

  return index === -1 ? ENTRY_NAMES.length : index;
}

/**
 * Files the package points at itself — `main`, `module`, and any file named by a start or dev script.
 *
 * The project's own answer to which file is the entry, and better than any guess made from the name.
 */
function declaredEntries(cwd: string): Set<string> {
  const paths = new Set<string>();
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  } catch {
    return paths;
  }

  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(/[\w./@-]+\.(?:tsx?|jsx?|mjs|cjs)/g)) {
      paths.add(match[0].replace(/^\.\//, ''));
    }
  };

  add(pkg.main);
  add(pkg.module);
  const scripts = pkg.scripts;
  if (typeof scripts === 'object' && scripts !== null) {
    for (const name of ['start', 'serve', 'dev']) add((scripts as Record<string, unknown>)[name]);
  }

  return paths;
}

/** Relative ESM specifier from `fromRel` to `toRel` (both repo-relative, extension stripped). */
export function importSpecifier(fromRel: string, toRel: string, preserveExtension = false): string {
  let spec = relative(dirname(fromRel), toRel).replace(/\\/g, '/');
  if (!preserveExtension) spec = spec.replace(/\.(?:ts|js)$/, '');
  if (!spec.startsWith('.')) spec = `./${spec}`;
  return spec;
}
