import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compareVersions } from '../normalize.js';
import { scanLockfile } from '../parsers/index.js';
import type { ModuleGraph } from './sinks.js';

// Which versions of a package an app can be running, for the route tables in `LIBRARY_ROUTE_TABLES`. The
// installed version comes from the app's lockfile; with no lockfile entry, the range package.json declares
// stands in, and then every version the range admits has to be accounted for, not only its lowest:
// `^1.5.0` admits a 1.9.0 published tomorrow.

/** A semver version as `major.minor.patch[-prerelease]`, compared with its prerelease tag. */
type Version = string;

/** The versions an app may be running: from `low` up to `high` (unbounded when absent). */
export interface Admitted {
  low: Version;
  high?: Version;
  /** Whether `high` itself is admitted (an exact or installed version), or only versions below it. */
  highInclusive?: boolean;
}

const cmp = (a: Version, b: Version) => compareVersions(a, b);

/** A full version (`1.3.8`, `5.0.0-beta.25`, `v1.2.3`) in canonical form; undefined for anything else. */
export function exactVersion(text: string): Version | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ?? ''}` : undefined;
}

/** The lowest release of a major or minor line, below every prerelease of it: `2.0.0-0`. */
const lineStart = (major: number, minor = 0) => `${major}.${minor}.0-0`;

/** Every admitted version is at least `since`. */
export function atLeast(admitted: Admitted, since: string): boolean {
  return cmp(admitted.low, exactVersion(since)!) >= 0;
}

/** Every admitted version is below `bound`. */
export function below(admitted: Admitted, bound: string): boolean {
  if (admitted.high === undefined) return false;
  const c = cmp(admitted.high, exactVersion(bound) ?? bound);
  return admitted.highInclusive ? c < 0 : c <= 0;
}

/**
 * The first release past the versions a table was read from: the next major, or the next minor for 0.x or
 * a table whose minors break. For a table read up to a prerelease, that release.
 */
export function ceilingAfter(highest: string, breaking?: 'minor'): Version {
  const exact = exactVersion(highest)!;
  // A table read up to a prerelease was never read at the release itself.
  if (exact.includes('-')) return exact.slice(0, exact.indexOf('-'));
  const [major, minor] = exact.split(/[.-]/).map(Number) as [number, number];
  return major > 0 && breaking !== 'minor' ? lineStart(major + 1) : lineStart(major, minor + 1);
}

/** Every admitted version is in `[floor, ceiling)`. */
export function inside(admitted: Admitted, floor: string, ceiling: Version): boolean {
  return atLeast(admitted, floor) && below(admitted, ceiling);
}

/**
 * The versions a package.json range admits, as one span from its lowest to its highest: `^1.3.4`,
 * `~1.3`, `>=1.2.0 <2`, `1.x`, `1.2.3 - 1.4`, `5.0.0-beta.25`, alternatives joined by `||`. Undefined
 * for a range without a readable lower bound (`<2`, `*`, `latest`, a tag, a URL, `workspace:`); a range
 * with no upper bound (`>=1.2`) has no `high`.
 */
export function admittedRange(range: string): Admitted | undefined {
  let out: Admitted | undefined;
  for (const alternative of range.split('||')) {
    const span = alternativeSpan(alternative.trim());
    if (!span) return undefined;
    if (!out) {
      out = span;
      continue;
    }
    const low = cmp(span.low, out.low) < 0 ? span.low : out.low;
    let high: Admitted['high'];
    let highInclusive: boolean | undefined;
    if (span.high !== undefined && out.high !== undefined) {
      const c = cmp(span.high, out.high);
      high = c > 0 ? span.high : out.high;
      highInclusive = c > 0 ? span.highInclusive : c < 0 ? out.highInclusive : Boolean(span.highInclusive || out.highInclusive);
    }
    out = { low, ...(high !== undefined ? { high, ...(highInclusive ? { highInclusive } : {}) } : {}) };
  }
  return out;
}

/** A version with `x`, `*` or missing parts: the parts given, numerically. */
function partial(text: string): { parts: number[]; pre?: string } | undefined {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (!m) return undefined;
  const parts: number[] = [];
  for (const p of [m[1], m[2], m[3]]) {
    if (p === undefined || /^[xX*]$/.test(p)) break;
    parts.push(Number(p));
  }
  // A prerelease tag only means something on a full version.
  if (m[4] && parts.length < 3) return undefined;
  return { parts, ...(m[4] ? { pre: m[4] } : {}) };
}

const floorOf = (p: { parts: number[]; pre?: string }) => `${p.parts[0] ?? 0}.${p.parts[1] ?? 0}.${p.parts[2] ?? 0}${p.pre ?? ''}`;

/** The first version past what a partial version names: `1.2` → `1.3.0-0`, `1` → `2.0.0-0`. */
function pastPartial(parts: number[]): Version | undefined {
  if (parts.length === 0) return undefined;
  if (parts.length === 1) return lineStart(parts[0]! + 1);
  return lineStart(parts[0]!, parts[1]! + 1);
}

function alternativeSpan(text: string): Admitted | undefined {
  if (text === '' || text === '*' || /^[xX]$/.test(text)) return undefined;
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
  if (hyphen) {
    const from = partial(hyphen[1]!);
    const to = partial(hyphen[2]!);
    if (!from || from.parts.length === 0 || !to || to.parts.length === 0) return undefined;
    return to.parts.length === 3 ? { low: floorOf(from), high: floorOf(to), highInclusive: true } : { low: floorOf(from), high: pastPartial(to.parts)! };
  }
  let low: Version | undefined;
  let high: Version | undefined;
  let highInclusive = false;
  const raise = (v: Version) => { if (low === undefined || cmp(v, low) > 0) low = v; };
  const lower = (v: Version, inclusive: boolean) => {
    const c = high === undefined ? 1 : cmp(high, v);
    if (c > 0 || (c === 0 && !inclusive)) { high = v; highInclusive = inclusive; }
  };
  for (const comparator of text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/)) {
    const m = /^(\^|~>?|>=|<=|>|<|=)?(.+)$/.exec(comparator);
    const op = m?.[1] ?? '';
    const v = m ? partial(m[2]!) : undefined;
    if (!v) return undefined;
    const { parts } = v;
    switch (op) {
      case '^': {
        if (parts.length === 0) return undefined;
        raise(floorOf(v));
        // The first non-zero part given is the one that may not change.
        const [major, minor = 0, patch = 0] = parts;
        if (major! > 0 || parts.length === 1) lower(lineStart(major! + 1), false);
        else if (minor > 0 || parts.length === 2) lower(lineStart(0, minor + 1), false);
        else lower(`0.0.${patch + 1}-0`, false);
        break;
      }
      case '~':
      case '~>':
        if (parts.length === 0) return undefined;
        raise(floorOf(v));
        lower(parts.length === 1 ? lineStart(parts[0]! + 1) : lineStart(parts[0]!, parts[1]! + 1), false);
        break;
      case '>=':
      case '>':
        // `>1.2.0` admits 1.2.1 and nothing lower; taking 1.2.0 as the low end only widens the span.
        if (parts.length === 0) return undefined;
        raise(op === '>' && parts.length < 3 ? pastPartial(parts)! : floorOf(v));
        break;
      case '<':
        // `<1.8.0` admits no 1.8.0 prerelease either.
        if (parts.length === 0) return undefined;
        lower(v.pre ? floorOf(v) : `${floorOf(v)}-0`, false);
        break;
      case '<=':
        if (parts.length === 0) return undefined;
        if (parts.length === 3) lower(floorOf(v), true);
        else lower(pastPartial(parts)!, false);
        break;
      default:
        // `1.2.3` exactly, or the X-range `1.2` / `1.x`.
        if (parts.length === 0) return undefined;
        raise(floorOf(v));
        if (parts.length === 3) lower(floorOf(v), true);
        else lower(pastPartial(parts)!, false);
    }
  }
  if (low === undefined) return undefined;
  // A range no version satisfies (`^1.6.0 <1.3.0`) says nothing about what is installed.
  if (high !== undefined && (highInclusive ? cmp(low, high) > 0 : cmp(low, high) >= 0)) return undefined;
  return { low, ...(high !== undefined ? { high, ...(highInclusive ? { highInclusive } : {}) } : {}) };
}

/** The span of the versions installed: from the lowest to the highest, both admitted. */
export function installedSpan(versions: readonly string[]): Admitted | undefined {
  const exact = versions.map(exactVersion);
  if (exact.length === 0 || exact.some((v) => v === undefined)) return undefined;
  const sorted = (exact as Version[]).sort(cmp);
  return { low: sorted[0]!, high: sorted[sorted.length - 1]!, highInclusive: true };
}

// --- per map run ----------------------------------------------------------------

/** package.json dependencies by directory, read once per map run. */
const manifestCaches = new WeakMap<object, Map<string, Record<string, string> | null>>();
/** The installed versions of the packages asked for, by name, from the app's lockfile. */
const installedByRun = new WeakMap<object, ReadonlyMap<string, readonly string[]>>();

function dependenciesIn(dir: string, graph: ModuleGraph): Record<string, string> | null {
  let cache = manifestCaches.get(graph);
  if (!cache) manifestCaches.set(graph, cache = new Map());
  if (cache.has(dir)) return cache.get(dir)!;
  let deps: Record<string, string> | null = null;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    deps = { ...pkg.peerDependencies, ...pkg.optionalDependencies, ...pkg.devDependencies, ...pkg.dependencies };
  } catch {
    deps = null;
  }
  cache.set(dir, deps);
  return deps;
}

/** The range the nearest package.json that lists `pkg` declares, looking up from `file`. */
export function declaredRange(pkg: string, file: string, graph: ModuleGraph): string | undefined {
  return rangeFrom(pkg, dirname(file), graph);
}

function rangeFrom(pkg: string, start: string, graph: ModuleGraph): string | undefined {
  let dir = start;
  for (let i = 0; i < 12; i++) {
    const range = dependenciesIn(dir, graph)?.[pkg];
    if (typeof range === 'string') return range;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Reads the installed versions of `packages` from the lockfile at `cwd` (or its workspace root), for this
 * map run. Done only when some package.json above a source file declares one of them, since reading a
 * lockfile costs more than the rest of a small map.
 */
export async function loadInstalledVersions(cwd: string, files: readonly string[], packages: readonly string[], graph: ModuleGraph): Promise<void> {
  const dirs = new Set(files.map((f) => dirname(f)));
  const declares = [...dirs].some((dir) => packages.some((pkg) => rangeFrom(pkg, dir, graph) !== undefined));
  if (!declares) return;
  const wanted = new Set(packages);
  const out = new Map<string, string[]>();
  try {
    const manifest = await scanLockfile(cwd);
    for (const entry of manifest.packages) {
      if (!wanted.has(entry.name)) continue;
      const list = out.get(entry.name) ?? [];
      if (!list.includes(entry.version)) list.push(entry.version);
      out.set(entry.name, list);
    }
  } catch {
    // No lockfile to read: the declared ranges stand in.
  }
  installedByRun.set(graph, out);
}

/**
 * The versions of `pkg` the app can be running: those its lockfile installs that the nearest package.json
 * range admits, or, when the lockfile has none of those, every version that range admits. A lockfile can
 * be stale, or belong to another app in the repository, so an installed version outside the declared range
 * is not taken for this file's. Undefined when nothing says (no declaration and no lockfile entry, or a
 * range without a readable lower bound).
 */
export function versionsOf(pkg: string, file: string, graph: ModuleGraph): Admitted | undefined {
  const installed = installedByRun.get(graph)?.get(pkg) ?? [];
  const range = declaredRange(pkg, file, graph);
  const declared = range === undefined ? undefined : admittedRange(range);
  if (range !== undefined && !declared) {
    // A range the map cannot read (`workspace:*`, a tag): the installed versions are all there is.
    return installed.length > 0 ? installedSpan(installed) : undefined;
  }
  const matching = declared ? installed.filter((v) => admits(declared, v)) : installed;
  if (matching.length > 0) return installedSpan(matching);
  return declared;
}

/** Whether a version lies within a span. */
function admits(span: Admitted, version: string): boolean {
  const v = exactVersion(version);
  if (v === undefined || cmp(v, span.low) < 0) return false;
  if (span.high === undefined) return true;
  const c = cmp(v, span.high);
  return span.highInclusive ? c <= 0 : c < 0;
}
