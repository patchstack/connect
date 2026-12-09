import { readFile } from 'node:fs/promises';
import { PatchstackError, type PackageEntry } from '../types.js';
import { recordUnreadable, type ParseReport } from './report.js';

/**
 * Parses pnpm-lock.yaml without pulling in a YAML library. We don't need full
 * YAML semantics — only the `packages:` block (the canonical list of every
 * installed package) and, for direct-dep marking, the dependency sections under
 * `importers:` (v9+) or at the top level (v6-v8 single-project).
 *
 * Supported pnpm-lock key formats:
 *   v5:    /pkg/1.0.0                /@scope/pkg/1.0.0
 *   v6-v8: /pkg@1.0.0                /@scope/pkg@1.0.0     (optional `(peer@x)` suffix)
 *   v9:    pkg@1.0.0                 @scope/pkg@1.0.0      (optional `(peer@x)` suffix, may be quoted)
 */
export async function parsePnpmLockfile(lockfilePath: string, report?: ParseReport): Promise<PackageEntry[]> {
  let raw: string;
  try {
    raw = await readFile(lockfilePath, 'utf8');
  } catch (cause) {
    throw new PatchstackError(
      `Could not read lockfile at ${lockfilePath}`,
      'LOCKFILE_NOT_FOUND',
      cause,
    );
  }

  const lines = raw.split(/\r?\n/);
  const directNames = collectDirectDepNames(lines);
  const packageKeys = collectPackagesBlockKeys(lines);
  const devFlags = collectPackagesDevFlags(lines);
  // v5-v8 mark a package `dev: true` when only devDependencies reach it, `dev: false` when only production
  // does, and leave the flag off when both do: so there, a missing flag is production. v9 dropped the flag
  // altogether, and an unknown version is not guessed at, so both read as unknown scope.
  const major = lockfileMajor(lines);
  // v9 has no flag, but the scope is still in the file: walk the resolved graph from every importer's
  // production dependencies. Anything that walk does not reach is only there for devDependencies.
  const v9Production = major === 9 ? v9ProductionKeys(lines) : null;
  const devKnown = (major !== null && major >= 5 && major <= 8) || v9Production !== null;

  if (packageKeys.length === 0) {
    throw new PatchstackError(
      `Lockfile at ${lockfilePath} has no "packages" entries`,
      'LOCKFILE_PARSE_ERROR',
    );
  }

  const entries: PackageEntry[] = [];
  for (const key of packageKeys) {
    const parsed = parsePackageKey(key);
    if (parsed === null) {
      recordUnreadable(report, key);
      continue;
    }
    entries.push({
      name: parsed.name,
      version: parsed.version,
      direct: directNames.has(parsed.name),
      ...(devKnown
        ? { dev: v9Production !== null ? !v9Production.has(unquote(key)) : devFlags.get(key) === true }
        : {}),
    });
  }

  return entries;
}

interface ParsedKey {
  name: string;
  version: string;
}

export function parsePackageKey(rawKey: string): ParsedKey | null {
  let k = rawKey.trim();
  if (k.length === 0) {
    return null;
  }

  if (
    (k.startsWith("'") && k.endsWith("'")) ||
    (k.startsWith('"') && k.endsWith('"'))
  ) {
    k = k.slice(1, -1);
  }

  if (k.startsWith('/')) {
    k = k.slice(1);
  }

  // Strip peer-dependency suffix used by v6+: `pkg@1.0.0(peer@1.0.0)(other@2)`.
  const parenIdx = k.indexOf('(');
  if (parenIdx >= 0) {
    k = k.slice(0, parenIdx);
  }

  // Split off the optional `@scope/` prefix so the remaining "body" contains
  // exactly one separator between the bare name and the version. npm forbids
  // both `@` and `/` inside the bare-name portion, so the first occurrence of
  // either character in the body is unambiguously the name/version separator.
  let scopePrefix = '';
  let body = k;
  if (k.startsWith('@')) {
    const firstSlash = k.indexOf('/');
    if (firstSlash <= 0) {
      return null;
    }
    scopePrefix = k.slice(0, firstSlash + 1);
    body = k.slice(firstSlash + 1);
  }

  const slashIdx = body.indexOf('/');
  const atIdx = body.indexOf('@');

  let sepIdx: number;
  if (slashIdx < 0 && atIdx < 0) {
    return null;
  } else if (slashIdx < 0) {
    sepIdx = atIdx;
  } else if (atIdx < 0) {
    sepIdx = slashIdx;
  } else {
    sepIdx = Math.min(slashIdx, atIdx);
  }

  const name = scopePrefix + body.slice(0, sepIdx);
  let version = body.slice(sepIdx + 1);

  // v5 peer suffix uses `_`: `1.0.0_react@18.2.0`.
  const underscoreIdx = version.indexOf('_');
  if (underscoreIdx >= 0) {
    version = version.slice(0, underscoreIdx);
  }

  if (name.length === 0 || version.length === 0) {
    return null;
  }

  return { name, version };
}

function indentOf(line: string): number {
  let i = 0;
  while (i < line.length && line[i] === ' ') {
    i++;
  }
  return i;
}

function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length === 0 || trimmed.startsWith('#');
}

/**
 * Collects keys directly nested under the top-level `packages:` block. Stops
 * when another top-level key (e.g. `snapshots:`) appears.
 */
function collectPackagesBlockKeys(lines: string[]): string[] {
  const keys: string[] = [];
  let inBlock = false;
  let childIndent: number | null = null;

  for (const line of lines) {
    if (isBlankOrComment(line)) {
      continue;
    }

    const indent = indentOf(line);

    if (!inBlock) {
      if (indent === 0 && line.trim() === 'packages:') {
        inBlock = true;
      }
      continue;
    }

    if (indent === 0) {
      break;
    }

    if (childIndent === null) {
      childIndent = indent;
    }

    if (indent !== childIndent) {
      continue;
    }

    const content = line.slice(indent);
    if (!content.endsWith(':')) {
      continue;
    }

    keys.push(content.slice(0, -1));
  }

  return keys;
}

/** The major of the top-level `lockfileVersion:` (`5.4`, `'6.0'`, `'9.0'`), or null when absent or unreadable. */
function lockfileMajor(lines: string[]): number | null {
  for (const line of lines) {
    const match = /^lockfileVersion:\s*['"]?(\d+)(?:\.\d+)?['"]?\s*$/.exec(line);
    if (match !== null) return Number(match[1]);
  }
  return null;
}

/**
 * The `dev:` flag of each entry in the top-level `packages:` block, keyed like collectPackagesBlockKeys.
 * Only a literal `true` or `false` counts; anything else leaves the entry without a flag.
 */
function collectPackagesDevFlags(lines: string[]): Map<string, boolean> {
  const flags = new Map<string, boolean>();
  let inBlock = false;
  let childIndent: number | null = null;
  let current: string | null = null;

  for (const line of lines) {
    if (isBlankOrComment(line)) {
      continue;
    }

    const indent = indentOf(line);

    if (!inBlock) {
      if (indent === 0 && line.trim() === 'packages:') {
        inBlock = true;
      }
      continue;
    }

    if (indent === 0) {
      break;
    }

    childIndent ??= indent;

    if (indent === childIndent) {
      const content = line.slice(indent);
      current = content.endsWith(':') ? content.slice(0, -1) : null;
      continue;
    }

    if (current === null || indent <= childIndent) {
      continue;
    }

    const match = /^dev:\s*(true|false)\s*$/.exec(line.trim());
    if (match !== null) {
      flags.set(current, match[1] === 'true');
    }
  }

  return flags;
}

/**
 * Collects direct dependency names. Looks in two places, since the format
 * differs across lockfile versions and workspaces:
 *
 *   1. `importers:` > `<importer>:` > `{dependencies,devDependencies,optionalDependencies}:`
 *      (v9 always, v6-v8 in workspaces)
 *   2. Top-level `{dependencies,devDependencies,optionalDependencies}:`
 *      (v6-v8 single-project lockfiles)
 *
 * Direct-dep marking is best-effort: a name absent from both is simply left as
 * not-direct, matching the npm parser's behaviour for transitive packages.
 */
function collectDirectDepNames(lines: string[]): Set<string> {
  const names = new Set<string>();
  collectFromImporters(lines, names);
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    collectFromTopLevelSection(lines, section, names);
  }
  return names;
}

const DEP_SECTIONS = new Set([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
]);

function collectFromImporters(lines: string[], out: Set<string>): void {
  let inImporters = false;
  let importerIndent: number | null = null;
  let inDepSection = false;
  let depSectionIndent: number | null = null;
  let leafIndent: number | null = null;

  for (const line of lines) {
    if (isBlankOrComment(line)) {
      continue;
    }
    const indent = indentOf(line);
    const trimmed = line.trim();

    if (!inImporters) {
      if (indent === 0 && trimmed === 'importers:') {
        inImporters = true;
      }
      continue;
    }

    if (indent === 0) {
      break;
    }

    // Track the indent at which importer entries (e.g. `.:`, `packages/foo:`) sit.
    if (importerIndent === null) {
      importerIndent = indent;
    }

    if (indent === importerIndent) {
      inDepSection = false;
      depSectionIndent = null;
      leafIndent = null;
      continue;
    }

    if (!inDepSection) {
      const key = stripTrailingColon(trimmed);
      if (key !== null && DEP_SECTIONS.has(key)) {
        inDepSection = true;
        depSectionIndent = indent;
      }
      continue;
    }

    if (depSectionIndent !== null && indent <= depSectionIndent) {
      // Reset — we've exited the dep section. Reconsider this line.
      inDepSection = false;
      depSectionIndent = null;
      leafIndent = null;
      const key = stripTrailingColon(trimmed);
      if (key !== null && DEP_SECTIONS.has(key)) {
        inDepSection = true;
        depSectionIndent = indent;
      }
      continue;
    }

    if (leafIndent === null) {
      leafIndent = indent;
    }

    if (indent !== leafIndent) {
      continue;
    }

    const name = extractLeafName(trimmed);
    if (name !== null) {
      out.add(name);
    }
  }
}

function collectFromTopLevelSection(
  lines: string[],
  section: string,
  out: Set<string>,
): void {
  let inSection = false;
  let leafIndent: number | null = null;

  for (const line of lines) {
    if (isBlankOrComment(line)) {
      continue;
    }
    const indent = indentOf(line);
    const trimmed = line.trim();

    if (!inSection) {
      if (indent === 0 && trimmed === `${section}:`) {
        inSection = true;
      }
      continue;
    }

    if (indent === 0) {
      break;
    }

    if (leafIndent === null) {
      leafIndent = indent;
    }

    if (indent !== leafIndent) {
      continue;
    }

    const name = extractLeafName(trimmed);
    if (name !== null) {
      out.add(name);
    }
  }
}

function unquote(s: string): string {
  const t = s.trim();
  return (t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')) ? t.slice(1, -1) : t;
}

/** `name: value` on one line, both unquoted; null for a line that opens a nested block. */
function keyValue(trimmed: string): [string, string] | null {
  const m = /^('[^']+'|"[^"]+"|[^:\s]+):\s+(.+)$/.exec(trimmed);
  return m ? [unquote(m[1] ?? ''), unquote(m[2] ?? '')] : null;
}

/** The snapshot key a dependency `name` at `version` resolves to; null for a workspace link. */
function snapshotKey(name: string, version: string): string | null {
  if (version.startsWith('link:')) return null;
  // An alias resolves to another package: `string-width-cjs: string-width@4.2.3`.
  if (/^@?[^@()]+@[^@]/.test(version) && !/^\d/.test(version)) return version;
  return `${name}@${version}`;
}

/**
 * pnpm 9: the package keys (peer suffix stripped) that some importer's `dependencies` or
 * `optionalDependencies` reach through `snapshots:`. Null when the graph cannot be walked with certainty
 * (no snapshots, or an edge naming a snapshot that is not there): scope is then unknown, never guessed.
 */
function v9ProductionKeys(lines: string[]): Set<string> | null {
  const roots: string[] = [];
  const graph = new Map<string, string[]>();

  // importers > <path> > dependencies|optionalDependencies > <name>: > version: <v>
  let section: 'importers' | 'snapshots' | null = null;
  let prodSection = false;
  let sectionIndent = -1;
  let depName: string | null = null;
  let depIndent = -1;
  let snapshot: string | null = null;
  let snapshotIndent = -1;

  for (const line of lines) {
    if (isBlankOrComment(line)) continue;
    const indent = indentOf(line);
    const trimmed = line.trim();
    if (indent === 0) {
      section = trimmed === 'importers:' ? 'importers' : trimmed === 'snapshots:' ? 'snapshots' : null;
      prodSection = false;
      snapshot = null;
      depName = null;
      continue;
    }
    if (section === 'importers') {
      const key = stripTrailingColon(trimmed);
      if (key !== null && DEP_SECTIONS.has(key)) {
        prodSection = key !== 'devDependencies';
        sectionIndent = indent;
        depName = null;
        continue;
      }
      if (indent <= sectionIndent) { prodSection = false; depName = null; }
      if (!prodSection) continue;
      if (key !== null && (depName === null || indent <= depIndent)) {
        depName = unquote(key);
        depIndent = indent;
        continue;
      }
      const kv = keyValue(trimmed);
      if (kv && kv[0] === 'version' && depName !== null && indent > depIndent) {
        const target = snapshotKey(depName, kv[1]);
        if (target !== null) roots.push(target);
      } else if (kv && indent === sectionIndent + 2 && depName === null) {
        // A short-form importer entry, `name: version`.
        const target = snapshotKey(kv[0], kv[1]);
        if (target !== null) roots.push(target);
      }
      continue;
    }
    if (section === 'snapshots') {
      if (snapshot === null || indent <= snapshotIndent) {
        const key = stripTrailingColon(trimmed);
        if (key === null) {
          // A snapshot with nothing to say: `'foo@1.0.0': {}`.
          const kv = keyValue(trimmed);
          if (kv && kv[1] === '{}') graph.set(kv[0], graph.get(kv[0]) ?? []);
          snapshot = null;
          continue;
        }
        snapshot = unquote(key);
        snapshotIndent = indent;
        graph.set(snapshot, graph.get(snapshot) ?? []);
        prodSection = false;
        continue;
      }
      const key = stripTrailingColon(trimmed);
      if (key !== null) {
        // `dependencies:` and `optionalDependencies:` ship; `transitivePeerDependencies:` is a list of names.
        prodSection = key === 'dependencies' || key === 'optionalDependencies';
        sectionIndent = indent;
        continue;
      }
      if (indent <= sectionIndent) prodSection = false;
      if (!prodSection) continue;
      const kv = keyValue(trimmed);
      if (kv) {
        const target = snapshotKey(kv[0], kv[1]);
        if (target !== null) graph.get(snapshot)!.push(target);
      }
    }
  }

  if (graph.size === 0) return null;
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const key = queue.pop()!;
    if (seen.has(key)) continue;
    const edges = graph.get(key);
    if (edges === undefined) return null; // an edge into nothing: the walk can't vouch for scope
    seen.add(key);
    queue.push(...edges);
  }
  const production = new Set<string>();
  for (const key of seen) {
    const paren = key.indexOf('(');
    production.add(paren >= 0 ? key.slice(0, paren) : key);
  }
  return production;
}

function stripTrailingColon(s: string): string | null {
  if (!s.endsWith(':')) {
    return null;
  }
  return s.slice(0, -1).trim();
}

/**
 * Extracts the package name from a dependency-section leaf, handling both the
 * short form (`pkg: 1.0.0`) and the v9 expanded form (`pkg:` followed by
 * `specifier:` / `version:` children). Quoted scoped names like `'@scope/pkg':`
 * are unquoted.
 */
function extractLeafName(trimmed: string): string | null {
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx < 0) {
    return null;
  }
  let name = trimmed.slice(0, colonIdx).trim();
  if (name.length === 0) {
    return null;
  }
  if (
    (name.startsWith("'") && name.endsWith("'")) ||
    (name.startsWith('"') && name.endsWith('"'))
  ) {
    name = name.slice(1, -1);
  }
  return name.length > 0 ? name : null;
}
