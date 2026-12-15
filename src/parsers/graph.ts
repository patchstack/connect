/**
 * The dependency graph a lockfile records, and the parent chains read from it.
 *
 * A vulnerable package is usually not one the app depends on itself: it arrives through a parent. Whether
 * the app can reach it then depends on which of the app's own dependencies pull it in, so the inventory
 * carries, for each package, whether it is a direct dependency and the shortest chains from a direct
 * dependency down to it.
 *
 * Nodes are keyed the way each lockfile keys its entries (an install path, a snapshot key, a descriptor
 * block), because that is what the lockfile's edges refer to. Chains are reported by package NAME: a
 * consumer joins them against the app's imports, which are names too.
 */

export interface GraphNode {
  name: string;
  version: string;
}

export interface GraphRoot {
  /** The dependency name as the project (or one of its workspaces) declares it. */
  name: string;
  /** The node that declaration resolves to. */
  id: string;
  /** Declared under `devDependencies` and nowhere else by this importer. */
  dev: boolean;
}

/** What one importer declares: the project root, or a workspace member. */
export interface GraphImporter {
  /** The nodes its production declarations resolve to, and the other importers they link to. */
  production: string[];
  productionLinks: string[];
  /** The same for what it declares under `devDependencies` only. */
  development: string[];
  developmentLinks: string[];
  /** Every name it declares for production, whatever that name resolves to. */
  productionNames: Set<string>;
  /** False when one of its declarations leads somewhere the lockfile does not record. */
  complete: boolean;
}

export function newImporter(): GraphImporter {
  return { production: [], productionLinks: [], development: [], developmentLinks: [], productionNames: new Set(), complete: true };
}

export interface DependencyGraph {
  nodes: Map<string, GraphNode>;
  edges: Map<string, string[]>;
  roots: GraphRoot[];
  /**
   * Each importer's own declarations, keyed by its path from the lockfile's directory (`''` for the root).
   * Present when the lockfile records them per importer; `roots` is the same declarations, merged.
   */
  importers?: Map<string, GraphImporter>;
  /** Nodes with a dependency on a workspace or local folder, which `edges` leaves out. */
  unfollowed?: Set<string>;
  /**
   * False when the lockfile could not be read as a whole graph: a required dependency that resolves to
   * nothing, an entry in a shape the reader does not know. Chains read from such a graph are still true,
   * but a package's list of parents may be short.
   */
  complete: boolean;
}

export function newGraph(): DependencyGraph {
  return { nodes: new Map(), edges: new Map(), roots: [], complete: true };
}

export function addEdge(graph: DependencyGraph, from: string, to: string): void {
  const list = graph.edges.get(from);
  if (list === undefined) graph.edges.set(from, [to]);
  else if (!list.includes(to)) list.push(to);
}

export interface MemberScope {
  /** `name@version` of every package the member's production dependencies reach. */
  production: Set<string>;
  /** `name@version` of every package its devDependencies, or the workspace root's, reach. */
  development: Set<string>;
  /** The names the lockfile records as the member's production dependencies. */
  productionNames: Set<string>;
}

/**
 * What one workspace member installs, read from the whole workspace's graph: its own declarations, and
 * those of each workspace it depends on. A workspace a member links to ships with it, so the link carries
 * that workspace's production dependencies and not its devDependencies. The root's devDependencies are
 * tooling for every member, so they count as the member's development dependencies too.
 *
 * Null when the answer is not certain: the graph is incomplete, the lockfile lists no such importer, or
 * the walk meets a declaration it cannot follow. A production package the walk missed would read as
 * development-only, which is the direction that hides a finding.
 */
export function memberScope(graph: DependencyGraph, member: string): MemberScope | null {
  const importers = graph.importers;
  const own = importers?.get(member);
  if (!graph.complete || importers === undefined || own === undefined || member === '') return null;

  const closure = (nodes: string[], links: string[]): Set<string> | null => {
    const reached = new Set<string>();
    const visited = new Set<string>();
    const queue = [...nodes];
    const pending = [...links];
    for (;;) {
      const link = pending.pop();
      if (link !== undefined) {
        if (visited.has(link)) continue;
        visited.add(link);
        const importer = importers.get(link);
        if (importer === undefined || !importer.complete) return null;
        // A workspace the lockfile also lists as a package is part of what the member installs.
        if (graph.nodes.has(link)) reached.add(link);
        queue.push(...importer.production);
        pending.push(...importer.productionLinks);
        continue;
      }
      const node = queue.pop();
      if (node === undefined) return reached;
      if (reached.has(node)) continue;
      if (!graph.nodes.has(node) || graph.unfollowed?.has(node)) return null;
      reached.add(node);
      queue.push(...(graph.edges.get(node) ?? []));
    }
  };

  const root = importers.get('');
  if (root !== undefined && !root.complete) return null;
  const production = closure([], [member]);
  const development = closure(
    [...own.development, ...(root?.development ?? [])],
    [...own.developmentLinks, ...(root?.developmentLinks ?? [])],
  );
  if (production === null || development === null) return null;

  const identities = (ids: Set<string>) => new Set([...ids].map((id) => identityOf(graph.nodes.get(id)!)));
  return { production: identities(production), development: identities(development), productionNames: own.productionNames };
}

/** A chain from a direct dependency down to a package's parent, by name. */
export interface DependencyChain {
  /** Names from the direct dependency (first) to the package's immediate parent (last). */
  path: string[];
  /** Present, and true, when the direct dependency at the head of the chain is a devDependency only. */
  dev?: true;
}

export interface PackageChains {
  direct: boolean;
  /** The shortest chains, one per direct dependency, at most `maxChains`, none longer than `maxDepth`. */
  chains: DependencyChain[];
  /** How many distinct direct dependencies reach this package, at any depth; null when not worked out. */
  roots: number | null;
}

export interface ChainLimits {
  maxChains: number;
  maxDepth: number;
  /**
   * Steps the walks may take: one walk per direct-dependency name and scope over the whole graph. A real app's graph
   * needs a few million at most; past this the chains are not worked out and only `direct` is reported.
   */
  maxWork?: number;
}

/** The bound on what one package's entry can carry. Three parents and ten hops cover nearly every real chain. */
export const DEFAULT_CHAIN_LIMITS: ChainLimits = { maxChains: 3, maxDepth: 10, maxWork: 25_000_000 };

export interface ChainResult {
  /** Keyed by `name@version`. */
  byIdentity: Map<string, PackageChains>;
  /**
   * Whether every package's parents were all found: the graph read completely, and no package sits
   * outside every chain. When false, a package's `roots` may undercount and a missing chain says nothing.
   */
  complete: boolean;
}

export const identityOf = (node: GraphNode): string => `${node.name}@${node.version}`;

/**
 * Shortest parent chains for every package in the graph.
 *
 * One breadth-first walk per direct-dependency NAME, from every node that name resolves to (a workspace
 * may pin its own copy), split in two when those nodes differ in scope. The first time a walk reaches a
 * package is its shortest chain from that root, so each package keeps its best chain per root and the
 * `maxChains` shortest of those overall. The cost is
 * roots × (nodes + edges), and memory stays linear in the graph: parents are kept for the current walk
 * only.
 */
export function computeChains(graph: DependencyGraph, limits: ChainLimits = DEFAULT_CHAIN_LIMITS): ChainResult {
  const ids = [...graph.nodes.keys()];
  const index = new Map(ids.map((id, i) => [id, i]));
  const identities: string[] = [];
  const identityIndex = new Map<string, number>();
  const identityOfNode = new Int32Array(ids.length);
  ids.forEach((id, i) => {
    const key = identityOf(graph.nodes.get(id)!);
    let at = identityIndex.get(key);
    if (at === undefined) {
      at = identities.length;
      identities.push(key);
      identityIndex.set(key, at);
    }
    identityOfNode[i] = at;
  });
  const adjacency: number[][] = ids.map((id) => {
    const out: number[] = [];
    for (const target of graph.edges.get(id) ?? []) {
      const at = index.get(target);
      if (at !== undefined) out.push(at);
    }
    return out;
  });

  // Scope belongs to each node a name resolves to, not to the name: two importers can resolve one name to
  // two versions, one for development and one for production, and what only the dev copy pulls in is dev.
  // A node several importers declare is a dev root only if every one of them declares it as dev.
  const roots = new Map<string, Map<number, boolean>>();
  for (const root of graph.roots) {
    const at = index.get(root.id);
    if (at === undefined) continue;
    let targets = roots.get(root.name);
    if (targets === undefined) roots.set(root.name, (targets = new Map()));
    targets.set(at, (targets.get(at) ?? true) && root.dev);
  }

  const direct = new Uint8Array(identities.length);
  for (const targets of roots.values()) for (const at of targets.keys()) direct[identityOfNode[at]!] = 1;

  const edgeCount = adjacency.reduce((n, list) => n + list.length, 0);
  // A name with both production and dev-only nodes walks twice, and its dev walk may revisit what the
  // production walk reached (below), so it counts twice.
  let walks = 0;
  for (const targets of roots.values()) walks += new Set(targets.values()).size;
  if (walks * (ids.length + edgeCount) > (limits.maxWork ?? Infinity)) {
    const byIdentity = new Map<string, PackageChains>();
    identities.forEach((key, i) => byIdentity.set(key, { direct: direct[i] === 1, chains: [], roots: null }));
    return { byIdentity, complete: false };
  }

  const rootCount = new Int32Array(identities.length);
  const lastRoot = new Int32Array(identities.length).fill(-1);
  const chainedRoot = new Int32Array(identities.length).fill(-1);
  const best: Array<Array<{ depth: number; dev: boolean; root: string; path: string[] }> | undefined> = new Array(identities.length);
  const reached = new Uint8Array(ids.length);
  const parent = new Int32Array(ids.length);
  const depth = new Int32Array(ids.length);
  const seenIn = new Int32Array(ids.length).fill(-1);

  // Each name is walked twice: from its production nodes, then from its dev-only nodes. A package takes a
  // dev chain from a name only when that name's production walk gave it none: it never got there, or got
  // there only past `maxDepth`. So the dev walk re-enters a node the production walk reached only when it
  // gets there in fewer steps — every node on a dev chain shorter than the production one does — and each
  // node is visited at most twice per name, and twice only by a name with nodes in both scopes.
  const names = [...roots.keys()].sort();
  names.forEach((rootName, r) => {
    const targets = roots.get(rootName)!;
    for (const dev of [false, true]) {
      const walk = 2 * r + (dev ? 1 : 0);
      const queue: number[] = [];
      for (const [at, targetDev] of targets) {
        // A node has one scope per name, so a root is never queued twice by the same walk.
        if (targetDev !== dev) continue;
        seenIn[at] = walk;
        parent[at] = -1;
        depth[at] = 0;
        queue.push(at);
      }
      for (let head = 0; head < queue.length; head++) {
        const node = queue[head]!;
        reached[node] = 1;
        const identity = identityOfNode[node]!;
        if (lastRoot[identity] !== r) {
          lastRoot[identity] = r;
          rootCount[identity]!++;
        }
        // A breadth-first walk reaches an identity first by its shortest chain from that walk's roots. The
        // name keeps the first chain within `maxDepth`: production's if it has one, else the dev walk's.
        const d = depth[node]!;
        if (chainedRoot[identity] !== r && direct[identity] === 0 && d >= 1 && d <= limits.maxDepth) {
          chainedRoot[identity] = r;
          offer(best, identity, { depth: d, dev, root: rootName }, () => pathTo(node, parent, ids, graph), limits.maxChains);
        }
        for (const next of adjacency[node]!) {
          if (seenIn[next]! === walk) continue;
          // Reached by this name's production walk: re-enter only by a shorter way.
          if (seenIn[next]! >= 2 * r && depth[next]! <= depth[node]! + 1) continue;
          seenIn[next] = walk;
          parent[next] = node;
          depth[next] = depth[node]! + 1;
          queue.push(next);
        }
      }
    }
  });

  const byIdentity = new Map<string, PackageChains>();
  identities.forEach((key, i) => {
    const isDirect = direct[i] === 1;
    byIdentity.set(key, {
      direct: isDirect,
      chains: isDirect ? [] : (best[i] ?? []).map(({ path, dev }) => (dev ? { path, dev: true as const } : { path })),
      roots: isDirect ? 0 : rootCount[i]!,
    });
  });

  return { byIdentity, complete: graph.complete && reached.every((value) => value === 1) };
}

/** Keep the `max` best candidates, ordered by length, then production before dev, then root name. */
function offer(
  best: Array<Array<{ depth: number; dev: boolean; root: string; path: string[] }> | undefined>,
  identity: number,
  candidate: { depth: number; dev: boolean; root: string },
  path: () => string[],
  max: number,
): void {
  if (max <= 0) return;
  const list = (best[identity] ??= []);
  const before = (a: { depth: number; dev: boolean; root: string }, b: { depth: number; dev: boolean; root: string }) =>
    a.depth !== b.depth ? a.depth < b.depth : a.dev !== b.dev ? !a.dev : a.root < b.root;
  if (list.length >= max && !before(candidate, list[list.length - 1]!)) return;
  let at = list.length;
  while (at > 0 && before(candidate, list[at - 1]!)) at--;
  list.splice(at, 0, { ...candidate, path: path() });
  if (list.length > max) list.pop();
}

/** Names from the walk's root to the node's parent. */
function pathTo(node: number, parent: Int32Array, ids: string[], graph: DependencyGraph): string[] {
  const out: string[] = [];
  for (let at = parent[node]!; at !== -1; at = parent[at]!) out.push(graph.nodes.get(ids[at]!)!.name);
  return out.reverse();
}
