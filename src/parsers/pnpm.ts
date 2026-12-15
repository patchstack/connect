import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { PatchstackError, type PackageEntry } from '../types.js';
import { recordUnreadable, type ParseReport } from './report.js';
import { addEdge, newImporter, type DependencyGraph } from './graph.js';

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
export async function parsePnpmLockfile(
  lockfilePath: string,
  report?: ParseReport,
  graph?: DependencyGraph,
): Promise<PackageEntry[]> {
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

  const tree = yamlTree(lines);
  const located = locatedVersions(tree);
  if (graph) readPnpmGraph(tree, major, located, graph);

  const entries: PackageEntry[] = [];
  for (const key of packageKeys) {
    const parsed = inventoryKey(key, located);
    if (parsed === null) {
      recordUnreadable(report, key);
      continue;
    }
    if (parsed === 'unrecorded') {
      // The key holds the URL the package came from, which can carry a registry credential: the sample
      // names the package only.
      recordUnreadable(report, `${parsePackageKey(key)!.name}@<url>`);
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

/**
 * Whether a key's version is where the package came from rather than its version: a tarball URL, a git
 * remote, a `file:` path. Such a locator can name a private registry, carry its credential
 * (`https://user:token@…`), or a path on this machine, and no advisory is written against it.
 */
const isLocator = (version: string): boolean => version.includes('://') || /^[a-z][a-z0-9+.-]*:/i.test(version);

/**
 * For each `packages:` entry whose key holds a locator, the version pnpm recorded beside it (`version:`),
 * or null when it recorded none. Keyed by the parsed `name@locator`, so a snapshot key with a peer suffix
 * finds its package too.
 */
function locatedVersions(tree: YamlNode): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const block = tree.children.get('packages');
  for (const [key, entry] of block?.children ?? []) {
    const parsed = parsePackageKey(key);
    if (parsed === null || !isLocator(parsed.version)) continue;
    const recorded = entry.children.get('version')?.value;
    const version = recorded === undefined ? null : unquote(recorded.trim());
    out.set(`${parsed.name}@${parsed.version}`, version !== null && version !== '' && !isLocator(version) ? version : null);
  }
  return out;
}

/**
 * A key as the inventory reports it: the recorded version in place of a locator, `unrecorded` when there
 * is none to report, null when the key does not parse.
 */
function inventoryKey(key: string, located: Map<string, string | null>): ParsedKey | 'unrecorded' | null {
  const parsed = parsePackageKey(key);
  if (parsed === null || !isLocator(parsed.version)) return parsed;
  const version = located.get(`${parsed.name}@${parsed.version}`);
  return version === undefined || version === null ? 'unrecorded' : { name: parsed.name, version };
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
  // A locator (`https://user@host/x.tgz`) holds an `@` too, and is this package's own key, not an alias.
  if (/^@?[^@()]+@[^@]/.test(version) && !/^\d/.test(version) && !isLocator(version)) return version;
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
  const importers = new Set<string>();
  const productionLinks: (string | null)[] = [];
  const unresolvedSnapshots = new Set<string>();

  // importers > <path> > dependencies|optionalDependencies > <name>: > version: <v>
  let section: 'importers' | 'snapshots' | null = null;
  let importerIndent = -1;
  let importerFieldIndent = -1;
  let importer = '';
  let prodSection = false;
  let depEntryIndent = -1;
  let depName: string | null = null;
  let snapshot: string | null = null;
  let snapshotIndent = -1;
  let snapshotFieldIndent = -1;

  const recordRoot = (name: string, version: string) => {
    const target = snapshotKey(name, version);
    if (target !== null) roots.push(target);
    else {
      const link = version.slice('link:'.length).replaceAll('\\', '/');
      productionLinks.push(link === '' || posix.isAbsolute(link) || /^[a-z]:/i.test(link)
        ? null : posix.normalize(posix.join(importer, link)));
    }
  };

  for (const line of lines) {
    if (isBlankOrComment(line)) continue;
    const indent = indentOf(line);
    const trimmed = line.trim();
    if (indent === 0) {
      if (depName !== null) return null;
      section = trimmed === 'importers:' ? 'importers' : trimmed === 'snapshots:' ? 'snapshots' : null;
      prodSection = false;
      snapshot = null;
      depName = null;
      continue;
    }
    if (section === 'importers') {
      const key = stripTrailingColon(trimmed);
      const kv = keyValue(trimmed);
      if (importerIndent < 0) importerIndent = indent;
      if (indent === importerIndent) {
        if (depName !== null || (key === null && kv?.[1] !== '{}')) return null;
        importer = posix.normalize(unquote(key ?? kv![0]));
        importers.add(importer);
        importerFieldIndent = -1;
        prodSection = false;
        continue;
      }
      if (importerFieldIndent < 0) importerFieldIndent = indent;
      if (indent === importerFieldIndent) {
        if (depName !== null) return null;
        const field = key ?? kv?.[0];
        prodSection = field === 'dependencies' || field === 'optionalDependencies';
        // A flow mapping is valid YAML, but its edges are outside this line reader's vocabulary.
        if (prodSection && key === null && kv?.[1] !== '{}') return null;
        depEntryIndent = -1;
        continue;
      }
      if (!prodSection) continue;
      if (depEntryIndent < 0) depEntryIndent = indent;
      if (indent === depEntryIndent) {
        if (depName !== null) return null;
        if (key !== null) depName = unquote(key);
        else if (kv) recordRoot(kv[0], kv[1]);
        else return null;
      } else if (kv?.[0] === 'version' && depName !== null) {
        recordRoot(depName, kv[1]);
        depName = null;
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
        snapshotFieldIndent = -1;
        graph.set(snapshot, graph.get(snapshot) ?? []);
        prodSection = false;
        continue;
      }
      const key = stripTrailingColon(trimmed);
      const kv = keyValue(trimmed);
      if (snapshotFieldIndent < 0) snapshotFieldIndent = indent;
      if (indent === snapshotFieldIndent) {
        // `dependencies:` and `optionalDependencies:` ship; `transitivePeerDependencies:` is a list of names.
        const field = key ?? kv?.[0];
        prodSection = field === 'dependencies' || field === 'optionalDependencies';
        if (prodSection && key === null && kv?.[1] !== '{}') return null;
        continue;
      }
      if (!prodSection) continue;
      if (kv === null) return null;
      const target = snapshotKey(kv[0], kv[1]);
      if (target !== null) graph.get(snapshot)!.push(target);
      else unresolvedSnapshots.add(snapshot); // no importer path to resolve a snapshot-relative link
    }
  }

  if (importers.size === 0 || depName !== null || graph.size === 0
      || productionLinks.some((link) => link === null || !importers.has(link))) return null;
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const key = queue.pop()!;
    if (seen.has(key)) continue;
    const edges = graph.get(key);
    if (edges === undefined || unresolvedSnapshots.has(key)) return null;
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

interface YamlNode {
  value?: string;
  children: Map<string, YamlNode>;
}

/**
 * The block mappings of a pnpm lockfile as a tree: `key:` opens a child, `key: value` is a leaf. Sequence
 * items and flow collections other than `{}` are kept as leaf text, which is all the graph needs: every
 * edge pnpm writes is a `name: version` line inside a block mapping.
 */
function yamlTree(lines: string[]): YamlNode {
  const root: YamlNode = { children: new Map() };
  const stack: Array<{ indent: number; node: YamlNode }> = [{ indent: -1, node: root }];
  for (const line of lines) {
    if (isBlankOrComment(line)) continue;
    const indent = indentOf(line);
    const trimmed = line.trim();
    if (trimmed.startsWith('- ')) continue;
    while (stack.length > 1 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parent = stack[stack.length - 1]!.node;
    const opened = stripTrailingColon(trimmed);
    if (opened !== null) {
      const node: YamlNode = { children: new Map() };
      parent.children.set(unquote(opened), node);
      stack.push({ indent, node });
      continue;
    }
    const kv = keyValue(trimmed);
    if (kv !== null) parent.children.set(kv[0], { value: kv[1], children: new Map() });
  }
  return root;
}

const IMPORTER_GROUPS = ['dependencies', 'optionalDependencies', 'devDependencies'] as const;

/**
 * The graph pnpm records. Importers (the project and each workspace) declare the direct dependencies;
 * `snapshots:` (v9) or `packages:` (v5 to v8) hold each resolved package's own `dependencies` and
 * `optionalDependencies`, keyed exactly as the edges name them once the format's prefix is applied.
 * A `link:` target is a workspace, whose dependencies are roots of their own, so it is not an edge.
 */
function readPnpmGraph(
  tree: YamlNode,
  major: number | null,
  located: Map<string, string | null>,
  graph: DependencyGraph,
): void {
  if (major === null || major < 5 || major > 9) {
    graph.complete = false;
    return;
  }
  const block = tree.children.get(major >= 9 ? 'snapshots' : 'packages');
  if (block === undefined) {
    graph.complete = false;
    return;
  }

  const targetOf = (name: string, version: string): string | null => {
    if (version.startsWith('link:')) return null;
    if (major >= 9) return snapshotKey(name, version);
    if (version.startsWith('/') || version.startsWith('file:')) return version;
    return major === 5 ? `/${name}/${version}` : `/${name}@${version}`;
  };

  for (const key of block.children.keys()) {
    // Named as the inventory names it, so each node meets its package entry.
    const parsed = inventoryKey(key, located);
    if (parsed === null || parsed === 'unrecorded') {
      graph.complete = false;
      continue;
    }
    graph.nodes.set(key, parsed);
  }

  const link = (from: string | null, name: string, version: string, required: boolean): string | null => {
    const target = targetOf(name, version);
    if (target === null) return null;
    if (!graph.nodes.has(target)) {
      if (required) graph.complete = false;
      return null;
    }
    if (from !== null) addEdge(graph, from, target);
    return target;
  };

  // Every edge pnpm writes is a line of a block mapping. A group written any other way but empty holds
  // edges this reader does not see.
  const groupOf = (entry: YamlNode, group: string): YamlNode | undefined => {
    const node = entry.children.get(group);
    if (node?.value !== undefined && node.value !== '{}') graph.complete = false;
    return node;
  };

  const unfollowed = new Set<string>();
  for (const [key, entry] of block.children) {
    if (!graph.nodes.has(key)) continue;
    for (const group of ['dependencies', 'optionalDependencies'] as const) {
      for (const [name, dep] of groupOf(entry, group)?.children ?? []) {
        if (dep.value === undefined) continue;
        if (dep.value.startsWith('link:')) unfollowed.add(key);
        link(key, name, dep.value, group === 'dependencies');
      }
    }
  }
  graph.unfollowed = unfollowed;

  // v9 always, and workspaces before it, list importers; a single-project v5 to v8 lockfile puts the
  // groups at the top level.
  const importers = tree.children.get('importers');
  const declarations: Array<[string | null, YamlNode]> = importers !== undefined ? [...importers.children] : [[null, tree]];
  if (importers !== undefined) graph.importers = new Map();
  for (const [importerPath, importer] of declarations) {
    const prod = new Set<string>();
    const declared = new Map<string, string>();
    for (const group of IMPORTER_GROUPS) {
      for (const [name, dep] of groupOf(importer, group)?.children ?? []) {
        // `name: 1.0.0` (v5) or `name:` with `specifier:` and `version:` children (v6 and later).
        const version = dep.value ?? dep.children.get('version')?.value;
        if (version === undefined) {
          graph.complete = false;
          continue;
        }
        if (group !== 'devDependencies') prod.add(name);
        if (!declared.has(name)) declared.set(name, version);
      }
    }
    const own = newImporter();
    own.productionNames = prod;
    // `.` is the root, and a member is named by its path from it.
    const base = importerPath === null ? '' : posix.normalize(importerPath);
    if (importerPath !== null) graph.importers?.set(base === '.' ? '' : base, own);
    for (const [name, version] of declared) {
      const dev = !prod.has(name);
      if (version.startsWith('link:')) {
        const target = version.slice('link:'.length).replaceAll('\\', '/');
        const resolved = posix.normalize(posix.join(base, target));
        // An absolute link leads to a folder this lockfile says nothing about. So does a relative one out
        // of the workspace, which names an importer the lockfile does not have.
        if (target === '' || posix.isAbsolute(target) || /^[a-z]:/i.test(target)) own.complete = false;
        else (dev ? own.developmentLinks : own.productionLinks).push(resolved === '.' ? '' : resolved);
        continue;
      }
      const id = link(null, name, version, true);
      if (id !== null) {
        graph.roots.push({ name, id, dev });
        (dev ? own.development : own.production).push(id);
      }
    }
  }
}
