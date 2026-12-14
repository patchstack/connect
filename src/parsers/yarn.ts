import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { PatchstackError, type PackageEntry } from '../types.js';
import { recordUnreadable, type ParseReport } from './report.js';
import { addEdge, type DependencyGraph } from './graph.js';

/**
 * Parses yarn.lock (yarn classic v1 and yarn berry v2+) without a YAML
 * dependency. Both generations share the same block structure — a top-level
 * mapping of comma-separated descriptor lists to a block containing a
 * `version` field — so we walk them with the same scanner and only branch on
 * the `version` syntax (`version "x"` for v1, `version: x` for berry).
 *
 * Direct vs transitive can't be derived from yarn.lock alone (yarn does not
 * record an importer manifest the way pnpm v9 does), so we cross-reference
 * the sibling `package.json` when present.
 */
export async function parseYarnLockfile(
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

  const blocks = parseBlocks(raw, report);
  if (blocks.length === 0) {
    throw new PatchstackError(
      `Lockfile at ${lockfilePath} contains no package entries`,
      'LOCKFILE_PARSE_ERROR',
    );
  }

  const directNames = await readDirectDepNames(path.dirname(lockfilePath));
  if (graph) await readYarnGraph(raw, path.dirname(lockfilePath), graph);

  const entries: PackageEntry[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    if (block.version.length === 0 || block.names.size === 0) {
      continue;
    }
    for (const name of block.names) {
      const dedupKey = `${name}@${block.version}`;
      if (seen.has(dedupKey)) {
        continue;
      }
      seen.add(dedupKey);
      entries.push({
        name,
        version: block.version,
        direct: directNames.has(name),
      });
    }
  }

  return entries;
}

interface Block {
  /** Set when no descriptor resolved and at least one was in a form this scanner does not read. */
  unreadable: boolean;
  names: Set<string>;
  version: string;
  /** The key line this block came from, kept so an unreadable one can be named rather than just counted. */
  key: string;
}

/** Keys that are not packages and are not meant to become one. */
const NON_PACKAGE_KEYS = new Set(['__metadata']);

function parseBlocks(raw: string, report?: ParseReport): Block[] {
  const lines = raw.split(/\r?\n/);
  const blocks: Block[] = [];
  let current: Block | null = null;

  const finalize = () => {
    if (current === null) {
      return;
    }
    if (current.version.length > 0 && current.names.size > 0) {
      blocks.push(current);
    } else if (current.unreadable) {
      // Only a block whose descriptors this scanner did not UNDERSTAND. A workspace or a file: entry
      // resolved no name on purpose, and reporting those would bury the one that matters.
      recordUnreadable(report, current.key);
    }
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const indent = countLeadingSpaces(line);

    if (indent === 0) {
      finalize();
      if (!trimmed.endsWith(':')) {
        continue;
      }
      // `__metadata:` (yarn berry header) has no `@` in any descriptor and
      // produces an empty names set, so it's naturally skipped on finalize.
      const keyLine = trimmed.slice(0, -1);
      const names = new Set<string>();
      let unreadable = false;
      for (const spec of splitDescriptors(keyLine)) {
        const classified = classifyDescriptor(spec);
        if (classified.name !== undefined) names.add(classified.name);
        else if (!classified.excluded) unreadable = true;
      }
      current = { names, version: '', key: keyLine, unreadable: unreadable && names.size === 0 };
      continue;
    }

    if (current === null) {
      continue;
    }

    const version = parseVersionField(trimmed);
    if (version !== null) {
      current.version = version;
    }
  }

  finalize();
  return blocks;
}

function countLeadingSpaces(line: string): number {
  let i = 0;
  while (i < line.length && line[i] === ' ') {
    i++;
  }
  return i;
}

/**
 * Splits a yarn descriptor key list on top-level commas. yarn quotes any
 * descriptor that contains characters needing escaping, so we respect quotes
 * while splitting to avoid breaking on commas inside (rare in practice but
 * cheap to handle).
 */
export function splitDescriptors(keyLine: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < keyLine.length; i++) {
    const c = keyLine[i];
    if (quote !== null) {
      current += c;
      if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      current += c;
      continue;
    }
    if (c === ',') {
      const piece = current.trim();
      if (piece.length > 0) {
        parts.push(piece);
      }
      current = '';
      continue;
    }
    current += c;
  }
  const tail = current.trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts.flatMap(splitQuotedList);
}

/**
 * Berry quotes a block's whole key when it resolves several descriptors:
 * `"path-key@npm:^3.0.0, path-key@npm:^3.1.0":`. Inside those quotes the commas separate descriptors, and
 * read as one descriptor the key names a package `^3.0.0, path-key`. A quoted range can hold a comma too
 * (`"weird@>=1, <2"`), so the piece is split only when every part is itself a descriptor.
 */
function splitQuotedList(piece: string): string[] {
  if (!(piece.length >= 2 && piece.startsWith('"') && piece.endsWith('"'))) return [piece];
  const inner = piece.slice(1, -1);
  if (!inner.includes(',') || inner.includes('"')) return [piece];
  const parts = inner.split(',').map((part) => part.trim());
  return parts.every((part) => /^(?:@[^/@\s]+\/)?[^@\s,]+@\S/.test(part)) ? parts : [piece];
}

/**
 * Protocols in a Berry descriptor that mean the entry is not a published registry package.
 *
 * `workspace:` is a local package in this repository; `patch:`, `virtual:` and `portal:` wrap another
 * descriptor; `file:`, `link:` and `exec:` point at the disk. None of them names something an advisory can
 * be about, and each of them puts an `@` in the range — so splitting on the last `@` treats part of the
 * range as part of the NAME and produces an entry naming a thing that does not exist.
 */
const NON_REGISTRY_PROTOCOLS = /^(?:workspace|patch|virtual|portal|file|link|exec|git|github|https?|ssh):/i;

/**
 * The package name from a yarn descriptor, or null when the descriptor is not a registry package.
 *
 * Handles `axios@^1.6.0`, `"@scope/pkg@^2.1.0"` and `"@scope/pkg@npm:2.1.0"`. The range is discarded — the
 * resolved version comes from the block's `version` field.
 *
 * Two things it must not do. It must not split inside a range: a Berry descriptor's range can contain `@`
 * of its own (`lodash@patch:lodash@npm%3A4.17.20#…`), and the last `@` is then inside the range. And it
 * must not report a non-registry entry as a package at all, because the resulting name is not one.
 *
 * An alias (`alias@npm:real@1.2.3`) resolves to the REAL package: that is what is installed, and what an
 * advisory would be about. The alias is what the app imports it by, which is not this inventory's question.
 */
export function extractName(rawSpec: string): string | null {
  return classifyDescriptor(rawSpec).name ?? null;
}

/**
 * A descriptor's package name, or why there isn't one.
 *
 * The two reasons are not the same and must not be reported the same way. `excluded` is a deliberate
 * exclusion — a workspace, a file, a link, a key that was never a package — and the manifest is complete
 * without it. Neither field set means this scanner did not recognise the descriptor at all, which is a
 * package that may well be installed and is missing from the inventory. One is silence; the other is a
 * warning, and telling them apart is the whole reason this returns more than a string.
 */
export function classifyDescriptor(rawSpec: string): { name?: string; excluded?: boolean } {
  let s = rawSpec.trim();
  if (s.length === 0) {
    return { excluded: true };
  }
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1);
  }

  if (NON_PACKAGE_KEYS.has(s)) {
    return { excluded: true };
  }

  // Split at the FIRST `@` that starts a range, not the last character that happens to be one. A scope's
  // leading `@` is at position 0 and never a separator.
  const atIdx = s.indexOf('@', 1);
  if (atIdx <= 0) {
    return {};
  }

  const name = s.slice(0, atIdx);
  const range = s.slice(atIdx + 1);
  if (name.length === 0) {
    return {};
  }

  if (NON_REGISTRY_PROTOCOLS.test(range)) {
    return { excluded: true };
  }

  // `npm:` is the registry protocol, and it is the one place a second package name appears: an alias points
  // at the package actually installed, which is the one an advisory can be about.
  const alias = /^npm:(.+)$/i.exec(range);
  if (alias !== null) {
    const target = alias[1] ?? '';
    // `npm:1.2.3` is a plain version for THIS package; `npm:other@1.2.3` renames another one.
    const targetAt = target.indexOf('@', 1);

    return { name: targetAt > 0 ? target.slice(0, targetAt) : name };
  }

  return { name };
}

function parseVersionField(content: string): string | null {
  if (!content.startsWith('version')) {
    return null;
  }
  const after = content.slice('version'.length);
  // yarn v1: `version "1.2.3"` (whitespace then quoted)
  // yarn berry: `version: 1.2.3` or `version: "1.2.3"`
  const firstChar = after.charAt(0);
  if (firstChar !== ' ' && firstChar !== '\t' && firstChar !== ':') {
    return null;
  }
  let rest = firstChar === ':' ? after.slice(1) : after;
  rest = rest.trim();
  if (rest.length === 0) {
    return null;
  }
  if (
    (rest.startsWith('"') && rest.endsWith('"')) ||
    (rest.startsWith("'") && rest.endsWith("'"))
  ) {
    rest = rest.slice(1, -1);
  }
  return rest.length > 0 ? rest : null;
}

async function readDirectDepNames(cwd: string): Promise<Set<string>> {
  const names = new Set<string>();
  let raw: string;
  try {
    raw = await readFile(path.join(cwd, 'package.json'), 'utf8');
  } catch {
    return names;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return names;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return names;
  }
  const obj = parsed as Record<string, unknown>;

  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const section = obj[field];
    if (typeof section !== 'object' || section === null) {
      continue;
    }
    for (const name of Object.keys(section)) {
      names.add(name);
    }
  }

  return names;
}

interface GraphBlock {
  descriptors: string[];
  version: string;
  edges: Array<{ name: string; range: string; required: boolean }>;
}

const unquoteToken = (value: string): string => {
  const t = value.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
};

/** One dependency line: `name "range"` (v1) or `name: range` (berry), either side possibly quoted. */
function dependencyLine(trimmed: string): { name: string; range: string } | null {
  const berry = /^("[^"]+"|[^\s:"]+):\s+(.+)$/.exec(trimmed);
  if (berry !== null) return { name: unquoteToken(berry[1]!), range: unquoteToken(berry[2]!) };
  const classic = /^("[^"]+"|\S+)\s+(.+)$/.exec(trimmed);
  return classic === null ? null : { name: unquoteToken(classic[1]!), range: unquoteToken(classic[2]!) };
}

function graphBlocks(raw: string): GraphBlock[] {
  const blocks: GraphBlock[] = [];
  let current: GraphBlock | null = null;
  let group: 'dependencies' | 'optionalDependencies' | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const indent = countLeadingSpaces(line);
    if (indent === 0) {
      current = null;
      group = null;
      if (!trimmed.endsWith(':')) continue;
      current = { descriptors: splitDescriptors(trimmed.slice(0, -1)).map(unquoteToken), version: '', edges: [] };
      blocks.push(current);
      continue;
    }
    if (current === null) continue;
    if (indent === 2) {
      const version = parseVersionField(trimmed);
      if (version !== null) current.version = version;
      group = trimmed === 'dependencies:' ? 'dependencies' : trimmed === 'optionalDependencies:' ? 'optionalDependencies' : null;
      continue;
    }
    if (group !== null && indent === 4) {
      const dep = dependencyLine(trimmed);
      if (dep !== null) current.edges.push({ ...dep, required: group === 'dependencies' });
    }
  }
  return blocks;
}

/**
 * The graph a yarn.lock records. Each block resolves one or more descriptors (`name@range`), and a block's
 * `dependencies` name descriptors in turn, so an edge is a lookup by descriptor. Berry spells a registry
 * range `npm:<range>` in keys, and in v6+ lockfiles in edges too; a `patch:` descriptor wraps the one it
 * patches, which is the block the edge leads to.
 *
 * The direct dependencies come from Berry's workspace blocks when the lockfile has them, else from the
 * project's package.json. Whether one is a devDependency is read from that workspace's package.json:
 * Berry lists a workspace's dev and production dependencies together.
 */
async function readYarnGraph(raw: string, dir: string, graph: DependencyGraph): Promise<void> {
  const byDescriptor = new Map<string, string>();
  const blockOf = new Map<string, GraphBlock>();
  const workspaces: Array<{ path: string; block: GraphBlock }> = [];
  for (const block of graphBlocks(raw)) {
    const first = block.descriptors[0];
    if (first === undefined) continue;
    const workspace = block.descriptors.map((d) => /@workspace:(.*)$/.exec(d)?.[1]).find((p) => p !== undefined);
    if (workspace !== undefined) {
      workspaces.push({ path: workspace, block });
      continue;
    }
    const classified = classifyDescriptor(first);
    if (classified.name === undefined || block.version === '') continue;
    graph.nodes.set(first, { name: classified.name, version: block.version });
    for (const descriptor of block.descriptors) byDescriptor.set(descriptor, first);
    blockOf.set(first, block);
  }

  const lookup = (name: string, range: string): string | null | undefined => {
    if (/^(?:workspace|link|portal|file|exec):/.test(range)) return null;
    let descriptor = `${name}@${range}`;
    const patched = /^patch:(.+?)#/.exec(range);
    if (patched !== null) {
      try {
        descriptor = decodeURIComponent(patched[1]!);
      } catch {
        return undefined;
      }
    }
    return byDescriptor.get(descriptor) ?? (/^[a-z]+:/i.test(range) ? undefined : byDescriptor.get(`${name}@npm:${range}`));
  };

  for (const [id, block] of blockOf) {
    for (const edge of block.edges) {
      const target = lookup(edge.name, edge.range);
      if (target === undefined) {
        if (edge.required) graph.complete = false;
      } else if (target !== null) addEdge(graph, id, target);
    }
  }

  const declare = (name: string, range: string, dev: boolean) => {
    const target = lookup(name, range);
    if (target === undefined) graph.complete = false;
    else if (target !== null) graph.roots.push({ name, id: target, dev });
  };

  if (workspaces.length > 0) {
    for (const { path: member, block } of workspaces) {
      const groups = member.split('/').includes('..') || path.isAbsolute(member)
        ? null
        : await readDependencyGroups(path.join(dir, member));
      for (const edge of block.edges) {
        // Dev only when the workspace's own package.json says so; unknown is not dev.
        const dev = groups !== null && groups.dev.has(edge.name) && !groups.prod.has(edge.name);
        declare(edge.name, edge.range, dev);
      }
    }
    return;
  }

  const groups = await readDependencyGroups(dir);
  if (groups === null) {
    graph.complete = false;
    return;
  }
  // yarn v1 records no workspace blocks: each member's declarations are in its own package.json, found
  // through the root's `workspaces` patterns. A member left unread would make what only it declares look
  // transitive, so a pattern this reader cannot expand withholds the graph instead.
  const members = await classicWorkspaceDirs(dir);
  if (members === null) {
    graph.nodes.clear();
    graph.edges.clear();
    graph.roots.length = 0;
    graph.complete = false;
    return;
  }
  const declarations = [groups];
  const memberNames = new Set<string>();
  for (const member of members) {
    const own = await readDependencyGroups(path.join(dir, member));
    if (own === null) {
      graph.complete = false;
      continue;
    }
    declarations.push(own);
    if (own.name !== null) memberNames.add(own.name);
  }
  for (const declared of declarations) {
    for (const [name, range] of declared.ranges) {
      // One member depending on another resolves to the workspace, which v1 does not write to the lockfile.
      if (memberNames.has(name)) continue;
      declare(name, range, declared.dev.has(name) && !declared.prod.has(name));
    }
  }
}

/**
 * The member directories a yarn v1 root's `workspaces` field names, relative to the root: literal paths
 * and `dir/*` patterns, which are what nearly every project writes. Null for any other pattern (`**`, a
 * negation, a brace list, a path out of the project), since a member it missed would be silently absent.
 * A matched directory is a member only when it holds a package.json.
 */
async function classicWorkspaceDirs(dir: string): Promise<string[] | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  const field = (parsed as { workspaces?: unknown } | null)?.workspaces;
  if (field === undefined) return [];
  const patterns = Array.isArray(field) ? field : (field as { packages?: unknown } | null)?.packages;
  if (!Array.isArray(patterns)) return null;
  const candidates = new Set<string>();
  for (const raw of patterns) {
    if (typeof raw !== 'string') return null;
    const pattern = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    if (pattern === '' || path.isAbsolute(pattern) || pattern.split('/').includes('..')) return null;
    if (!/[*?[\]{}!\\]/.test(pattern)) {
      candidates.add(pattern);
      continue;
    }
    const star = /^([^*?[\]{}!\\]+)\/\*$/.exec(pattern);
    if (star === null) return null;
    let entries;
    try {
      entries = await readdir(path.join(dir, star[1]!), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) candidates.add(`${star[1]}/${entry.name}`);
    }
  }
  const members: string[] = [];
  for (const member of [...candidates].sort()) {
    try {
      await readFile(path.join(dir, member, 'package.json'));
      members.push(member);
    } catch {
      // Not a package: a pattern's match without a package.json is no workspace.
    }
  }
  return members;
}

async function readDependencyGroups(
  dir: string,
): Promise<{ name: string | null; prod: Set<string>; dev: Set<string>; ranges: Map<string, string> } | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const own = (parsed as { name?: unknown }).name;
  const name = typeof own === 'string' ? own : null;
  const prod = new Set<string>();
  const dev = new Set<string>();
  const ranges = new Map<string, string>();
  for (const field of ['dependencies', 'optionalDependencies', 'devDependencies']) {
    const section = (parsed as Record<string, unknown>)[field];
    if (typeof section !== 'object' || section === null || Array.isArray(section)) continue;
    for (const [name, range] of Object.entries(section)) {
      if (typeof range !== 'string') continue;
      (field === 'devDependencies' ? dev : prod).add(name);
      if (!ranges.has(name)) ranges.set(name, range);
    }
  }
  return { name, prod, dev, ranges };
}
