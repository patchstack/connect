// What `protect` and `setup` record about the files they change, so `protect --remove` takes back only that.
//
// `protect-edits.json`, in the guard's `patchstack` directory, holds the text `protect` inserted into
// tsconfig.json. `.patchstack-rules.json`, at the project's root, holds a digest of each rules file as
// `protect` or `setup` last wrote it, and that `protect` connected the guard, so an install or build can
// put it back (see repair.ts).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { writeProjectFileSync } from '../../safe-file.js';

export const EDITS_FILE = 'protect-edits.json';

export interface Edits {
  /** The `resolveJsonModule` option protect turned on. */
  tsconfig?: { inserted: string; at: number };
  /** The option protect turned on for an entry that imports the guard as guard.ts, by name. */
  tsconfigTsImports?: { inserted: string; at: number; option: string };
  /** The text `protect` inserted into another config file (React Router's middleware flag), and where. */
  config?: { file: string; inserted: string; at: number };
}

export function readEdits(file: string): Edits {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8')) as Edits;
}

/** Merge `patch` into the record in `dir` (absolute). */
export function updateEdits(cwd: string, dir: string, patch: (edits: Edits) => Edits): void {
  const file = join(dir, EDITS_FILE);
  let edits: Edits;
  try {
    edits = readEdits(file);
  } catch {
    edits = {};
  }
  writeProjectFileSync(cwd, file, `${JSON.stringify(patch(edits), null, 2)}\n`, { encoding: 'utf8' });
}

/**
 * The digest of a rules file's text. The `_patchstack` namespace is left out: `scan` stamps the build
 * identity there on every build, which is not an edit to the rules. Null for text that is not a JSON object.
 */
export function rulesDigest(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { _patchstack: _stamps, ...rules } = parsed as Record<string, unknown>;
  return createHash('sha256').update(JSON.stringify(rules)).digest('hex');
}

/** Where `protect` and `setup` record the rules files they write, at the project's root. */
export const RULES_RECORD = '.patchstack-rules.json';

/** The digest of each rules file as `protect` or `setup` last wrote it, by its path from the project root. */
export function readRulesRecord(cwd: string): Record<string, string> {
  const rules = (JSON.parse(readFileSync(join(cwd, RULES_RECORD), 'utf8')) as { rules?: unknown }).rules;
  return rules !== null && typeof rules === 'object' ? (rules as Record<string, string>) : {};
}

export function writeRulesRecord(cwd: string, rules: Record<string, string>, guard = readGuardRecord(cwd)): void {
  writeProjectFileSync(cwd, join(cwd, RULES_RECORD), `${JSON.stringify({ rules, ...(guard === undefined ? {} : { guard }) }, null, 2)}\n`, { encoding: 'utf8' });
}

/**
 * What `protect` left at the project's root: the guard connected, with the parts of the probe wiring it put
 * in; `not-connected`, a guard scaffolded and left to finish by hand; `removed`, taken out by `protect
 * --remove` with files left for a person. `member`: the workspace package the app is in, where the guard is
 * at the workspace root. Undefined where no release that records it has run.
 */
export type GuardRecord = { adapter: string; probes: string[]; member?: string } | 'not-connected' | 'removed';

export function readGuardRecord(cwd: string): GuardRecord | undefined {
  try {
    const { guard } = JSON.parse(readFileSync(join(cwd, RULES_RECORD), 'utf8')) as { guard?: unknown };
    if (guard === 'not-connected' || guard === 'removed') return guard;
    const { adapter, probes, member } = (guard ?? {}) as { adapter?: unknown; probes?: unknown; member?: unknown };
    return typeof adapter === 'string' ? { adapter, probes: Array.isArray(probes) ? probes.filter((part) => typeof part === 'string') : [], ...(typeof member === 'string' ? { member } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** Record `guard`. Nothing is written where the record already says so. */
export function recordGuard(cwd: string, guard: GuardRecord): void {
  if (JSON.stringify(readGuardRecord(cwd)) === JSON.stringify(guard)) return;
  let rules: Record<string, string> = {};
  try {
    rules = readRulesRecord(cwd);
  } catch {
    // None yet, or unreadable: written again.
  }
  writeRulesRecord(cwd, rules, guard);
}

/** Record the rules file at `path` (absolute) as just written. */
export function recordRulesFile(cwd: string, path: string): void {
  const digest = rulesDigest(readFileSync(path, 'utf8'));
  if (digest === null) return;
  let rules: Record<string, string> = {};
  try {
    if (existsSync(join(cwd, RULES_RECORD))) rules = readRulesRecord(cwd);
  } catch {
    // An unreadable record is written again with this file in it.
  }
  writeRulesRecord(cwd, { ...rules, [relative(cwd, path).split(sep).join('/')]: digest });
}

const GUARD_FILES = [
  ...['patchstack', 'src/patchstack', 'server/patchstack', 'src/integrations/patchstack'].flatMap((dir) => ['ts', 'js', 'mjs', 'cjs'].map((ext) => `${dir}/guard.${ext}`)),
  'app/patchstack/guard.server.ts', 'src/patchstack/guard.server.ts',
  'patchstack.next.ts', 'patchstack.next.js', 'src/patchstack.next.ts', 'src/patchstack.next.js',
  'server/middleware/patchstack.ts', 'server/middleware/patchstack.js',
];

/** The guard files `protect` writes that are in the app at `cwd`. */
export function guardFilesIn(cwd: string): string[] {
  return GUARD_FILES.filter((file) => existsSync(join(cwd, file)));
}
