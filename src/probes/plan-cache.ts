// The plan cache the load-time hooks and the build plugins share: one JSON file of plans by content hash,
// so a restart or a rebuild parses only files that changed, and loads the TypeScript compiler only when
// one did. It holds positions and names, never code: the inserted text is rebuilt from fixed templates,
// and a cached plan is used only after checking that it fits the file it is applied to.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packageInfo, probeIdPrefix } from './package-info.js';
import { checkPlan, compiler, planProbes, TRANSFORM_VERSION, type ProbePlan } from './transform.js';

/** Where the cache goes unless the options say otherwise. */
export function defaultCacheDir(): string {
  return join(process.cwd(), 'node_modules', '.cache', 'patchstack-probes');
}

/** How long to wait after a new plan before writing the cache, so a burst writes once. */
const FLUSH_MS = 100;
/** Entries kept; older ones go first. */
const LIMIT = 100_000;

export interface PlanCache {
  get(key: string): ProbePlan | null | undefined;
  set(key: string, plan: ProbePlan | null): void;
}

/**
 * Read the cache file once. It is written back when the process exits, and also shortly after the last
 * new plan: a loader thread sees no exit event, and bundler workers may be stopped without one.
 */
export function openPlanCache(dir: string | null, file: string): PlanCache {
  const entries = new Map<string, ProbePlan | null>();
  let dirty = false;
  let usable = dir !== null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const save = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!dirty || !usable) return;
    dirty = false;
    try {
      mkdirSync(dir!, { recursive: true, mode: 0o700 });
      const target = join(dir!, file);
      const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      const kept = [...entries].slice(-LIMIT);
      writeFileSync(temp, JSON.stringify({ transform: TRANSFORM_VERSION, entries: Object.fromEntries(kept) }), { mode: 0o600, flag: 'wx' });
      chmodSync(temp, 0o600);
      renameSync(temp, target);
    } catch {
      usable = false; // a read-only filesystem: plan every time
    }
  };
  if (usable) {
    try {
      const data = JSON.parse(readFileSync(join(dir!, file), 'utf8')) as { entries?: Record<string, ProbePlan | null> };
      if (data && typeof data.entries === 'object' && data.entries !== null) {
        for (const [k, v] of Object.entries(data.entries)) entries.set(k, v);
      }
    } catch {
      // No cache yet, or one that does not parse: start empty.
    }
    process.once('exit', save);
  }
  return {
    get: (key) => entries.get(key),
    set(key, plan) {
      entries.delete(key);
      entries.set(key, plan);
      dirty = true;
      if (usable && timer === null) {
        timer = setTimeout(save, FLUSH_MS);
        (timer as { unref?: () => void }).unref?.();
      }
    },
  };
}

/**
 * The plan for a dependency file, from the cache when one there fits it. Null for a file with nothing
 * to instrument, outside any named package, or when the compiler cannot be loaded (`missing` then).
 */
export function cachedPlan(
  cache: PlanCache,
  file: string,
  source: string,
  options: { returnProbes: boolean; trivialFunctions: boolean; patchSites?: boolean },
): { plan: ProbePlan | null; missing?: true } {
  const pkg = packageInfo(file);
  if (pkg.name === '(unknown)') return { plan: null };
  const prefix = probeIdPrefix(pkg, file);
  const { returnProbes, trivialFunctions } = options;
  const patchSites = options.patchSites !== false;
  const hash = createHash('sha256')
    .update(`${TRANSFORM_VERSION}:${returnProbes ? 1 : 0}:${trivialFunctions ? 1 : 0}:${patchSites ? 1 : 0}\u0000${prefix}\u0000`)
    .update(source)
    .digest('hex');
  let plan = cache.get(hash);
  // A cached plan only places checks; it is used only if it fits this very file.
  if (plan && checkPlan(plan, source, { prefix, returnProbes, trivialFunctions, patchSites }) !== null) plan = undefined;
  if (plan === undefined) {
    if (!compiler()) return { plan: null, missing: true };
    plan = planProbes(source, { file, returnProbes, trivialFunctions, patchSites });
    cache.set(hash, plan);
  }
  return { plan };
}
