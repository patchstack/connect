// What `protect` and `setup` record about the files they change, so `protect --remove` takes back only that.
//
// The record is `protect-edits.json` in the guard's `patchstack` directory. It holds the text `protect`
// inserted into tsconfig.json and a digest of each rules file there as `protect` or `setup` last wrote it.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeProjectFileSync } from '../../safe-file.js';

export const EDITS_FILE = 'protect-edits.json';

export interface Edits {
  tsconfig?: { inserted: string; at: number };
  /** sha256 of each rules file in the directory, by file name, without the `_patchstack` stamps. */
  rules?: Record<string, string>;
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

/** Record the rules file at `path` (absolute) as just written, where it sits in a `patchstack` directory. */
export function recordRulesFile(cwd: string, path: string): void {
  if (basename(dirname(path)) !== 'patchstack') return;
  const digest = rulesDigest(readFileSync(path, 'utf8'));
  if (digest === null) return;
  updateEdits(cwd, dirname(path), (edits) => ({ ...edits, rules: { ...edits.rules, [basename(path)]: digest } }));
}
