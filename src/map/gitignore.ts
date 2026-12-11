import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/**
 * Whether git ignores a directory, read from the project's `.gitignore` files without running git.
 *
 * A subset of gitignore, and a deliberately one-sided one: the answer is "ignored" only when a plain
 * pattern says so and nothing could take it back. A negation that could reach the directory or anything
 * in it, or a pattern this reader does not understand (a character class, an escape), never counts as
 * ignored. Reading "not ignored" for a directory git does ignore costs nothing but a weaker claim; the
 * opposite would let a directory holding real source pass as build output.
 *
 * Files read: `.gitignore` in each directory from the repository root (the nearest enclosing directory
 * holding `.git`, at most eight levels up; the project itself when none is found) down to the directory's
 * parent. `.git/info/exclude` and global excludes are not read, so a directory ignored only there reads as
 * not ignored.
 */
export function createGitignoreMatcher(cwd: string): (relDir: string) => boolean {
  const root = repositoryRoot(cwd);
  const cache = new Map<string, Rule[]>();
  const rulesIn = (dir: string): Rule[] => {
    let rules = cache.get(dir);
    if (rules === undefined) {
      rules = parse(readText(join(dir, '.gitignore')));
      cache.set(dir, rules);
    }
    return rules;
  };

  return (relDir: string): boolean => {
    const target = join(cwd, relDir);
    const segments = relative(root, target).split(sep).filter((segment) => segment !== '');
    if (segments.length === 0 || segments.includes('..')) return false;
    let ignored = false;
    // The .gitignore of every directory above the target, from the root down: each one's patterns are
    // relative to where that file sits.
    for (let depth = 0; depth < segments.length; depth++) {
      const base = join(root, ...segments.slice(0, depth));
      const below = segments.slice(depth);
      for (const rule of rulesIn(base)) {
        if (rule.kind === 'unsupported') return false;
        if (rule.kind === 'negate') {
          if (rule.couldReach(below)) return false;
          continue;
        }
        if (rule.matchesPrefix(below)) ignored = true;
      }
    }
    return ignored;
  };
}

type Rule =
  | { kind: 'ignore'; matchesPrefix: (segments: string[]) => boolean }
  | { kind: 'negate'; couldReach: (segments: string[]) => boolean }
  | { kind: 'unsupported' };

function parse(text: string | null): Rule[] {
  if (text === null) return [];
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (line === '' || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    let pattern = negate ? line.slice(1) : line;
    if (/[[\]\\]/.test(pattern)) {
      // Outside what this reader handles. A negation it cannot read could re-include anything, so it
      // forfeits every answer from this file; a plain pattern it cannot read just matches nothing.
      if (negate) rules.push({ kind: 'unsupported' });
      continue;
    }
    pattern = pattern.replace(/\/+$/, '');
    if (pattern === '') continue;
    const anchored = pattern.includes('/');
    pattern = pattern.replace(/^\/+/, '');
    const parts = pattern.split('/');
    const regex = globRegex(parts);
    // A pattern with no slash matches a name at any depth; one with a slash, a path from this file's directory.
    const matchesAt = (segments: string[], end: number): boolean =>
      regex.test(anchored ? segments.slice(0, end).join('/') : segments[end - 1]!);
    if (!negate) {
      rules.push({ kind: 'ignore', matchesPrefix: (segments) => segments.some((_, i) => matchesAt(segments, i + 1)) });
      continue;
    }
    // Re-includes the directory or one above it. A negation of something INSIDE an excluded directory
    // has no effect (git does not descend into an excluded directory), so only these can take it back.
    rules.push({ kind: 'negate', couldReach: (segments) => segments.some((_, i) => matchesAt(segments, i + 1)) });
  }
  return rules;
}

/** `*` within a segment, `?` one character, `**` across segments. Everything else is literal. */
function globRegex(parts: string[]): RegExp {
  const segment = (part: string) => part
    .split('')
    .map((c) => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : c.replace(/[.+^${}()|]/g, '\\$&')))
    .join('');
  let source = '';
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    if (part === '**') source += last ? '.*' : '(?:[^/]+/)*';
    else source += segment(part) + (last ? '' : '/');
  });
  return new RegExp(`^${source}$`);
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** The nearest directory at or above `cwd` holding `.git`, at most eight levels up; `cwd` when none. */
function repositoryRoot(cwd: string): string {
  let dir = cwd;
  for (let i = 0; i <= 8; i++) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return cwd;
}
