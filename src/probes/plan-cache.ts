// The plan cache the load-time hooks and the build plugins share: one small JSON file per plan, named by
// the content hash it was made for, so a restart or a rebuild parses only files that changed, and loads
// the TypeScript compiler only when one did. A plan is read when its file loads and not kept, so a process
// holds only the plans it uses, and each is a file of its own, so processes building at once (a bundler's
// workers) never write over each other's plans. It holds positions and names, never code: the
// inserted text is rebuilt from fixed templates, and a cached plan is used only after checking that it
// fits the file it is applied to.
import { accessSync, constants, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeWhole, writeWholeAsync } from './write-whole.js';
import { packageInfo, probeIdPrefix } from './package-info.js';
import { checkPlan, compiler, fileHash, planProbes, TRANSFORM_VERSION, type ProbePlan } from './transform.js';

/** Where the cache goes unless the options say otherwise. */
export function defaultCacheDir(cwd: string = process.cwd()): string {
  return join(cwd, 'node_modules', '.cache', 'patchstack-probes');
}

/**
 * Where the load-time hooks keep plans: the default, else a folder of this user's in the system's temporary
 * folder. Null where neither can be used: plans are then made every start.
 */
export function loadTimeCacheDir(cwd: string = process.cwd()): string | null {
  const dir = defaultCacheDir(cwd);
  if (writable(dir)) return dir;
  // A read-only node_modules (a container image, a serverless bundle): the system's temporary folder, in
  // a folder of this user's, so only the first start after a deploy plans every file.
  return userTempCacheDir();
}

/**
 * This user's cache folder in the system's temporary folder, which other users can write to: created
 * private (0700), and used only where it is a real folder (not a link), owned by this user, that no other
 * user can write to. Null otherwise, and where the platform has no user ids to check (Windows).
 */
export function userTempCacheDir(): string | null {
  if (typeof process.getuid !== 'function') return null;
  const uid = process.getuid();
  const dir = join(tmpdir(), `patchstack-probes-${uid}`);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
  }
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o022) === 0 ? dir : null;
  } catch {
    return null;
  }
}

/** Whether `dir` exists, or can be made, and takes new files. */
function writable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The folder of plans for this transform version, inside the cache directory. */
export const PLAN_FOLDER = `plans-v${TRANSFORM_VERSION}`;

/** How long to wait after a new plan before writing, so a burst is written together. */
const FLUSH_MS = 100;
/** How many plans are written at once, so a cold start holds few file descriptors. */
const WRITES_AT_ONCE = 16;
const HASH = /^[0-9a-f]{64}$/;

export interface PlanCache {
  get(key: string): ProbePlan | null | undefined;
  set(key: string, plan: ProbePlan | null): void;
}

/**
 * The plans under `dir` (none where it is null). New plans are written in the background shortly after
 * the last one, and the rest when the process exits: a loader thread sees no exit event, and bundler
 * workers may be stopped without one. A plan file read while it is being written does not parse, and is
 * planned again.
 */
export function openPlanCache(dir: string | null): PlanCache {
  const folder = dir === null ? null : join(dir, PLAN_FOLDER);
  const pending = new Map<string, ProbePlan | null>();
  const made = new Set<string>();
  let usable = folder !== null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushing = false;
  const fileOf = (key: string): string => join(folder!, key.slice(0, 2), `${key}.json`);
  const shard = (key: string): void => {
    const at = join(folder!, key.slice(0, 2));
    if (!made.has(at)) mkdirSync(at, { recursive: true, mode: 0o700 });
    made.add(at);
  };
  const failed = (): void => {
    usable = false; // a read-only filesystem: plan every time
    pending.clear();
  };
  const flush = (): void => {
    timer = null;
    flushing = true;
    const batch = [...pending];
    let next = 0;
    let active = 0;
    const pump = (): void => {
      while (usable && active < WRITES_AT_ONCE && next < batch.length) {
        const [key, plan] = batch[next++]!;
        try {
          shard(key);
        } catch {
          failed();
          break;
        }
        active++;
        writeWholeAsync(fileOf(key), JSON.stringify(plan), 0o600)
          .then(() => {
            if (pending.get(key) === plan) pending.delete(key);
          }, failed)
          .finally(() => {
            active--;
            pump();
          });
      }
      if (active === 0 && (next >= batch.length || !usable)) {
        flushing = false;
        if (pending.size > 0 && usable) schedule();
      }
    };
    pump();
  };
  const schedule = (): void => {
    if (timer !== null || flushing) return;
    timer = setTimeout(flush, FLUSH_MS);
    (timer as { unref?: () => void }).unref?.();
  };
  if (usable) {
    process.once('exit', () => {
      for (const [key, plan] of pending) {
        try {
          shard(key);
          writeWhole(fileOf(key), JSON.stringify(plan), 0o600);
        } catch {
          return;
        }
      }
    });
  }
  return {
    get(key) {
      if (pending.has(key)) return pending.get(key);
      if (!usable || !HASH.test(key)) return undefined;
      try {
        return JSON.parse(readFileSync(fileOf(key), 'utf8')) as ProbePlan | null;
      } catch {
        return undefined; // not cached yet, or a file that does not parse: plan again
      }
    },
    set(key, plan) {
      if (!usable || !HASH.test(key)) return;
      pending.set(key, plan);
      schedule();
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
  const hash = fileHash(prefix, source, returnProbes, trivialFunctions, patchSites);
  let plan = cache.get(hash);
  // A cached plan only places checks; it is used only if it fits this very file.
  if (plan && checkPlan(plan, source, { prefix, returnProbes, trivialFunctions, patchSites, hash }) !== null) plan = undefined;
  if (plan === undefined) {
    if (!compiler()) return { plan: null, missing: true };
    plan = planProbes(source, { file, returnProbes, trivialFunctions, patchSites });
    cache.set(hash, plan);
  }
  return { plan };
}
