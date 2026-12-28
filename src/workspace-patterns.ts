// Which directories a repository declares as workspace packages, from package.json `workspaces` and
// pnpm-workspace.yaml.

import path from 'node:path';

import { readText } from './parsers/run-commands.js';

/**
 * The member patterns a directory declares, from package.json `workspaces` (an array, or `{ packages }`)
 * and pnpm-workspace.yaml `packages:`. Null when it declares no workspace; a declaration that cannot be
 * read gives no patterns, so nothing is its member.
 */
export function workspacePatterns(dir: string): string[] | null {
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
 * segment, `**` across any number, and `!` patterns excluding. Any other glob syntax (`?`, classes, braces,
 * groups, and extglobs such as `@(a|b)`) matches nothing. Every other character is a literal one in a
 * directory name: `@`, `+` and `!` inside a path (`packages/@scope/*`) are glob syntax only before `(`.
 */
export function isWorkspaceMember(patterns: string[], member: string): boolean {
  const segments = member.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.includes('..')) return false;
  const matches = (pattern: string) => {
    const parts = pattern.replace(/\\/g, '/').split('/').filter((part) => part !== '' && part !== '.');
    if (parts.length === 0 || parts.some((part) => /[?[\]{}()]/.test(part) || part === '..')) return false;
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
