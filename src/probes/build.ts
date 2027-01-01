// What every build integration shares: which files to instrument, the chunk banner, and the probe map
// written next to the output.
//
// Probe globals are named after each file's key — a hash of the file's identity and source — so a module
// transforms to the same text in every build, process and worker, and a bundler may cache it. The probe
// map is assembled from whatever modules end up in the build, transformed now or taken from a cache.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { probesSwitchedOffByEnvironment, switchSetting } from '../protect/probes/switch.js';
import { bannerSource, STARTER_FILE, startSource } from '../protect/probes/stub.js';
import { starterSource } from './starter.js';
import { PROBE_MAP_FILE } from '../protect/probes/core.js';
import { returnProbesFor } from './advisory-packages.js';
import { resolveAdvisoryList, type AdvisoryList, type AdvisoryListSource } from './advisory-list.js';
import { EDGE_FRAMEWORK_PROFILES, fileFilter, patchSiteFilter } from './include.js';
import { cachedPlan, defaultCacheDir, openPlanCache, type PlanCache } from './plan-cache.js';
import { isInstrumented, renderPlan, TRANSFORM_VERSION, type ProbePlan, type RawSourceMap, type SkippedFunction } from './transform.js';
import { compiler, NO_COMPILER } from './transform.js';

/** Where the instrumented code runs. Decides which packages are instrumented and where probe names travel. */
export type ProbeTarget = 'node' | 'edge' | 'browser';

export interface ProbeBuildOptions {
  /**
   * Also compile return-value probes in — for every package (`true`) or only the listed ones. Larger
   * output; needed for rules that check a return value.
   */
  returnProbes?: boolean | string[];
  /**
   * What to instrument: package names, file patterns inside a package (`next/dist/server/**`), profiles
   * (`profile:nextjs`) and `'*'` for every package; see `include.ts`. The string `'*'` takes framework
   * internals too. Default: every dependency but framework internals, on every target; on edge targets
   * with `edgeAllDependencies: false`, only the packages with known advisories (`ADVISORY_PACKAGES`) and
   * the edge frameworks' profiles (`EDGE_FRAMEWORK_PROFILES`).
   */
  include?: string[] | '*';
  /**
   * Whether an edge target's default set (no `include`, or a `*` entry in it) is every dependency but
   * framework internals, as on Node. Default true, or `PATCHSTACK_PROBES_EDGE_ALL_DEPENDENCIES` (`0`,
   * `off`, `false`, `no` turn it off) when this is unset; the default is false instead where the edge
   * target was inferred only from webpack's `webworker`, esbuild's `neutral` or a bare `worker`
   * condition, which browser worker builds share. `false` instruments only the packages with
   * advisories and the edge frameworks' profiles, for the smallest bundle. Packages outside the patch
   * set (`patchSites`) get block-only sites either way. No effect on Node and browser targets.
   */
  edgeAllDependencies?: boolean;
  /** Package names or file patterns never to instrument, in addition to Connect itself and its compiler. */
  exclude?: string[];
  /**
   * Where probe names and fingerprints travel: in the bundle (`inline`), or only in the probe map
   * (`manifest`), which a Node server reads from beside its output. Default `manifest` for Node targets
   * and `inline` elsewhere, where there is no file system to read the map from.
   */
  names?: 'inline' | 'manifest';
  /** File name of the probe map emitted with the build; `false` to skip it. Never emitted for browser targets. */
  manifest?: string | false;
  /**
   * Emit source maps for transformed files. Default: where the build emits source maps (esbuild, Bun and
   * webpack ask for them only then); true for a Vite or Rollup build.
   */
  sourceMap?: boolean;
  /** Also instrument trivial functions (see `ProbeTransformOptions.trivialFunctions`). */
  trivialFunctions?: boolean;
  /**
   * Which instrumented files get patch sites (probes that take a patch rule's new parameter values and
   * early returns): every file (`true`), none (`false`), or the package names, file patterns and profiles
   * listed. Default `DEFAULT_PATCH_SITES`: the packages with advisories and the frameworks' profiles. The
   * rest get block-only sites, which are smaller and run block and report rules.
   */
  patchSites?: boolean | string[];
  /**
   * Directory for the plan cache, so a rebuild parses only dependency files that changed; `false` turns
   * it off. Default `node_modules/.cache/patchstack-probes`.
   */
  cacheDir?: string | false;
  /**
   * Ask the API which of the app's locked package versions have advisories, when the build holds a site
   * credential, and give those packages the tier of the bundled advisory list. Default true; `false` (or
   * `PATCHSTACK_PROBES_ADVISORY_LOOKUP=0`) keeps to the bundled list and sends nothing. See advisory-list.ts.
   */
  advisoryLookup?: boolean;
  /** The list the lookup gave. Set by the integrations, once per build; unset is the bundled list alone. */
  advisoryList?: AdvisoryList;
}

/**
 * The advisory list for a build in `cwd`: the one the options carry, else the lookup's (once per build).
 * Never rejects.
 */
export function advisoryListFor(options: ProbeBuildOptions, cwd: string = process.cwd()): Promise<AdvisoryList> {
  if (options.advisoryList) return Promise.resolve(options.advisoryList);
  return resolveAdvisoryList({ cwd, ...(options.advisoryLookup === false ? { advisoryLookup: false } : {}) });
}

export const DEFAULT_MANIFEST = PROBE_MAP_FILE;

/** Deno's npm cache: the package name, from a path with no `node_modules` below the version folder. */
const DENO_NPM_CACHE = /\/npm\/[^/]+\.[^/]+\/((?:@[^/]+\/)?[^/]+)\/\d[^/]*\/(?!.*\/node_modules\/)/;
/**
 * A dependency file: under `node_modules`, or in Deno's npm cache, which keeps each package at
 * `<DENO_DIR>/npm/<registry host>/<name>/<version>/` (what a Deno build resolves `npm:` imports to).
 */
export const DEPENDENCY = /[\\/]node_modules[\\/]|[\\/]npm[\\/][^\\/]+\.[^\\/]+[\\/](?:@[^\\/]+[\\/])?[^\\/]+[\\/]\d[^\\/]*[\\/]/;
/** Scripts a dependency may ship: JavaScript, and TypeScript or JSX sources (JSR, Bun- and Deno-first packages). */
export const DEPENDENCY_SCRIPT = /\.(?:(?:c|m)?js|jsx|tsx|(?:c|m)?ts)$/;
const SCRIPT = DEPENDENCY_SCRIPT;
const DECLARATION = /\.d\.(c|m)?ts$/;
export { FRAMEWORK_PACKAGES } from './include.js';

/** What the probe map holds for one module. */
export interface ProbeMapModule {
  prefix: string;
  returnProbes: boolean;
  names: string[];
  /** The fingerprints, eight hex characters each, in probe order. */
  fingerprints: string;
  /** The functions left without a probe, each with why (`trivial`, `asm`, `source-read`, `export-form`, `own-arguments`, `server-function`, `async-rest` or `async-types`). */
  skipped: SkippedFunction[];
}

/** The map from each module's key to its probe IDs and fingerprints, written next to a build's output. */
export interface ProbeMap {
  version: 2;
  transform: number;
  /** Which source decided the advisory list the build used (see advisory-list.ts), where it was looked up. */
  advisoryList?: AdvisoryListSource;
  /** Set where the build's options leave packages without probes (`include`, `exclude`): a chunk with none is no fault then. */
  narrowed?: true;
  modules: Record<string, ProbeMapModule>;
}

/**
 * The package a dependency path belongs to: the folder after its last `node_modules`, or, in Deno's npm
 * cache, the folder after the registry host.
 */
export function packageNameOf(file: string): string | null {
  return packageFileOf(file)?.name ?? null;
}

/** The package a dependency path belongs to and the file's path inside it, with `/` separators. */
export function packageFileOf(file: string): { name: string; rel: string } | null {
  const path = file.replace(/\\/g, '/');
  const parts = path.split('/');
  const at = parts.lastIndexOf('node_modules');
  if (at === -1) {
    const match = DENO_NPM_CACHE.exec(path);
    if (!match) return null;
    return { name: match[1]!, rel: path.slice(match.index + match[0].length) };
  }
  if (at + 1 >= parts.length) return null;
  const first = parts[at + 1]!;
  if (first.startsWith('@')) {
    return at + 2 < parts.length ? { name: `${first}/${parts[at + 2]}`, rel: parts.slice(at + 3).join('/') } : null;
  }
  return { name: first, rel: parts.slice(at + 2).join('/') };
}

const buildCaches = new Map<string, PlanCache>();
const NO_CACHE = openPlanCache(null);

/** One plan cache per directory for every build in this process. */
function buildCache(dir: string | false | undefined): PlanCache {
  if (dir === false) return NO_CACHE;
  const at = dir ?? defaultCacheDir();
  let cache = buildCaches.get(at);
  if (!cache) buildCaches.set(at, (cache = openPlanCache(at)));
  return cache;
}

let noCompilerSaid = false;

/**
 * Says once per process, as an error, that probes are off because no usable TypeScript compiler was found.
 * The build goes on without probes. True once said.
 */
function saidNoCompiler(): boolean {
  if (probesDisabled() || compiler() !== null) return false;
  console.error(`[patchstack] ${NO_COMPILER}`);
  return true;
}

/**
 * The probe map entries another build left for a file that already carries probes, from the probe map
 * beside it or in a folder above it (at most six up, never above its node_modules folder). Folders in
 * `searched` are not read again. Builds no matchers: a loader asks this of every such file it does not
 * instrument.
 */
export function carriedProbeMap(id: string, code: string, searched: Set<string> = new Set()): Array<[string, ProbeMapModule]> {
  const found: Array<[string, ProbeMapModule]> = [];
  if (!isInstrumented(code)) return found;
  const file = id.split('?')[0]!;
  if (!isAbsolute(file)) return found;
  let dir = dirname(file);
  for (let i = 0; i < 6; i++) {
    if (searched.has(dir)) return found;
    searched.add(dir);
    const path = join(dir, DEFAULT_MANIFEST);
    if (existsSync(path)) {
      try {
        const map = JSON.parse(readFileSync(path, 'utf8')) as Partial<ProbeMap>;
        if (map.version !== 2 || !map.modules || typeof map.modules !== 'object') return found;
        for (const [key, entry] of Object.entries(map.modules)) {
          if (/^_?[0-9a-z]{10}$/.test(key) && Array.isArray(entry?.names) && typeof entry.fingerprints === 'string') found.push([key, entry]);
        }
      } catch {
        // A map that does not read leaves those probes without names, as if there were none.
      }
      return found;
    }
    const up = dirname(dir);
    if (up === dir || basename(dir) === 'node_modules') return found;
    dir = up;
  }
  return found;
}

export class ProbeBuildSession {
  readonly options: ProbeBuildOptions;
  readonly target: ProbeTarget;
  private readonly modules = new Map<string, ProbeMapModule>();
  private readonly selects: (name: string, rel: string) => boolean;
  private readonly patches: (name: string, rel: string) => boolean;
  private readonly searched = new Set<string>();
  /** Whether the build took in a file `probes instrument` had changed: it has its names, and needs a starter beside it. */
  carries = false;

  constructor(options: ProbeBuildOptions = {}, target: ProbeTarget = 'node') {
    noCompilerSaid ||= saidNoCompiler();
    this.options = options;
    this.target = target;
    const advisories = options.advisoryList?.packages ?? [];
    this.selects = fileFilter(
      options.include,
      options.exclude,
      target === 'edge' && !edgeAllDependencies(options) ? ['profile:advisories', ...EDGE_FRAMEWORK_PROFILES] : ['*'],
      advisories,
    );
    this.patches = patchSiteFilter(options.patchSites, advisories);
  }

  /** Whether the options, or the target's default set, name fewer packages than all. */
  private get narrowed(): boolean {
    const { include, exclude } = this.options;
    const all = include === undefined || include.includes('*');
    return !all || (exclude?.some((entry) => entry !== '*') ?? false) || (include !== '*' && this.target === 'edge' && !edgeAllDependencies(this.options));
  }

  /** Where names travel for this target. */
  get names(): 'inline' | 'manifest' {
    return this.options.names ?? (this.target === 'node' ? 'manifest' : 'inline');
  }

  /**
   * Whether a module ID (a path, possibly with a query) is a dependency file this build instruments.
   * Folders under `node_modules` whose name starts with a dot hold tool output (`.vite`, `.nitro`,
   * `.cache`), not packages — including another build's already instrumented server bundle.
   */
  wants(id: string): string | null {
    if (id.startsWith('\u0000')) return null;
    const file = id.split('?')[0]!;
    if (!DEPENDENCY.test(file) || !SCRIPT.test(file) || DECLARATION.test(file)) return null;
    const found = packageFileOf(file);
    if (found === null || found.name.startsWith('.')) return null;
    return this.selects(found.name, found.rel) ? file : null;
  }

  /** Plan one file. Null leaves it unchanged: no functions, a parse problem, no package, or probes already in it. */
  plan(code: string, file: string): ProbePlan | null {
    const found = packageFileOf(file);
    const name = found?.name ?? null;
    const returnProbes = this.options.returnProbes;
    try {
      const { plan } = cachedPlan(buildCache(this.options.cacheDir), file, code, {
        returnProbes: returnProbesFor(name, returnProbes, this.options.advisoryList?.returnProbes),
        trivialFunctions: this.options.trivialFunctions === true,
        patchSites: found !== null && this.patches(found.name, found.rel),
      });
      // A file outside any package with a name and version would be attributed to no package a rule can name.
      return plan && !plan.prefix.startsWith('(unknown)@') ? plan : null;
    } catch {
      return null;
    }
  }

  /** Instrument one file. Null leaves it unchanged. `record` is what the probe map needs, for a bundler's cache. */
  transform(
    code: string,
    file: string,
    prelude: 'register' | 'inline' | 'shared' = 'register',
    sourceMap = this.options.sourceMap !== false,
    stubModule?: string,
  ): { code: string; map?: RawSourceMap; record: [string, ProbeMapModule] | null } | null {
    const found = packageFileOf(file);
    const plan = found !== null && this.selects(found.name, found.rel) ? this.plan(code, file) : null;
    // A map's sources are relative to the file it describes, so the bundler resolves this one to the file
    // itself and writes it relative to its output: no build machine path ends up in the map.
    const sourceName = basename(file);
    if (!plan) {
      this.carries ||= this.target === 'node' && isInstrumented(code);
      return null;
    }
    const record = mapEntry(plan);
    this.add(record);
    const out = renderPlan(code, plan, { prelude, names: this.names, sourceMap, sourceName, stubModule });
    return { ...out, record };
  }

  /**
   * A file that already carries probes — another build's output, bundled again, as frameworks that build
   * their server twice do — is left as it is, and that build's probe map is carried into this one, found
   * beside the file or in a folder above it.
   */
  adopt(id: string, code: string): void {
    for (const entry of carriedProbeMap(id, code, this.searched)) this.add(entry);
  }

  /** Add a module to the probe map: one transformed now, or one a bundler took from its cache. */
  add([key, entry]: [string, ProbeMapModule]): void {
    this.modules.set(key, entry);
  }

  get count(): number {
    let n = 0;
    for (const m of this.modules.values()) n += m.names.length;
    return n;
  }

  /**
   * The registry stub for the top of each output chunk, and — when names live in the probe map and the
   * chunk runs on Node — where the chunk is, so the runtime can find the map. Empty when nothing was
   * instrumented. `chunk` is the chunk's path from the output folder `out`: with it, the chunk also carries
   * the way to the starter (`starter`) the build writes there; a build that keeps its output in memory writes
   * none, and its chunks look for the one in node_modules.
   */
  banner(format: 'esm' | 'cjs' | null, chunk?: string, out = '/'): string {
    if (this.modules.size === 0 && !this.carries) return '';
    const stub = bannerSource(this.names === 'manifest' && this.target === 'node' ? format : null);
    if (this.target !== 'node' || format === null || chunk === undefined) return stub;
    const from = (file: string) => relative(dirname(resolve(out, chunk)), resolve(out, file)).split(sep).join('/');
    const map = this.starterName() === null ? null : this.manifestName();
    return stub + startSource(format, from(this.starterName() ?? STARTER_FILE), map === null ? null : from(map));
  }

  /** The starter's file name, where the probe map goes; null where the build writes no map or runs elsewhere than on Node. */
  starterName(): string | null {
    if (this.options.manifest === false || this.target !== 'node' || this.names !== 'manifest' || (this.modules.size === 0 && !this.carries)) return null;
    return join(dirname(this.options.manifest ?? DEFAULT_MANIFEST), STARTER_FILE).split(sep).join('/');
  }

  /**
   * The starter for the application in `root`, for the output folder `out`: what runs the probe rules where
   * no guard does (`starter.ts`). Null where this copy of Connect has none.
   */
  starter(root: string, out: string): string | null {
    const at = dirname(join(out, this.starterName() ?? STARTER_FILE));
    return starterSource([root], at, relative(at, root).split(sep).join('/') || '.');
  }

  manifest(): ProbeMap {
    const modules: Record<string, ProbeMapModule> = {};
    for (const key of [...this.modules.keys()].sort()) modules[key] = this.modules.get(key)!;
    const source = this.options.advisoryList?.source;
    return { version: 2, transform: TRANSFORM_VERSION, ...(source ? { advisoryList: source } : {}), ...(this.narrowed ? { narrowed: true } : {}), modules };
  }

  /** The probe map's file name, or null: none asked for, nothing instrumented, or a browser build (its output is public). */
  manifestName(): string | null {
    if (this.options.manifest === false || this.target === 'browser' || this.modules.size === 0) return null;
    return this.options.manifest ?? DEFAULT_MANIFEST;
  }
}

export function mapEntry(plan: ProbePlan): [string, ProbeMapModule] {
  return [
    plan.key,
    {
      prefix: plan.prefix,
      returnProbes: plan.returnProbes,
      names: plan.probes.map((p) => p.name),
      fingerprints: plan.probes.map((p) => p.fingerprint).join(''),
      skipped: plan.skipped,
    },
  ];
}

/** The environment variable that sets `edgeAllDependencies` where the options leave it unset. */
export const EDGE_ALL_DEPENDENCIES_ENV = 'PATCHSTACK_PROBES_EDGE_ALL_DEPENDENCIES';

/**
 * Whether an edge build's default set is every dependency: the option, else the environment, else
 * `fallback`. The fallback is false where the edge target was inferred only from a signal that browser
 * worker builds share (webpack's `webworker`, esbuild's `neutral` platform or a bare `worker` condition).
 */
export function edgeAllDependencies(options: Pick<ProbeBuildOptions, 'edgeAllDependencies'>, fallback = true): boolean {
  if (typeof options.edgeAllDependencies === 'boolean') return options.edgeAllDependencies;
  return switchSetting(EDGE_ALL_DEPENDENCIES_ENV, process.env[EDGE_ALL_DEPENDENCIES_ENV], fallback);
}

/** Conditions only a server-side edge runtime resolves: a build that sets one is an edge build. */
export const EDGE_RUNTIME_CONDITIONS: readonly string[] = Object.freeze(['workerd', 'edge-light']);

/** Whether `PATCHSTACK_PROBES` switches build-time instrumentation off. */
export function probesDisabled(): boolean {
  return probesSwitchedOffByEnvironment();
}

/**
 * Where code may be inserted at the top of a script without changing its meaning: after a hashbang line
 * and after the directive prologue (`"use strict";`), on the prologue's own line, so no line moves. With
 * no prologue, right after the hashbang line (or at 0).
 */
export function prologueEnd(text: string): number {
  let i = 0;
  if (text.startsWith('#!')) {
    const nl = text.indexOf('\n');
    i = nl === -1 ? text.length : nl + 1;
  }
  const start = i;
  let end = -1;
  for (;;) {
    i = skipTrivia(text, i);
    const quote = text[i];
    if (quote !== '"' && quote !== "'") break;
    let j = i + 1;
    while (j < text.length && text[j] !== quote && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
    if (text[j] !== quote) break;
    j++;
    // A directive is a string literal standing alone as a statement.
    const after = skipTrivia(text, j, true);
    if (text[after] === ';') {
      end = after + 1;
      i = after + 1;
    } else if (after >= text.length || text[after] === '\n' || text[after] === '}') {
      end = j;
      i = j;
      if (text[after] !== '\n') break;
    } else {
      break;
    }
  }
  return end === -1 ? start : end;
}

/** Past whitespace and comments; with `sameLine`, stops at a line break. */
function skipTrivia(text: string, i: number, sameLine = false): number {
  for (;;) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '﻿' || (!sameLine && c === '\n')) {
      i++;
    } else if (c === '/' && text[i + 1] === '/') {
      if (sameLine) return text.indexOf('\n', i) === -1 ? text.length : text.indexOf('\n', i);
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl + 1;
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) return text.length;
      if (sameLine && text.slice(i, close).includes('\n')) return i;
      i = close + 2;
    } else {
      return i;
    }
  }
}
