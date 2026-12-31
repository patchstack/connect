// Dormant probes: the build- and load-time source transform.
//
// Every function in a dependency gets a check at the top of its body that does nothing until a rule
// switches it on:
//
//   function parse(str, opts) { var __psr,__psf=typeof $ps_0k3x9q2a70=="function"&&$ps_0k3x9q2a70;
//     if(__psf&&(__psr=__psf.p(new.target?"-11":"R11",this,str,opts))){
//     if(__psr.r)return __psr.v;__psr=__psr.a;str=__psr[0];opts=__psr[1]} …original body… }
//
// Each probe reads its own global, named after the file's key and the function's index in the file. While
// that global holds 0 the engine treats the read as a constant and drops the branch, so a dormant probe
// costs nothing measurable once the function is optimised; writing one global only affects the code that
// reads it. When a rule switches a probe on, the runtime writes a function into its global, and the probe
// calls it with `this` and the call's arguments. What it answers is data: nothing, or new values for the
// parameters, or a value to return instead of running the body (a patch rule). The quoted descriptor says
// what the site can take: `R` where the function may return early (not a generator, a constructor, or a
// `function` called with `new`), else `-`; then one character per parameter, `1` for one that can be given
// a new value, `0` for one that cannot (destructured, or defaulted where `arguments` is passed), `+` for a
// rest parameter (given back as one array), and a final `*` where the body reads `arguments`. New values
// are read back by index, not by destructuring: no iterator, and a few bytes of bytecode.
//
// An arrow function has no `arguments`, so where it destructures a parameter the value passed would be
// gone by the time its body runs. Such an arrow is wrapped in a forwarding arrow that names every argument
// and calls the original with them, and the probe passes the names:
//
//   ({ a }, b) => a + b     becomes     (__psa0,__psa1)=>(({ a }, b) => {…probe(__psa0,b)… return a + b;})(__psa0,__psa1)
//
// The original arrow is unchanged inside it: its defaults run in the same order, `this`, `arguments`,
// `super` and `new.target` are the enclosing ones as before, and the wrapper keeps the arrow's name (it
// stands where the arrow stood) and `length` (parameters from the first default on are defaulted to
// undefined).
//
// An async arrow is not wrapped: a second async function settles later than the first, and a plain one is no
// AsyncFunction, which libraries look for. It takes the arguments under the names itself, and destructures
// them in a rest pattern whose one key the rest array never has, so that its default is what is read:
//
//   async ({ a }, b) => a + b     becomes     async (__psa0,__psa1,...{__psa:[{ a }, b]=[__psa0,__psa1]}) => {…probe(__psa0,b)… return a + b;}
//
// Where such an arrow has a rest parameter of its own there is no room for the pattern, and it gets no probe.
//
// A file's key is a hash of its probe ID prefix (package, version, path) and its source, so the same file
// gets the same globals in every build, every process and every worker, whatever order files are
// transformed in. Two builds that bundle the same file share its probes; a file whose source differs gets
// its own.
//
// The transform is deliberately conservative:
//   - it only inserts text, never removes or reorders it, and never inserts a newline, so every original
//     line keeps its number;
//   - an instrumented file carries one header comment (`INSTRUMENTED_HEADER`) where its prelude goes, so a
//     browser build can tell a file the transform wrote from one that only names the registry;
//   - a file the parser reports any problem with is returned unchanged (fail open), and so is a file that
//     already carries probes;
//   - a function whose source text the file itself reads (`fn.toString()`, `String(fn)`, `"(" + fn + ")"`,
//     `` `${fn}` ``, where `fn` resolves through the file's scopes to a binding that only ever holds that
//     function, or is the function written in place, `(() => {…}).toString()`), and every function inside
//     it, is left without a probe: a package that serialises its own code, as seroval does for the helpers
//     it sends to the client and React Router's ScrollRestoration does for the script it inlines in the
//     page, must get back the text it wrote;
//   - probes never evaluate rule-supplied code. A rule can only switch a probe on and attach one of the
//     declarative checks implemented by the runtime.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type * as TS from 'typescript';
import { probeIdPrefix, packageInfo, type PackageInfo } from './package-info.js';
import { FLAG_PREFIX, REGISTRY, startSource, STUB_SOURCE } from '../protect/probes/stub.js';

/**
 * The comment every instrumented file carries, once, where its prelude goes. Joined at run time, so that
 * Connect's own code, bundled or not, never holds it.
 */
export const INSTRUMENTED_HEADER = ['/*patchstack', 'instrumented*/'].join(':');

/** Bumped whenever the emitted code or the probe naming changes, so caches and keys keyed on it change too. */
export const TRANSFORM_VERSION = 16;

/** Characters of the SHA-256 kept as a function's fingerprint. */
export const FINGERPRINT_LENGTH = 8;

/** Marks the key of a file whose probes are patch sites (see `fileKey`). */
export const PATCH_KEY_MARK = '_';

/** Characters of a file key after its mark: base 36, about 41 bits. */
export const KEY_LENGTH = 10;

/** A function this short whose body only returns an expression without calls is left without a probe. */
export const TRIVIAL_FUNCTION_LENGTH = 120;

export interface ProbeTransformOptions {
  /** Absolute path of the file, used for the probe ID and the package lookup. */
  file: string;
  /**
   * Also rewrite `return` statements so a rule can check a function's return value. Off by default: it
   * touches every `return`, which makes the output larger.
   */
  returnProbes?: boolean;
  /**
   * Also instrument trivial functions: a short body that only returns an expression with no calls in it,
   * or an empty one. Off by default. Such a function cannot reach anything an advisory is about by
   * itself, and the inserted check would make it too large for the engine to inline into its callers.
   */
  trivialFunctions?: boolean;
  /**
   * Give the probes patch sites, which take new parameter values and early returns from a patch rule.
   * Default true. False writes block-only sites: smaller, read by any runtime, and able to block and
   * report but not patch (a patch rule aimed at one is reported as needing a rebuild).
   */
  patchSites?: boolean;
  /** Override the package lookup (tests, or a bundler that already knows the package). */
  package?: PackageInfo;
}

export interface ProbeRecord {
  /** Qualified function name, e.g. `MarkdownIt.render`, or `anon@12:4` for an unnamed function. */
  name: string;
  /** First characters of the SHA-256 of the function's normalised tokens. */
  fingerprint: string;
  /** Offsets of the function's first and last character in the source, end exclusive. */
  start: number;
  end: number;
  /** 1-based lines of the function's first and last character. */
  line: number;
  endLine: number;
}

/**
 * The forwarding arrow around an arrow that destructures a parameter (see the header): `params` names
 * `__psa0`…, the first `length` of them plain, the rest defaulted to undefined, and the last a rest
 * parameter where `rest` is set.
 */
export interface ArrowWrap {
  params: number;
  length: number;
  rest: boolean;
  /** The arrow is async: it takes the names itself, with no arrow around it (see the header). */
  async: boolean;
}

/** How a function's entry check passes the call. */
export interface ProbeSite {
  /**
   * The parameter list to pass (`...rest` for a rest parameter, `__psa<i>` for an arrow's destructured
   * one, the argument as its wrapper took it), or null for `arguments`.
   */
  args: string[] | null;
  /** True where `this` cannot be read: arrow functions, and derived constructors before `super()`. */
  noThis: boolean;
  /** The body's directive prologue ends without a semicolon, so the check starts with one. */
  lead: boolean;
  /**
   * The parameters a patch may give new values: a name, `...name` for a rest parameter, or `void 0` for
   * one that cannot be assigned (destructured).
   */
  params: string[];
  /** The function may return before its body runs: not a generator, and not a constructor. */
  canReturn: boolean;
  /** A `function` that may be called with `new`, where it must not return early. */
  constructible: boolean;
  /** An arrow that destructures a parameter is wrapped so the probe sees the arguments as passed. */
  wrap?: ArrowWrap;
}

/** Insertion kinds, rendered from fixed templates. */
export const Op = {
  /** The entry check at the top of a block body. */
  Entry: 0,
  /** A concise arrow body becomes a block: `{check return (`. */
  ConciseOpen: 1,
  /** …and is closed again: `);}`. */
  ConciseClose: 2,
  /** A return value passes through the return probe: `(__psv=(`. */
  ReturnOpen: 3,
  /** …`),__psf?__psf.r(__psv,this):__psv)`. */
  ReturnClose: 4,
  /** Before an arrow that destructures a parameter: `(__psa0,__psa1=void 0)=>(`; in an async one's list, `__psa0,...{__psa:[`. */
  WrapOpen: 5,
  /** …and after it: `)(__psa0,__psa1)`; at the end of the async one's list, `]=[__psa0]}`. */
  WrapClose: 6,
} as const;
export type Op = (typeof Op)[keyof typeof Op];

/** One insertion: position, `Op`, and the probe it belongs to. Inserted in list order where positions tie. */
export type PlanOp = [pos: number, op: Op, probe: number];

/**
 * Everything needed to emit a transformed file. JSON-serialisable for caching, and data only: the
 * inserted code is rebuilt from fixed templates, so a plan read back from a cache can place checks but
 * cannot supply code (see `checkPlan`).
 */
export interface ProbePlan {
  transform: number;
  /** `package@version:relative/file:` */
  prefix: string;
  /** The file's key: probe `k` reads the global `$ps<key><k in base 36>`. */
  key: string;
  returnProbes: boolean;
  /** Trivial functions got probes too. */
  trivialFunctions: boolean;
  /** The probes are patch sites; otherwise block-only sites. */
  patchSites: boolean;
  /** The file has ES module syntax (`import`, `export`, `import.meta`). */
  esm: boolean;
  /** Where the module prelude goes: after the file's directive prologue. */
  preludeAt: number;
  probes: ProbeRecord[];
  sites: ProbeSite[];
  ops: PlanOp[];
  /** The functions left without a probe, each with why. */
  skipped: SkippedFunction[];
}

/**
 * Why a function has no probe: `trivial`, too small to reach anything by itself (a rule targets its
 * caller); `asm`, an asm.js module or a function inside one; `source-read`, a function or class whose
 * source text the file reads, or a function inside one; `export-form`, a function of a CommonJS export
 * form Node reads as text (a re-export callback, an export getter), or a function inside one;
 * `own-arguments`, a `function` that destructures a parameter but binds a name `arguments` of its own, so
 * its probe could not see the value passed (a rule aimed at it finds no probe, and says so);
 * `server-function`, a React Server Function (`'use server'`, `'use cache'`) that reads `arguments`,
 * calls `eval` or destructures a parameter: the probe could only see its arguments through `arguments`, or
 * a wrapper, which the framework's compiler refuses there;
 * `async-rest`, an async arrow that destructures a parameter and has a rest parameter: no form of it keeps
 * both the value passed and the promise's timing; `async-types`, one in TypeScript with a type or a `?` on a
 * parameter, which cannot move into the pattern that takes the arguments.
 */
export type SkipReason = 'trivial' | 'asm' | 'source-read' | 'export-form' | 'own-arguments' | 'server-function' | 'async-rest' | 'async-types';

export interface SkippedFunction {
  /** Named as a probe would be. */
  name: string;
  reason: SkipReason;
}

const SKIP_REASONS: readonly string[] = ['trivial', 'asm', 'source-read', 'export-form', 'own-arguments', 'server-function', 'async-rest', 'async-types'] satisfies SkipReason[];

export type PreludeMode =
  /** Registers the probes; the build adds the registry stub once per output chunk. */
  | 'register'
  /** The registry stub followed by the registration: for code evaluated without a bundler-added banner. */
  | 'inline'
  /** Nothing: the loader registers the probes itself (the Node load-time path). */
  | 'none'
  /**
   * An import of the module named by `stubModule`, which installs the registry stub, then the
   * registration: one copy of the stub for every module in the build, where no bundler-added banner can
   * carry it (Turbopack).
   */
  | 'shared';

export interface RenderOptions {
  prelude?: PreludeMode;
  /**
   * Carry the probe names and fingerprints in the registration (`inline`), or leave them to the probe map
   * written with the build (`manifest`, smaller output). Default `inline`.
   */
  names?: 'inline' | 'manifest';
  /** The module a `shared` prelude imports. */
  stubModule?: string;
  /**
   * With `prelude: 'inline'`, the path from this file's folder to the starter (`starter.ts`), for a file Node
   * runs where it stands (`probes instrument`): it then starts the probe rules where no guard runs them.
   */
  starter?: string;
  sourceMap?: boolean;
  /** `sources[0]` of the emitted map. Defaults to the file's base name. */
  sourceName?: string;
}

export interface RawSourceMap {
  version: 3;
  sources: string[];
  names: string[];
  mappings: string;
}

export interface RenderResult {
  code: string;
  map?: RawSourceMap;
}

let tsModule: typeof TS | null | undefined;
let tsLoader: (from: string) => unknown = (from) => createRequire(from)('typescript');

/** What is said when no usable TypeScript compiler is found: probes are off until one is. */
export const NO_COMPILER =
  'dormant probes are off: no usable TypeScript compiler was found (the transform parses dependency code ' +
  'with TypeScript 5 or 6). Add `typescript` to the app (`npm install -D typescript@5`) and rebuild.';

/** Whether a module is a TypeScript compiler the transform can use: 5 or 6, with the JavaScript compiler API. */
function usable(ts: unknown): ts is typeof TS {
  const t = ts as Partial<typeof TS> | null;
  if (!t || typeof t.createSourceFile !== 'function' || typeof t.createScanner !== 'function' || typeof t.createProgram !== 'function') return false;
  const major = Number(String(t.version ?? '').split('.')[0]);
  return major === 5 || major === 6;
}

/**
 * The TypeScript compiler, loaded once and synchronously (loader hooks cannot await): the app's own copy
 * first, then one resolvable from Connect. Null where neither is usable; `NO_COMPILER` says why.
 */
export function compiler(): typeof TS | null {
  if (tsModule !== undefined) return tsModule;
  tsModule = null;
  for (const from of [join(process.cwd(), 'package.json'), import.meta.url]) {
    try {
      const loaded = tsLoader(from) as { default?: unknown } | null;
      const ts = usable(loaded) ? loaded : usable(loaded?.default) ? loaded!.default : null;
      if (ts) {
        tsModule = ts as typeof TS;
        break;
      }
    } catch {
      /* the next place */
    }
  }
  return tsModule;
}

/** For tests: load `typescript` with this instead, from each place in turn, and forget the one loaded. */
export function setCompilerLoader(load: ((from: string) => unknown) | null): void {
  tsLoader = load ?? ((from) => createRequire(from)('typescript'));
  tsModule = undefined;
}

/** The key of a file with this prefix and source, under these options. */
export function fileKey(prefix: string, source: string, returnProbes: boolean, trivialFunctions = false, patchSites = true): string {
  return keyOfHash(fileHash(prefix, source, returnProbes, trivialFunctions, patchSites), patchSites);
}

/** The SHA-256 (hex) a file's key is taken from: its identity, the options and its source. */
export function fileHash(prefix: string, source: string, returnProbes: boolean, trivialFunctions = false, patchSites = true): string {
  return createHash('sha256')
    .update(`${TRANSFORM_VERSION}:${returnProbes ? 1 : 0}:${trivialFunctions ? 1 : 0}:${patchSites ? 1 : 0}\u0000${prefix}\u0000`)
    .update(source)
    .digest('hex');
}

/** A file's key from its `fileHash`. */
export function keyOfHash(hex: string, patchSites: boolean): string {
  // 52 bits, exact in a double, folded into ten base-36 characters (about 51.7 bits). The leading `_` says
  // the file's probes are patch sites, which call the runtime's `p` with no fallback: a runtime from before
  // them only accepts keys of base-36 characters, so it leaves such a file dormant rather than give its
  // probes a hook they cannot call. No earlier key or flag contains a `_`, so none can collide. A file with
  // block-only sites calls the hook as every runtime does, and takes no mark.
  return (patchSites ? PATCH_KEY_MARK : '') + (parseInt(hex.slice(0, 13), 16) % 36 ** KEY_LENGTH).toString(36).padStart(KEY_LENGTH, '0');
}

/** The global a probe reads. */
export function flagName(key: string, k: number): string {
  return FLAG_PREFIX + key + k.toString(36);
}

/**
 * How to parse a file, from its extension: TypeScript (`.ts`, `.mts`, `.cts`), TSX, JSX, or JavaScript,
 * which also accepts JSX. TypeScript must be parsed as TypeScript: `<T>x` is a cast there and JSX in a
 * `.tsx` file.
 */
function scriptKindOf(ts: typeof TS, file: string): TS.ScriptKind {
  const path = file.split('?')[0]!;
  if (/\.(c|m)?ts$/.test(path)) return ts.ScriptKind.TS;
  if (/\.tsx$/.test(path)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(path)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/**
 * Whether a file is an ES module: `.mjs` and `.mts` always are and `.cjs` and `.cts` never are, whatever
 * they contain; any other file is one where it imports, exports or reads `import.meta`.
 */
function moduleKind(file: string, sf: TS.SourceFile): boolean {
  const path = file.split('?')[0]!;
  if (/\.m[jt]s$/.test(path)) return true;
  if (/\.c[jt]s$/.test(path)) return false;
  return (sf as TS.SourceFile & { externalModuleIndicator?: unknown }).externalModuleIndicator !== undefined;
}

/** Whether source already carries probes (a build's own output, read back in by a second build). */
export function isInstrumented(source: string): boolean {
  return source.includes(REGISTRY);
}

/**
 * Plan the probes for one file. Null when the file has no functions to probe, already carries probes, or
 * does not parse cleanly — in which case the caller must leave it untouched.
 */
export function planProbes(source: string, options: ProbeTransformOptions): ProbePlan | null {
  if (isInstrumented(source)) return null;
  // The names a probe declares in the functions it enters (`__psr`, `__psf`, `__psv`, and `__psa0`… in an
  // arrow's wrapper): a file that uses one
  // of its own is left as it is, as a probe's would hide it.
  if (/(?<![\w$])__ps(?:[rfv]|a\d+)(?![\w$])/.test(source)) return null;
  const ts = compiler();
  if (!ts) return null;
  let sf: TS.SourceFile;
  try {
    sf = ts.createSourceFile(options.file, source, ts.ScriptTarget.Latest, false, scriptKindOf(ts, options.file));
  } catch {
    return null;
  }
  const diagnostics = (sf as TS.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics;
  if (!Array.isArray(diagnostics) || diagnostics.length > 0) return null;
  // The stub looks up `globalThis` at the top of the file (see `STUB_SOURCE`): a file that declares that
  // name anywhere, written out or with escapes (`globalThi\u0073`), is left as it is.
  if ((source.includes('globalThis') || source.includes('\\u')) && declaresName(ts, sf, 'globalThis')) return null;

  const pkg = options.package ?? packageInfo(options.file);
  const prefix = probeIdPrefix(pkg, options.file);
  const returnProbes = options.returnProbes === true;
  let planner: Planner;
  try {
    planner = new Planner(ts, sf, source, returnProbes, options.trivialFunctions === true, sourceReadFunctions(ts, sf));
    planner.visit(sf);
  } catch {
    return null;
  }
  if (planner.probes.length === 0) return null;
  const key = fileKey(prefix, source, returnProbes, options.trivialFunctions === true, options.patchSites !== false);
  // The flags the probes read (`$ps<key>0`…) take the key, which comes from the file's own hash: only a
  // file written to hold one can name one, and it is left as it is.
  if (source.includes(FLAG_PREFIX + key)) return null;

  return {
    transform: TRANSFORM_VERSION,
    prefix,
    key,
    returnProbes,
    trivialFunctions: options.trivialFunctions === true,
    patchSites: options.patchSites !== false,
    esm: moduleKind(options.file, sf),
    preludeAt: preludePosition(ts, sf),
    probes: planner.probes,
    sites: planner.sites,
    // In source order, as `checkPlan` requires: a function's own probe is planned before the functions in
    // its parameter defaults, which come earlier in the text. The sort is stable, so insertions at one
    // position keep their order.
    ops: planner.ops.sort((a, b) => a[0] - b[0]),
    skipped: planner.skipped,
  };
}

/**
 * Whether any declaration in the file binds `name`, at any depth: a variable, parameter, function, class,
 * import, enum or namespace, including inside a destructuring pattern.
 */
function declaresName(ts: typeof TS, sf: TS.SourceFile, name: string): boolean {
  const binds = (n: TS.Node): boolean =>
    ts.isVariableDeclaration(n) || ts.isBindingElement(n) || ts.isParameter(n) || ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)
    || ts.isClassDeclaration(n) || ts.isClassExpression(n) || ts.isImportClause(n) || ts.isImportSpecifier(n) || ts.isNamespaceImport(n)
    || ts.isImportEqualsDeclaration(n) || ts.isEnumDeclaration(n) || ts.isModuleDeclaration(n);
  let found = false;
  const visit = (n: TS.Node): void => {
    if (found) return;
    const declared = binds(n) ? (n as TS.Node & { name?: TS.Node }).name : undefined;
    if (declared && ts.isIdentifier(declared) && declared.text === name) found = true;
    else ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

const IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*$/u;
const PARAMETER = /^(?:\.\.\.)?[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*$|^void 0$/u;
const KEY = new RegExp(`^${PATCH_KEY_MARK}?[0-9a-z]{${KEY_LENGTH}}$`);
const FINGERPRINT = new RegExp(`^[0-9a-f]{${FINGERPRINT_LENGTH}}$`);

/**
 * Why a plan cannot be rendered against this source, or null. Run on any plan that did not come straight
 * from `planProbes` in this process: every position must fall inside the source, in order, and every
 * value that reaches the output must be an identifier or come from a fixed set.
 */
export function checkPlan(
  plan: unknown,
  source: string,
  expected: { prefix: string; returnProbes: boolean; trivialFunctions?: boolean; patchSites?: boolean; hash?: string },
): string | null {
  if (!plan || typeof plan !== 'object') return 'not a plan';
  const p = plan as ProbePlan;
  if (p.transform !== TRANSFORM_VERSION) return 'another transform version';
  if (p.prefix !== expected.prefix) return 'prefix differs';
  if (p.returnProbes !== expected.returnProbes) return 'return probes differ';
  if (typeof p.trivialFunctions !== 'boolean') return 'trivial functions flag missing';
  if (expected.trivialFunctions !== undefined && p.trivialFunctions !== expected.trivialFunctions) return 'trivial functions differ';
  if (typeof p.patchSites !== 'boolean') return 'patch sites flag missing';
  if (p.patchSites !== (expected.patchSites ?? true)) return 'patch sites differ';
  // `hash`, the file's `fileHash` for the options above, where the caller has it already.
  const key = expected.hash !== undefined && expected.trivialFunctions !== undefined
    ? keyOfHash(expected.hash, p.patchSites)
    : fileKey(p.prefix, source, p.returnProbes, p.trivialFunctions, p.patchSites);
  if (p.key !== key || !KEY.test(p.key)) return 'key differs';
  if (typeof p.esm !== 'boolean') return 'esm flag missing';
  const inRange = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= source.length;
  if (!inRange(p.preludeAt)) return 'prelude position out of range';
  if (!Array.isArray(p.probes) || !Array.isArray(p.sites) || !Array.isArray(p.ops) || !Array.isArray(p.skipped)) return 'lists missing';
  if (p.probes.length === 0 || p.probes.length !== p.sites.length) return 'probe and site counts differ';
  for (const probe of p.probes) {
    if (!probe || typeof probe.name !== 'string' || probe.name.length > 4096 || !FINGERPRINT.test(probe.fingerprint)) return 'bad probe record';
    if (!inRange(probe.start) || !inRange(probe.end) || probe.start > probe.end) return 'probe position out of range';
    if (!Number.isSafeInteger(probe.line) || !Number.isSafeInteger(probe.endLine)) return 'probe line missing';
  }
  for (const site of p.sites) {
    if (!site || typeof site.noThis !== 'boolean' || typeof site.lead !== 'boolean' || typeof site.canReturn !== 'boolean' || typeof site.constructible !== 'boolean') return 'bad site';
    if (!Array.isArray(site.params) || site.params.length > MAX_SITE_PARAMS || site.params.some((a) => typeof a !== 'string' || !PARAMETER.test(a))) {
      return 'bad parameter list';
    }
    if (site.args !== null && (!Array.isArray(site.args) || site.args.some((a) => typeof a !== 'string' || !PARAMETER.test(a)))) {
      return 'bad parameter list';
    }
    if (site.wrap !== undefined) {
      const w = site.wrap;
      if (!w || !Number.isSafeInteger(w.params) || !Number.isSafeInteger(w.length) || typeof w.rest !== 'boolean' || typeof w.async !== 'boolean') return 'bad wrapper';
      if (w.params < 1 || w.params > MAX_WRAP_PARAMS || w.length < 0 || w.length > w.params || (w.rest && (w.async || w.length === w.params))) return 'bad wrapper';
    }
  }
  let last = -1;
  for (const op of p.ops) {
    if (!Array.isArray(op) || op.length !== 3) return 'bad insertion';
    const [pos, kind, k] = op;
    if (!inRange(pos) || pos < last) return 'insertions out of order';
    if (!Number.isInteger(kind) || kind < Op.Entry || kind > Op.WrapClose) return 'bad insertion kind';
    if (!Number.isInteger(k) || k < 0 || k >= p.probes.length) return 'insertion names no probe';
    if ((kind === Op.ReturnOpen || kind === Op.ReturnClose) && !p.returnProbes) return 'return insertion without return probes';
    if ((kind === Op.WrapOpen || kind === Op.WrapClose) && !p.sites[k]!.wrap) return 'wrapper insertion without a wrapper';
    last = pos;
  }
  if (p.skipped.some((s) => !s || typeof s.name !== 'string' || s.name.length > 4096 || !SKIP_REASONS.includes(s.reason))) return 'bad skipped list';
  return null;
}

/** Emit the transformed code for a plan. */
export function renderPlan(source: string, plan: ProbePlan, options: RenderOptions = {}): RenderResult {
  const edits: Edit[] = plan.ops.map(([pos, kind, k], seq) => ({
    pos,
    // A closing insertion belongs to the text before it, so it goes before an opening one at the same place.
    side: kind === Op.ConciseClose || kind === Op.ReturnClose || kind === Op.WrapClose ? 0 : 1,
    seq,
    text: opText(plan, kind, k),
  }));
  // The header goes first at the prelude's place, whether or not there is a prelude.
  const prelude = preludeText(plan, options.prelude ?? 'register', options.names ?? 'inline', options.stubModule, options.starter);
  edits.push({ pos: plan.preludeAt, side: 1, seq: -2, text: INSTRUMENTED_HEADER + prelude });
  edits.sort((a, b) => a.pos - b.pos || a.side - b.side || a.seq - b.seq);

  const parts: string[] = [];
  let last = 0;
  for (const edit of edits) {
    parts.push(source.slice(last, edit.pos), edit.text);
    last = edit.pos;
  }
  parts.push(source.slice(last));
  const code = parts.join('');
  if (!options.sourceMap) return { code };
  return { code, map: sourceMapFor(source, edits, options.sourceName ?? baseName(plan.prefix)) };
}

/** Plan and render in one step. Null means: leave the file as it is. */
export function transformProbes(
  source: string,
  options: ProbeTransformOptions & RenderOptions,
): (RenderResult & { plan: ProbePlan }) | null {
  const plan = planProbes(source, options);
  if (!plan) return null;
  return { ...renderPlan(source, plan, options), plan };
}

/** The probe IDs a plan defines, in probe order. */
export function probeIds(plan: ProbePlan): string[] {
  return plan.probes.map((probe) => plan.prefix + probe.name);
}

/**
 * The probes whose function contains a position — an offset, or a 1-based `{ line }` — innermost first.
 * For mapping a line of an upstream fix to the function a rule should target.
 */
export function probesAt(plan: ProbePlan, at: number | { line: number }): Array<ProbeRecord & { id: string }> {
  const hit = (p: ProbeRecord) => (typeof at === 'number' ? p.start <= at && at < p.end : p.line <= at.line && at.line <= p.endLine);
  return plan.probes
    .filter(hit)
    .sort((a, b) => a.end - a.start - (b.end - b.start))
    .map((p) => ({ ...p, id: plan.prefix + p.name }));
}

interface Edit {
  pos: number;
  /** 0: attaches to the text before `pos` (a closing insertion); 1: to the text after it. */
  side: 0 | 1;
  seq: number;
  text: string;
}

function opText(plan: ProbePlan, kind: Op, k: number): string {
  const site = plan.sites[k]!;
  const self = site.noThis ? 'void 0' : 'this';
  switch (kind) {
    case Op.Entry:
      return entryText(plan, k, site);
    case Op.ConciseOpen:
      return `{${entryText(plan, k, site)}return (${plan.returnProbes ? '__psv=(' : ''}`;
    case Op.ConciseClose:
      return plan.returnProbes ? `),__psf?__psf.r(__psv,${self}):__psv);}` : ');}';
    case Op.ReturnOpen:
      return '(__psv=(';
    case Op.ReturnClose:
      return `),__psf?__psf.r(__psv,${self}):__psv)`;
    case Op.WrapOpen:
      // An async arrow stays the one function it was: libraries tell it from a plain one (async's `map` waits
      // for a callback from those), and another promise around its own would settle later.
      return site.wrap!.async ? `${wrapperNames(site.wrap!, true)},...{__psa:[` : `(${wrapperNames(site.wrap!, true)})=>(`;
    case Op.WrapClose:
      return site.wrap!.async ? `]=[${wrapperNames(site.wrap!, false)}]}` : `)(${wrapperNames(site.wrap!, false)})`;
  }
}

/** Most parameters an arrow's wrapper names. */
const MAX_WRAP_PARAMS = 1024;

/** The wrapper's parameters (`__psa0,__psa1=void 0,...__psa2`), or the arguments it calls the arrow with. */
function wrapperNames(w: ArrowWrap, declare: boolean): string {
  const out: string[] = [];
  for (let i = 0; i < w.params; i++) {
    if (w.rest && i === w.params - 1) out.push(`...__psa${i}`);
    else out.push(declare && i >= w.length ? `__psa${i}=void 0` : `__psa${i}`);
  }
  return out.join(',');
}

/**
 * `typeof` keeps a function that is stringified and evaluated elsewhere, where the flag does not exist,
 * running as if it had no probe, and ignores anything but a function the runtime put there. It costs
 * nothing once the function is optimised: the flag's global is a constant until a rule flips it.
 */
function entryText(plan: ProbePlan, k: number, site: ProbeSite): string {
  const flag = flagName(plan.key, k);
  const self = site.noThis ? 'void 0' : 'this';
  const lead = site.lead ? ';' : '';
  if (!plan.patchSites) {
    // A block-only site: the hook checks and may throw, and answers nothing. Every runtime calls it so.
    const plain = site.args === null ? `.a(${self},arguments)` : `(${[self, ...site.args].join(',')})`;
    if (!plan.returnProbes) return `${lead}if(typeof ${flag}=="function")${flag}${plain};`;
    return `${lead}var __psv,__psf=typeof ${flag}=="function"&&${flag};if(__psf)__psf${plain};`;
  }
  const described = siteDescriptor(site);
  const descriptor = site.constructible && site.canReturn ? `new.target?${JSON.stringify(`-${described.slice(1)}`)}:${JSON.stringify(described)}` : JSON.stringify(described);
  // Only a runtime that knows patch sites registers this file (see `fileKey`), so `p` is always there.
  const call = site.args === null ? `__psf.q(${descriptor},${self},arguments)` : `__psf.p(${[descriptor, self, ...site.args].join(',')})`;
  const assign = assignmentText(site.params);
  const answer = (site.canReturn ? 'if(__psr.r)return __psr.v;' : '') + assign;
  const declare = `${lead}var ${plan.returnProbes ? '__psv,' : ''}__psr,__psf=typeof ${flag}=="function"&&${flag};`;
  if (answer === '') return `${declare}if(__psf)${call};`;
  return `${declare}if(__psf&&(__psr=${call})){${answer}}`;
}

/** At most this many parameters are described to the runtime; a later one keeps its value. */
const MAX_SITE_PARAMS = 32;

/** What a probe site can take from a patch rule, as the runtime reads it (see the header). */
export function siteDescriptor(site: ProbeSite): string {
  let text = site.canReturn ? 'R' : '-';
  for (const p of site.params) {
    if (p.startsWith('...')) {
      text += '+';
      break;
    }
    text += p === 'void 0' ? '0' : '1';
  }
  return site.args === null ? `${text}*` : text;
}

/** `__psr=__psr.a;a=__psr[0];rest=__psr[2]`: the parameters given new values, or '' when none can be. */
function assignmentText(params: string[]): string {
  const parts: string[] = [];
  params.forEach((p, i) => {
    if (p === 'void 0') return;
    parts.push(`${p.startsWith('...') ? p.slice(3) : p}=__psr[${i}]`);
  });
  return parts.length === 0 ? '' : `__psr=__psr.a;${parts.join(';')}`;
}

/**
 * A module's registration flags: 1, return probes are compiled in; 2, its probes are patch sites; 4, its
 * probes are block-only by choice (the build left its package out of the patch set), not by age; 8, some
 * of its functions have no probe because the file reads their source text.
 */
export function registrationFlags(plan: ProbePlan): number {
  return (plan.returnProbes ? 1 : 0) | (plan.patchSites ? 2 : 4) | (plan.skipped.some((s) => s.reason === 'source-read') ? 8 : 0);
}

/**
 * The per-module registration: key, probe count, ID prefix, its flags, and —
 * when the names travel inline — the names as a JSON array and the fingerprints as one string.
 */
function preludeText(plan: ProbePlan, mode: PreludeMode, names: 'inline' | 'manifest', stubModule?: string, starter?: string): string {
  if (mode === 'none') return '';
  if (mode === 'shared' && stubModule === undefined) throw new Error('a shared prelude needs the stub module');
  const fields = [JSON.stringify(plan.key), String(plan.probes.length), JSON.stringify(plan.prefix), String(registrationFlags(plan))];
  if (names === 'inline') {
    fields.push(JSON.stringify(plan.probes.map((p) => p.name)), JSON.stringify(plan.probes.map((p) => p.fingerprint).join('')));
  }
  // The leading semicolon keeps a directive written without one (`'use strict'`) a separate statement.
  // The registry is checked before use: a global scope that could not take it (frozen) leaves probes dormant.
  const call = `;typeof ${REGISTRY}=="object"&&${REGISTRY}&&${REGISTRY}.v===2&&${REGISTRY}.r(${fields.join(',')});`;
  if (mode === 'shared') {
    // An ES module imports it (imports run first, wherever they stand); CommonJS requires it in place,
    // before its own registration.
    const name = JSON.stringify(stubModule);
    return `${plan.esm ? `;import ${name};` : `;require(${name});`}${call}`;
  }
  return mode === 'inline' ? `;${STUB_SOURCE}${call}${starter === undefined ? '' : startSource(plan.esm ? 'esm' : 'cjs', starter)}` : call;
}

function preludePosition(ts: typeof TS, sf: TS.SourceFile): number {
  let pos = -1;
  for (const statement of sf.statements) {
    if (!isDirective(ts, statement)) break;
    pos = statement.end;
  }
  if (pos === -1) return sf.statements.length > 0 ? sf.statements[0]!.getStart(sf) : sf.end;
  return pos;
}

function isDirective(ts: typeof TS, statement: TS.Statement): boolean {
  return ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);
}

/** `'use server'` and `'use cache'` (`'use cache: remote'` too): the compiler of a React Server Function refuses `this` and `arguments` in it. */
const SERVER_DIRECTIVE = /^use (?:server|cache)(?:$|:)/;

/** Whether a directive prologue (a file's or a function body's) marks React Server Functions. */
function serverPrologue(ts: typeof TS, statements: readonly TS.Statement[]): boolean {
  for (const statement of statements) {
    if (!isDirective(ts, statement)) return false;
    if (SERVER_DIRECTIVE.test(((statement as TS.ExpressionStatement).expression as TS.StringLiteral).text)) return true;
  }
  return false;
}

/** Past whitespace and comments. */
/**
 * The functions of the CommonJS export forms that Node reads as text to give an ES module importing the
 * file its named exports (cjs-module-lexer): the callback of a star re-export,
 * `Object.keys(m).forEach(function (k) { ... exports[k] = m[k] ... })`, and the getter of
 * `Object.defineProperty(exports, 'name', { enumerable: true, get: function () { return m.name; } })`, as
 * Babel and TypeScript write them, each as a statement of the module. Any code added inside one hides the
 * names it exports.
 */
function exportForms(ts: typeof TS, sf: TS.SourceFile): Set<TS.Node> {
  const found = new Set<TS.Node>();
  const isFn = (n: TS.Node | undefined): n is TS.FunctionExpression | TS.ArrowFunction => !!n && (ts.isFunctionExpression(n) || ts.isArrowFunction(n));
  const member = (n: TS.Expression, object: string, name: string) =>
    ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === object && n.name.text === name;
  const isExports = (n: TS.Expression) => (ts.isIdentifier(n) && n.text === 'exports') || member(n, 'module', 'exports');
  // A star re-export's callback writes each key to the exports: `exports[k] = …` or
  // `Object.defineProperty(exports, k, …)`. Any other `Object.keys(x).forEach(fn)` is probed as usual.
  const writesExports = (fn: TS.FunctionExpression | TS.ArrowFunction): boolean => {
    let writes = false;
    const visit = (n: TS.Node): void => {
      if (writes) return;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isElementAccessExpression(n.left) && isExports(n.left.expression)) writes = true;
      else if (ts.isCallExpression(n) && member(n.expression, 'Object', 'defineProperty') && n.arguments.length === 3 && isExports(n.arguments[0]!)) writes = true;
      else ts.forEachChild(n, visit);
    };
    visit(fn.body);
    return writes;
  };
  for (const statement of sf.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'forEach' && call.arguments.length === 1 && isFn(call.arguments[0])
        && ts.isCallExpression(callee.expression) && member(callee.expression.expression, 'Object', 'keys') && writesExports(call.arguments[0])) {
      found.add(call.arguments[0]!);
      continue;
    }
    if (member(callee, 'Object', 'defineProperty') && call.arguments.length === 3) {
      const [target, name, descriptor] = call.arguments as unknown as [TS.Expression, TS.Expression, TS.Expression];
      const exportsObject = isExports(target);
      if (!exportsObject || !ts.isStringLiteral(name) || !ts.isObjectLiteralExpression(descriptor)) continue;
      for (const property of descriptor.properties) {
        if (!property.name || !ts.isIdentifier(property.name) || property.name.text !== 'get') continue;
        if (ts.isMethodDeclaration(property)) found.add(property);
        else if (ts.isPropertyAssignment(property) && isFn(property.initializer)) found.add(property.initializer);
      }
    }
  }
  return found;
}

function skipTrivia(text: string, i: number): number {
  for (;;) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff || c === 0xa0) i++;
    else if (c === 47 && text.charCodeAt(i + 1) === 47) {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl + 1;
    } else if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length : close + 2;
    } else return i;
  }
}

function baseName(prefix: string): string {
  const file = prefix.slice(0, -1).split(':').slice(1).join(':');
  return file.split('/').pop() || 'input.js';
}

/** The most members a read or write target names after its root name: `a.b.c.d`. */
const MAX_MEMBERS = 3;

/** Steps of the source-read scan allowed per node of the file, after its first pass. */
const SOURCE_READ_STEPS_PER_NODE = 16;

/**
 * The work the source-read scan did, in steps: scopes walked to resolve a read and names resolved. It
 * grows with the file's size; past `limit` (by default 16 steps per node of the file) the scan stops with
 * `SourceReadBound`, and the file is left without probes, as one that may read its own source.
 */
export interface SourceReadWork {
  steps: number;
  limit?: number;
}

/** The source-read scan stopped at its bound: the caller leaves the whole file without probes. */
export class SourceReadBound extends Error {
  constructor() {
    super('the source-read scan stopped at its bound');
  }
}

/**
 * The functions and classes whose source text the file reads. A read is `String(x)`,
 * `Function.prototype.toString.call(x)` (or `.apply`), `x.toString()`, an untagged template (`${x}`) or a
 * string concatenation (`"(" + x + ")"`), where `x` is a function or class expression itself
 * (`(() => {…}).toString()`, which inlines it into a page), or a name or a path of up to three members on a name
 * (`a.b`, `a.b.c`, `a["b"].c.d`). The root name is resolved through the file's scopes to the binding it
 * refers to there. A name read counts every function or class that binding is ever written with: a function
 * or class declaration, a variable initialiser, an assignment, or a named function or class expression's
 * own name. A path read counts every function or class the file assigns to that same path on that same
 * binding. A later write of anything else adds nothing, and does not stop the others counting: a read can
 * run before or after any of them. A name declared as something other than a function (a parameter, a
 * catch or loop variable, a destructured or imported name, a variable initialised with another value) is
 * a value the code passes around, and a read of it counts nothing; minified code reuses such locals for
 * every kind of value. A local that only shares the name is another binding, and what is written to the
 * function's own binding never reaches it. A read the file cannot see (another module calling `toString`
 * on an export) is not found.
 */
export function sourceReadFunctions(ts: typeof TS, sf: TS.SourceFile, work: SourceReadWork = { steps: 0 }): Set<TS.Node> {
  const K = ts.SyntaxKind;
  let nodes = 0;
  /** Counts a step of the work after the first pass, which is bounded by the file's size (see `SourceReadWork`). */
  const step = (n = 1) => {
    work.steps += n;
    if (work.steps > (work.limit ?? SOURCE_READ_STEPS_PER_NODE * nodes + 4096)) throw new SourceReadBound();
  };
  const out = new Set<TS.Node>();
  const unwrap = (n: TS.Node): TS.Node => {
    while (ts.isParenthesizedExpression(n)) n = n.expression;
    return n;
  };
  /** A read or write target: its root name, then up to `MAX_MEMBERS` members, each `.m` or `["m"]`. */
  type Path = [TS.Identifier, ...string[]];
  const member = (n: TS.Node): string | null =>
    ts.isPropertyAccessExpression(n)
      ? ts.isIdentifier(n.name)
        ? n.name.text
        : null
      : ts.isElementAccessExpression(n) && (ts.isStringLiteral(n.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(n.argumentExpression))
        ? n.argumentExpression.text
        : null;
  const target = (n: TS.Node | undefined): Path | null => {
    if (!n) return null;
    n = unwrap(n);
    const members: string[] = [];
    for (let m = member(n); m !== null && members.length < MAX_MEMBERS; m = member(n)) {
      members.unshift(m);
      n = unwrap((n as TS.PropertyAccessExpression | TS.ElementAccessExpression).expression);
    }
    return ts.isIdentifier(n) ? [n, ...members] : null;
  };
  const definition = (n: TS.Node | undefined): TS.Node | null => {
    if (!n) return null;
    n = unwrap(n);
    return ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isClassExpression(n) ? n : null;
  };
  const textual = (n: TS.Node) =>
    ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === K.PlusToken);
  /** A path's members, joined so that no two paths share a spelling. */
  const membersOf = (t: Path) => t.slice(1).join('\0');
  const spelled = (t: Path) => (t.length === 1 ? t[0].text : `${t[0].text}\0${membersOf(t)}`);

  // First pass: the reads, the functions and classes a read could name, and the scopes, each with the names
  // it declares other than by a function or class. A read can only name a function or class bound in a
  // scope between it and the nearest scope that declares its name otherwise (a parameter or a local), or
  // assigned inside that scope; a read with none is dropped without resolving scopes. In minified code,
  // where reads and functions share one-letter names, that is almost every read.
  /** A scope, and the names it declares: true for one that is also written other than with a function or class. */
  type Frame = { names: Map<string, boolean>; pos: number; end: number; up: Frame | null; fn: boolean };
  /** A function or class a read could name: the scopes its declaration binds it in (null for an assignment), and the scope it is defined from. */
  type Def = { node: TS.Node; in: Frame[] | null; from: Frame };
  const reads: [Path, Frame][] = [];
  const root: Frame = { names: new Map(), pos: sf.pos, end: sf.end, up: null, fn: true };
  let scope = root;
  const varScope = () => {
    let f = scope;
    while (!f.fn) f = f.up!;
    return f;
  };
  const defined = new Map<string, Def[]>();
  const define = (name: string, node: TS.Node, frames: Frame[] | null) => {
    const list = defined.get(name);
    const def = { node, in: frames, from: scope };
    if (list) list.push(def);
    else defined.set(name, [def]);
  };
  const read = (n: TS.Node | undefined) => {
    // A function or class read where it is written (`(() => {…}).toString()`, `${function () {…}}`).
    const literal = definition(n);
    if (literal) {
      out.add(literal);
      return;
    }
    const t = target(n);
    if (t) reads.push([t, scope]);
  };
  const bound = (name: TS.BindingName, into: Map<string, boolean>, written = true): void => {
    if (ts.isIdentifier(name)) into.set(name.text, written || into.get(name.text) === true);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bound(element.name, into);
  };
  const walk = (node: TS.Node): void => {
    nodes++;
    // Scopes: a function's (its parameters and `var`s), and a block's or a class's (`let`, `const`, a catch
    // variable, a class expression's own name).
    const kind = node.kind;
    const fn = ts.isFunctionLike(node) || kind === K.ClassStaticBlockDeclaration || kind === K.ModuleDeclaration;
    const own: Frame | null =
      fn ||
      kind === K.Block ||
      kind === K.CaseBlock ||
      kind === K.ForStatement ||
      kind === K.ForInStatement ||
      kind === K.ForOfStatement ||
      kind === K.CatchClause ||
      kind === K.ModuleBlock ||
      kind === K.ClassDeclaration ||
      kind === K.ClassExpression
        ? { names: new Map(), pos: node.pos, end: node.end, up: scope, fn }
        : null;
    switch (kind) {
      case K.CallExpression: {
        const call = node as TS.CallExpression;
        const callee = unwrap(call.expression);
        if (ts.isPropertyAccessExpression(callee)) {
          const method = callee.name.text;
          if (method === 'toString') {
            if (call.arguments.length === 0) read(callee.expression);
          } else if ((method === 'call' || method === 'apply') && ts.isPropertyAccessExpression(unwrap(callee.expression))) {
            if ((unwrap(callee.expression) as TS.PropertyAccessExpression).name.text === 'toString') read(call.arguments[0]);
          }
        } else if (ts.isIdentifier(callee) && callee.text === 'String') {
          read(call.arguments[0]);
        }
        break;
      }
      case K.TemplateExpression:
        for (const span of (node as TS.TemplateExpression).templateSpans) read(span.expression);
        break;
      case K.TaggedTemplateExpression: {
        // A tagged template hands its values to the tag as they are; only an untagged one makes text of them.
        const tagged = node as TS.TaggedTemplateExpression;
        walk(tagged.tag);
        if (ts.isTemplateExpression(tagged.template)) for (const span of tagged.template.templateSpans) walk(span.expression);
        return;
      }
      case K.BinaryExpression: {
        const b = node as TS.BinaryExpression;
        const op = b.operatorToken.kind;
        if (op === K.PlusToken) {
          if (textual(unwrap(b.left))) read(b.right);
          if (textual(unwrap(b.right))) read(b.left);
        } else if (op === K.EqualsToken) {
          const value = definition(b.right);
          const t = value && target(b.left);
          if (t) define(spelled(t), value, null);
        }
        break;
      }
      case K.FunctionDeclaration: {
        // Bound in its block, and, outside strict code, in the function around it as well.
        const name = (node as TS.FunctionDeclaration).name;
        if (name) define(name.text, node, [scope, varScope()]);
        break;
      }
      case K.ClassDeclaration: {
        const name = (node as TS.ClassDeclaration).name;
        if (name) define(name.text, node, [scope]);
        break;
      }
      case K.FunctionExpression:
      case K.ClassExpression: {
        const name = (node as TS.FunctionExpression | TS.ClassExpression).name;
        if (name) define(name.text, node, [own!]);
        break;
      }
      case K.VariableDeclarationList: {
        const list = node as TS.VariableDeclarationList;
        const into = (list.flags & ts.NodeFlags.BlockScoped) !== 0 ? scope : varScope();
        for (const d of list.declarations) {
          const value = ts.isIdentifier(d.name) ? definition(d.initializer) : null;
          bound(d.name, into.names, value === null && d.initializer !== undefined);
          if (value) define((d.name as TS.Identifier).text, value, [into]);
        }
        break;
      }
      case K.ImportClause:
      case K.NamespaceImport:
      case K.ImportSpecifier:
      case K.ImportEqualsDeclaration: {
        const name = (node as TS.ImportClause | TS.NamespaceImport | TS.ImportSpecifier | TS.ImportEqualsDeclaration).name;
        if (name) root.names.set(name.text, true);
        break;
      }
    }
    if (!own) {
      ts.forEachChild(node, walk);
      return;
    }
    if (ts.isFunctionLike(node)) for (const p of node.parameters) bound(p.name, own.names);
    if (ts.isCatchClause(node) && node.variableDeclaration) bound(node.variableDeclaration.name, own.names);
    // The variable of a `for…in` or `for…of` head is written by the loop.
    if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && ts.isVariableDeclarationList(node.initializer)) {
      const into = (node.initializer.flags & ts.NodeFlags.BlockScoped) !== 0 ? own : varScope();
      for (const d of node.initializer.declarations) bound(d.name, into.names);
    }
    const outer = scope;
    scope = own;
    ts.forEachChild(node, walk);
    scope = outer;
  };
  walk(sf);

  // Each read is resolved by walking up from its scope to the nearest scope that binds its name: one
  // declaring it otherwise, or one a declaration binds it in. Where that walk ends is kept for every scope
  // passed on the way, per name, so each scope is walked at most once per name the file reads.
  /** The names (spelled, as `defined` keys them) a declaration binds in each scope. */
  const declaredIn = new Map<Frame, Set<string>>();
  for (const [key, defs] of defined) {
    for (const d of defs) {
      for (const f of d.in ?? []) {
        const keys = declaredIn.get(f);
        if (keys) keys.add(key);
        else declaredIn.set(f, new Set([key]));
      }
    }
  }
  const declaresKey = (f: Frame, key: string) => declaredIn.get(f)?.has(key) === true;
  const locals = new Map<string, Map<Frame, Frame | null>>();
  /** The nearest scope from `at` up that binds `name` (read as `key`), or null for none. */
  const localOf = (at: Frame, name: string, key: string): Frame | null => {
    let memo = locals.get(key);
    if (!memo) locals.set(key, (memo = new Map()));
    const passed: Frame[] = [];
    let found: Frame | null = null;
    for (let f: Frame | null = at; f; f = f.up) {
      const known = memo.get(f);
      if (known !== undefined) {
        found = known;
        break;
      }
      step();
      if (f.names.has(name) || declaresKey(f, key)) {
        found = f;
        memo.set(f, f);
        break;
      }
      passed.push(f);
    }
    for (const f of passed) memo.set(f, found);
    return found;
  };
  /** Per name read, where each assignment of a function or class to it resolves: a scope, or null for none. */
  const assigned = new Map<string, Set<Frame | null>>();
  const assignedTo = (key: string, name: string, defs: Def[]): Set<Frame | null> => {
    let at = assigned.get(key);
    if (!at) {
      at = new Set();
      for (const d of defs) if (!d.in) at.add(localOf(d.from, name, key));
      assigned.set(key, at);
    }
    return at;
  };
  const candidates = reads
    .filter(([t, at]) => {
      const key = spelled(t);
      const defs = defined.get(key);
      if (!defs) return false;
      const name = t[0].text;
      const local = localOf(at, name, key);
      // A name that starts out holding something else (a parameter, or a local declared with another value)
      // is a value the code passes around, not a function's name (a member of it may still be one).
      if (t.length === 1 && local && local.names.get(name) === true && !declaresKey(local, key)) return false;
      // A declaration counts where it binds the name in the scope the read resolves to (no scope between
      // them binds it); an assignment counts where the name it assigns resolves, from where it is made, to
      // that same scope, or to no scope where the read's does not either.
      return (local !== null && declaresKey(local, key)) || assignedTo(key, name, defs).has(local);
    })
    .map(([t]) => t);
  if (candidates.length === 0) return out;

  try {
    resolveReads(scopeChecker(ts, sf));
  } catch (error) {
    if (error instanceof SourceReadBound) throw error;
    // Without scopes, every function a read could name keeps its text: a probe less, never a changed text.
    for (const key of new Set(candidates.map(spelled))) for (const def of defined.get(key) ?? []) out.add(def.node);
  }
  return out;

  function resolveReads(checker: TS.TypeChecker): void {
    // A binding: the symbol a name resolves to where it is used, or, for a name the file never declares
    // (`exports`, an implicit global), the name itself.
    type Binding = TS.Symbol | string;
    const declares = (d: TS.Declaration) =>
      d.kind === K.VariableDeclaration ||
      d.kind === K.Parameter ||
      d.kind === K.BindingElement ||
      d.kind === K.FunctionDeclaration ||
      d.kind === K.ClassDeclaration ||
      d.kind === K.FunctionExpression ||
      d.kind === K.ClassExpression ||
      d.kind === K.ImportClause ||
      d.kind === K.ImportSpecifier ||
      d.kind === K.NamespaceImport ||
      d.kind === K.ImportEqualsDeclaration ||
      d.kind === K.EnumDeclaration ||
      d.kind === K.ModuleDeclaration;
    const resolve = (id: TS.Identifier): Binding => {
      step();
      const symbol = checker.resolveName(id.text, id, ts.SymbolFlags.Value, false);
      // The checker also gives names it infers from assignments (`window.x = …`) a symbol; only a declaration
      // in the file's scopes makes a binding of its own.
      return symbol?.declarations?.some(declares) ? symbol : `free:${id.text}`;
    };

    /** The writes a binding's declarations make: the function or class written, or null for anything else. */
    const declared = (binding: Binding): (TS.Node | null)[] => {
      const list: (TS.Node | null)[] = [];
      if (typeof binding === 'string') return list;
      for (const d of binding.declarations ?? []) {
        if (!declares(d)) continue;
        if (ts.isFunctionDeclaration(d)) {
          if (d.body) list.push(d);
        } else if (ts.isClassDeclaration(d) || ts.isFunctionExpression(d) || ts.isClassExpression(d)) {
          list.push(d);
        } else if (ts.isVariableDeclaration(d)) {
          const holder = d.parent?.parent;
          if (ts.isCatchClause(d.parent) || (holder && (ts.isForInStatement(holder) || ts.isForOfStatement(holder)))) list.push(null);
          else if (d.initializer) list.push(definition(d.initializer));
        } else {
          // A parameter, a destructured or imported name: written by something other than a function here.
          list.push(null);
        }
      }
      return list;
    };

    // Resolve each read to the binding of its root name.
    // Each binding and path once: many reads of one name add what is written to it once.
    const named = new Set<Binding>();
    const membered = new Map<Binding, Set<string>>();
    const names = new Set<string>();
    const paths = new Set<string>();
    const lasts = new Set<string>();
    for (const t of candidates) {
      const binding = resolve(t[0]);
      if (t.length === 1) {
        // As in the first pass: a name declared with something other than a function counts nothing.
        if (declared(binding).includes(null)) continue;
        named.add(binding);
        names.add(t[0].text);
      } else {
        names.add(t[0].text);
        const byBinding = membered.get(binding);
        if (byBinding) byBinding.add(membersOf(t));
        else membered.set(binding, new Set([membersOf(t)]));
        paths.add(membersOf(t));
        lasts.add(t[t.length - 1] as string);
      }
    }

    // Every other write the file makes to those names and paths: the function or class it writes, or null
    // for anything else.
    const writes = new Map<Binding, (TS.Node | null)[]>();
    const memberWrites = new Map<Binding, Map<string, (TS.Node | null)[]>>();
    const note = <T>(map: Map<T, (TS.Node | null)[]>, key: T, value: TS.Node | null) => {
      const list = map.get(key);
      if (list) list.push(value);
      else map.set(key, [value]);
    };
    /** The value written where `n` is assigned: a function or class for a plain `=`, null for any other write, undefined where `n` is only read. */
    const written = (n: TS.Node): TS.Node | null | undefined => {
      let child: TS.Node = n;
      let parent = n.parent;
      let direct = true;
      while (parent) {
        if (ts.isParenthesizedExpression(parent)) {
          child = parent;
          parent = parent.parent;
          continue;
        }
        if (ts.isBinaryExpression(parent)) {
          if (parent.left !== child) return undefined;
          const op = parent.operatorToken.kind;
          if (op === K.EqualsToken) return direct ? definition(parent.right) : null;
          return op >= K.FirstAssignment && op <= K.LastAssignment ? null : undefined;
        }
        if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
          return parent.operator === K.PlusPlusToken || parent.operator === K.MinusMinusToken ? null : undefined;
        }
        if (ts.isDeleteExpression(parent)) return null;
        if ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === child) return null;
        // Inside a literal, a write only where the literal is itself assigned to (destructuring).
        if ((ts.isShorthandPropertyAssignment(parent) && parent.name === child) || (ts.isPropertyAssignment(parent) && parent.initializer === child) || ts.isSpreadAssignment(parent)) {
          child = parent.parent;
          parent = child.parent;
          direct = false;
          continue;
        }
        if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) {
          child = parent;
          parent = parent.parent;
          direct = false;
          continue;
        }
        return undefined;
      }
      return undefined;
    };
    const scan = (node: TS.Node): void => {
      if (node.kind === K.Identifier) {
        if (names.has((node as TS.Identifier).text)) {
          const value = written(node);
          if (value !== undefined) note(writes, resolve(node as TS.Identifier), value);
        }
        return;
      }
      const last = paths.size > 0 ? member(node) : null;
      if (last !== null && lasts.has(last)) {
        const t = target(node);
        if (t && t.length > 1 && names.has(t[0].text) && paths.has(membersOf(t))) {
          const value = written(node);
          if (value !== undefined) {
            const binding = resolve(t[0]);
            let byPath = memberWrites.get(binding);
            if (!byPath) memberWrites.set(binding, (byPath = new Map()));
            note(byPath, membersOf(t), value);
          }
        }
      }
      ts.forEachChild(node, scan);
    };
    scan(sf);

    const add = (list: (TS.Node | null)[] | undefined) => {
      for (const value of list ?? []) if (value) out.add(value);
    };
    for (const binding of named) {
      add(declared(binding));
      add(writes.get(binding));
    }
    for (const [binding, paths] of membered) for (const path of paths) add(memberWrites.get(binding)?.get(path));
  }
}

/** The name of the one file in a scope checker's program, by script kind: the checker reads the kind from it. */
const SCOPE_FILE: Record<number, string> = {};

/**
 * A checker over this one file, for its scopes only: no library, no other file, no type is ever asked
 * for. Binding the file sets parent links and symbols on its nodes and changes nothing else the planner
 * reads.
 */
function scopeChecker(ts: typeof TS, sf: TS.SourceFile): TS.TypeChecker {
  const kind = scriptKindOf(ts, sf.fileName);
  const name =
    SCOPE_FILE[kind] ??
    (SCOPE_FILE[kind] = `/__ps_scope${kind === ts.ScriptKind.TS ? '.ts' : kind === ts.ScriptKind.TSX ? '.tsx' : kind === ts.ScriptKind.JSX ? '.jsx' : '.js'}`);
  const fileName = sf.fileName;
  const host: TS.CompilerHost = {
    getSourceFile: (f) => (f === name ? sf : undefined),
    getDefaultLibFileName: () => '/__ps_lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (f) => f === name,
    readFile: () => undefined,
  };
  try {
    const program = ts.createProgram({ rootNames: [name], options: { noLib: true, noResolve: true, allowJs: true, types: [] }, host });
    if (program.getSourceFile(name) !== sf) throw new Error('the file was not taken as it is');
    return program.getTypeChecker();
  } finally {
    // The program renames the file it is given; the planner's own name for it stays.
    sf.fileName = fileName;
  }
}

type FnKind = 'function' | 'method' | 'accessor' | 'constructor';

interface FnFrame {
  /** Probe index, or -1 for a trivial function left without one. */
  k: number;
  arrow: boolean;
  derivedCtor: boolean;
  outer: FnFrame | null;
  /** The body reads `arguments`, or calls `eval` directly, which can. */
  usesArguments: boolean;
}

class Planner {
  readonly probes: ProbeRecord[] = [];
  readonly sites: ProbeSite[] = [];
  readonly ops: PlanOp[] = [];
  readonly skipped: SkippedFunction[] = [];
  private readonly names: string[] = [];
  private readonly derived: boolean[] = [];
  private readonly used = new Map<string, number>();
  private frame: FnFrame | null = null;
  private tokens: TokenIndex | null = null;
  /** Above 0 inside a function or class whose source text the file reads: nothing in it gets a probe. */
  private quiet = 0;
  private readonly sourceRead: Set<TS.Node>;

  private readonly ts: typeof TS;
  private readonly sf: TS.SourceFile;
  private readonly text: string;
  private readonly returnProbes: boolean;
  private readonly trivialFunctions: boolean;

  /** Functions of the CommonJS export forms Node reads as text, left as written (`exportForms`). */
  private readonly asWritten: Set<TS.Node>;

  constructor(ts: typeof TS, sf: TS.SourceFile, text: string, returnProbes: boolean, trivialFunctions: boolean, sourceRead: Set<TS.Node>) {
    this.sourceRead = sourceRead;
    this.ts = ts;
    this.sf = sf;
    this.text = text;
    this.returnProbes = returnProbes;
    this.trivialFunctions = trivialFunctions;
    this.asWritten = exportForms(ts, sf);
  }

  visit(node: TS.Node, hint?: string): void {
    const ts = this.ts;
    switch (node.kind) {
      case ts.SyntaxKind.Identifier: {
        const text = (node as TS.Identifier).text;
        if (text === 'arguments' || text === 'eval') this.noteArguments();
        return;
      }
      case ts.SyntaxKind.FunctionDeclaration: {
        const fn = node as TS.FunctionDeclaration;
        const isDefault = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
        return this.instrument(fn, fn.name?.text ?? (isDefault ? 'default' : undefined), 'function');
      }
      case ts.SyntaxKind.FunctionExpression: {
        const fn = node as TS.FunctionExpression;
        return this.instrument(fn, hint ?? fn.name?.text, 'function');
      }
      case ts.SyntaxKind.ArrowFunction:
        return this.instrument(node as TS.ArrowFunction, hint, 'function');
      case ts.SyntaxKind.MethodDeclaration: {
        const m = node as TS.MethodDeclaration;
        this.visitComputedName(m.name);
        return this.instrument(m, this.staticPrefix(m) + this.keyName(m.name), 'method');
      }
      case ts.SyntaxKind.GetAccessor:
      case ts.SyntaxKind.SetAccessor: {
        const a = node as TS.AccessorDeclaration;
        this.visitComputedName(a.name);
        const prefix = node.kind === ts.SyntaxKind.GetAccessor ? 'get ' : 'set ';
        return this.instrument(a, this.staticPrefix(a) + prefix + this.keyName(a.name), 'accessor');
      }
      case ts.SyntaxKind.Constructor:
        return this.instrument(node as TS.ConstructorDeclaration, 'constructor', 'constructor');
      case ts.SyntaxKind.ClassDeclaration:
      case ts.SyntaxKind.ClassExpression: {
        const c = node as TS.ClassLikeDeclaration;
        const heritage = c.heritageClauses ?? [];
        for (const clause of heritage) this.visit(clause);
        c.modifiers?.forEach((m) => this.visit(m));
        const isDefault = c.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
        const name = c.name?.text ?? hint ?? (isDefault ? 'default' : this.anonymous('class', c));
        this.names.push(name);
        this.derived.push(heritage.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword));
        const quiet = this.sourceRead.has(c);
        if (quiet) this.quiet++;
        for (const member of c.members) this.visit(member);
        if (quiet) this.quiet--;
        this.derived.pop();
        this.names.pop();
        return;
      }
      case ts.SyntaxKind.PropertyDeclaration: {
        const p = node as TS.PropertyDeclaration;
        this.visitComputedName(p.name);
        p.modifiers?.forEach((m) => this.visit(m));
        if (p.initializer) this.visit(p.initializer, this.keyName(p.name));
        return;
      }
      case ts.SyntaxKind.PropertyAssignment: {
        const p = node as TS.PropertyAssignment;
        this.visitComputedName(p.name);
        return this.visit(p.initializer, this.keyName(p.name));
      }
      case ts.SyntaxKind.VariableDeclaration: {
        const v = node as TS.VariableDeclaration;
        this.visit(v.name);
        if (v.initializer) this.visit(v.initializer, ts.isIdentifier(v.name) ? v.name.text : undefined);
        return;
      }
      case ts.SyntaxKind.BinaryExpression: {
        const b = node as TS.BinaryExpression;
        const op = b.operatorToken.kind;
        if (
          op === ts.SyntaxKind.EqualsToken ||
          op === ts.SyntaxKind.BarBarEqualsToken ||
          op === ts.SyntaxKind.QuestionQuestionEqualsToken ||
          op === ts.SyntaxKind.AmpersandAmpersandEqualsToken
        ) {
          this.visit(b.left);
          return this.visit(b.right, this.memberName(b.left) ?? undefined);
        }
        break;
      }
      case ts.SyntaxKind.ObjectLiteralExpression: {
        const o = node as TS.ObjectLiteralExpression;
        if (hint) this.names.push(hint);
        for (const property of o.properties) this.visit(property);
        if (hint) this.names.pop();
        return;
      }
      case ts.SyntaxKind.ExportAssignment:
        return this.visit((node as TS.ExportAssignment).expression, 'default');
      case ts.SyntaxKind.ParenthesizedExpression:
        return this.visit((node as TS.ParenthesizedExpression).expression, hint);
      case ts.SyntaxKind.ReturnStatement: {
        const r = node as TS.ReturnStatement;
        if (this.returnProbes && this.frame && this.frame.k >= 0 && r.expression) {
          const k = this.frame.k;
          this.ops.push([r.expression.getStart(this.sf), Op.ReturnOpen, k]);
          this.visit(r.expression);
          this.ops.push([r.expression.end, Op.ReturnClose, k]);
          return;
        }
        break;
      }
    }
    this.ts.forEachChild(node, (child) => this.visit(child));
  }

  private instrument(fn: TS.FunctionLikeDeclaration, hint: string | undefined, kind: FnKind): void {
    const ts = this.ts;
    const body = fn.body;
    if (!body) {
      this.ts.forEachChild(fn, (child) => this.visit(child));
      return;
    }
    const base = hint ?? this.anonymous('anon', fn);
    // Named the same whether or not the function gets a probe, so skipping one never renames another.
    let name = [...this.names, base].join('.').replace(/\.prototype(?=\.|$)/g, '');
    const seen = this.used.get(name) ?? 0;
    this.used.set(name, seen + 1);
    if (seen > 0) name += `#${seen + 1}`;

    const arrow = fn.kind === ts.SyntaxKind.ArrowFunction;
    const outer = this.frame;
    const derivedCtor = kind === 'constructor' && this.derived[this.derived.length - 1] === true;
    // An asm.js module (`"use asm"`) is left as it is, with the functions inside it: any code added there
    // makes the engine drop its asm.js compilation.
    // A function of a CommonJS export form is left as it is too, with the functions inside it: Node finds
    // the names an ES module may import from the file by reading those forms as text.
    const exportForm = this.asWritten.has(fn);
    const asm = exportForm || (ts.isBlock(body) && body.statements.some((st) => isDirective(ts, st) && ((st as TS.ExpressionStatement).expression as TS.StringLiteral).text === 'use asm'));
    const sourceRead = this.sourceRead.has(fn);
    // A function that destructures a parameter passes `arguments`, the values as passed. One that binds a
    // name `arguments` of its own has none to pass, and is left without a probe rather than given one that
    // cannot see the argument: a rule aimed at it then finds no probe, and says so. An arrow is wrapped.
    const opaque = this.opaqueParameters(fn);
    const ownArguments = !arrow && opaque && this.shadowsArguments(fn);
    // A React Server Function: one whose body opens with `'use server'`/`'use cache'`, or a top-level
    // function of a file that does. Its probe passes no `this`, and it gets none where the probe would need
    // `arguments` or an arrow wrapper (which would also export a function that is not async).
    const server = (ts.isBlock(body) && serverPrologue(ts, body.statements)) || (outer === null && serverPrologue(ts, this.sf.statements));
    const serverSkip = server && (opaque || /\b(?:arguments|eval)\b/.test(this.text.slice(body.pos, body.end)));
    const wrap = arrow && opaque ? this.arrowWrap(fn) : undefined;
    const asyncRest = wrap !== undefined && wrap.async && wrap.rest;
    const asyncTypes = wrap !== undefined && wrap.async && fn.parameters.some((p) => p.type !== undefined || p.questionToken !== undefined);
    const trivial = asm || sourceRead || this.quiet > 0 || ownArguments || serverSkip || asyncRest || asyncTypes || (!this.trivialFunctions && this.isTrivial(fn));
    const k = trivial ? -1 : this.probes.length;
    const frame: FnFrame = { k, arrow, derivedCtor, outer, usesArguments: false };

    this.frame = frame;
    this.names.push(base);
    if (trivial) {
      this.skipped.push({ name, reason: exportForm ? 'export-form' : asm ? 'asm' : sourceRead || this.quiet > 0 ? 'source-read' : ownArguments ? 'own-arguments' : serverSkip ? 'server-function' : asyncRest ? 'async-rest' : asyncTypes ? 'async-types' : 'trivial' });
      // The functions inside one whose text is read are part of that text: they are named, so the names
      // after them stay the same, but get no probe either.
      if (sourceRead) this.quiet++;
      if (!asm) ts.forEachChild(fn, (child) => this.visit(child));
      if (sourceRead) this.quiet--;
    } else {
      const start = this.functionStart(fn);
      this.probes.push({
        name,
        fingerprint: this.fingerprint(fn, start),
        start,
        end: fn.end,
        line: this.sf.getLineAndCharacterOfPosition(start).line + 1,
        endLine: this.sf.getLineAndCharacterOfPosition(Math.max(start, fn.end - 1)).line + 1,
      });
      const generator = (fn as { asteriskToken?: TS.AsteriskToken }).asteriskToken !== undefined;
      const site: ProbeSite = {
        args: null,
        noThis: arrow || derivedCtor || server,
        lead: this.needsSemicolon(fn),
        params: this.parameterList(fn),
        canReturn: !generator && kind !== 'constructor',
        constructible: kind === 'function' && !arrow && !generator && !isAsyncFunction(ts, fn),
      };
      if (wrap) site.wrap = wrap;
      this.sites.push(site);
      // Around the arrow, so the wrapper stands where it stood; around an async arrow's parameters.
      if (wrap) this.ops.push([wrap.async ? fn.parameters.pos : fn.getStart(this.sf), Op.WrapOpen, k]);
      if (ts.isBlock(body)) {
        this.ops.push([this.bodyStart(body), Op.Entry, k]);
        for (const parameter of fn.parameters) this.visit(parameter);
        this.visit(body);
      } else {
        // A concise arrow body becomes a block. Brackets keep the expression's precedence and an object
        // literal body stays an expression; nothing is added after the expression on its own line.
        this.ops.push([body.getStart(this.sf), Op.ConciseOpen, k]);
        for (const parameter of fn.parameters) this.visit(parameter);
        this.visit(body);
        this.ops.push([body.end, Op.ConciseClose, k]);
      }
      if (wrap) this.ops.push([wrap.async ? fn.parameters.end : fn.end, Op.WrapClose, k]);
      // Decided once the body has been read: what the probe passes depends on whether it uses `arguments`.
      site.args = this.argumentsList(fn, frame);
      // Where the probe passes `arguments`, a parameter with a default holds a value `arguments` does not:
      // a patch's answer, built from `arguments`, would overwrite it.
      if (site.args === null) site.params = site.params.map((p, i) => (this.parameterInitialized(fn, i) ? 'void 0' : p));
    }
    this.names.pop();
    this.frame = outer;
  }

  /**
   * A body that is empty, or only returns an expression without calls, assignments, functions, templates
   * or reads under a computed key, in a short function with plain parameters. It cannot reach anything by
   * itself, and its caller has a probe of its own.
   */
  private isTrivial(fn: TS.FunctionLikeDeclaration): boolean {
    const ts = this.ts;
    const body = fn.body!;
    if (fn.end - fn.getStart(this.sf) > TRIVIAL_FUNCTION_LENGTH) return false;
    if (!fn.parameters.every((p) => ts.isIdentifier(p.name) && !p.initializer)) return false;
    if (fn.kind === ts.SyntaxKind.Constructor) return false;
    let expression: TS.Expression | undefined;
    if (ts.isBlock(body)) {
      if (body.statements.length === 0) return true;
      const only = body.statements[0]!;
      if (body.statements.length !== 1 || !ts.isReturnStatement(only)) return false;
      if (!only.expression) return true;
      expression = only.expression;
    } else {
      expression = body;
    }
    return this.isSimple(expression);
  }

  private isSimple(node: TS.Node): boolean {
    const ts = this.ts;
    const K = ts.SyntaxKind;
    switch (node.kind) {
      case K.Identifier:
        return (node as TS.Identifier).text !== 'arguments' && (node as TS.Identifier).text !== 'eval';
      case K.ThisKeyword:
      case K.NullKeyword:
      case K.TrueKeyword:
      case K.FalseKeyword:
      case K.NumericLiteral:
      case K.BigIntLiteral:
      case K.StringLiteral:
      case K.NoSubstitutionTemplateLiteral:
      case K.RegularExpressionLiteral:
        return true;
      case K.PropertyAccessExpression:
        return this.isSimple((node as TS.PropertyAccessExpression).expression);
      case K.ElementAccessExpression: {
        // A read under a computed key (`object[key]`) is where a prototype pollution fix usually goes, so a
        // function doing one keeps its probe. A literal key is an ordinary property read.
        const e = node as TS.ElementAccessExpression;
        return this.isSimple(e.expression) && (ts.isStringLiteral(e.argumentExpression) || ts.isNumericLiteral(e.argumentExpression));
      }
      case K.ParenthesizedExpression:
        return this.isSimple((node as TS.ParenthesizedExpression).expression);
      case K.PrefixUnaryExpression: {
        const u = node as TS.PrefixUnaryExpression;
        return u.operator !== K.PlusPlusToken && u.operator !== K.MinusMinusToken && this.isSimple(u.operand);
      }
      case K.TypeOfExpression:
        return this.isSimple((node as TS.TypeOfExpression).expression);
      case K.VoidExpression:
        return this.isSimple((node as TS.VoidExpression).expression);
      case K.ConditionalExpression: {
        const c = node as TS.ConditionalExpression;
        return this.isSimple(c.condition) && this.isSimple(c.whenTrue) && this.isSimple(c.whenFalse);
      }
      case K.BinaryExpression: {
        const b = node as TS.BinaryExpression;
        const op = b.operatorToken.kind;
        if (op >= K.FirstAssignment && op <= K.LastAssignment) return false;
        if (op === K.CommaToken || op === K.InKeyword || op === K.InstanceOfKeyword) return false;
        return this.isSimple(b.left) && this.isSimple(b.right);
      }
      default:
        return false;
    }
  }

  /** From the function's own first token: `export` and `default` belong to the module, not the function. */
  private functionStart(fn: TS.Node): number {
    let start = fn.getStart(this.sf);
    for (const modifier of (fn as { modifiers?: TS.NodeArray<TS.ModifierLike> }).modifiers ?? []) {
      if (modifier.kind === this.ts.SyntaxKind.ExportKeyword || modifier.kind === this.ts.SyntaxKind.DefaultKeyword) start = modifier.end;
    }
    return skipTrivia(this.text, start);
  }

  /** Just inside the opening brace, after any directive prologue so `'use strict'` keeps its meaning. */
  private bodyStart(body: TS.Block): number {
    let pos = body.getStart(this.sf) + 1;
    for (const statement of body.statements) {
      if (!isDirective(this.ts, statement)) break;
      pos = statement.end;
    }
    return pos;
  }

  private needsSemicolon(fn: TS.FunctionLikeDeclaration): boolean {
    const body = fn.body;
    if (!body || !this.ts.isBlock(body)) return false;
    let last: TS.Statement | null = null;
    for (const statement of body.statements) {
      if (!isDirective(this.ts, statement)) break;
      last = statement;
    }
    return last !== null && this.text.charCodeAt(last.end - 1) !== 59; /* ; */
  }

  /**
   * What the probe passes as the call's arguments: the parameter list, wherever that sees what the caller
   * passed — a rest parameter is spread back out, and a parameter with a default passes the value the
   * function will use. Only a function that reads `arguments` itself (or calls `eval`, which can), or that
   * destructures a parameter, passes `arguments` — the runtime only reads it. Naming `arguments` elsewhere
   * would make the engine create it on every call, dormant or not. Arrow functions, and functions that
   * bind a name `arguments` of their own, always pass the parameter list. An arrow passes a destructured
   * parameter as its wrapper took it (`__psa<i>`); a function that binds `arguments` and destructures a
   * parameter gets no probe (see `instrument`).
   */
  private argumentsList(fn: TS.FunctionLikeDeclaration, frame: FnFrame): string[] | null {
    const ts = this.ts;
    const parameters = this.passedParameters(fn);
    if (!frame.arrow && !this.shadowsArguments(fn) && (frame.usesArguments || this.opaqueParameters(fn))) return null;
    return parameters.map((p, i) => {
      const rest = p.dotDotDotToken ? '...' : '';
      if (!ts.isIdentifier(p.name) || !IDENTIFIER.test(p.name.text)) return frame.arrow ? `${rest}__psa${i}` : 'void 0';
      return rest + p.name.text;
    });
  }

  /** The parameters a call passes: a TypeScript `this` parameter only types `this`. */
  private passedParameters(fn: TS.FunctionLikeDeclaration): TS.ParameterDeclaration[] {
    const ts = this.ts;
    return fn.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'));
  }

  /** Whether a parameter cannot be passed by its name: destructured (or a name the probe cannot write). */
  private opaqueParameters(fn: TS.FunctionLikeDeclaration): boolean {
    const ts = this.ts;
    return this.passedParameters(fn).some((p) => !ts.isIdentifier(p.name) || !IDENTIFIER.test(p.name.text));
  }

  /** The wrapper of an arrow that destructures a parameter: as many parameters, and the same `length`. */
  private arrowWrap(fn: TS.FunctionLikeDeclaration): ArrowWrap {
    const parameters = this.passedParameters(fn);
    let length = parameters.findIndex((p) => p.initializer !== undefined || p.dotDotDotToken !== undefined);
    if (length === -1) length = parameters.length;
    return { params: parameters.length, length, rest: parameters[parameters.length - 1]?.dotDotDotToken !== undefined, async: isAsyncFunction(this.ts, fn) };
  }

  /** The parameters by name, for a patch's new values: `void 0` for one that cannot be assigned. */
  private parameterList(fn: TS.FunctionLikeDeclaration): string[] {
    const ts = this.ts;
    const out: string[] = [];
    for (const p of fn.parameters) {
      if (ts.isIdentifier(p.name) && p.name.text === 'this') continue;
      if (out.length === MAX_SITE_PARAMS) break;
      const named = ts.isIdentifier(p.name) && IDENTIFIER.test(p.name.text) && p.name.text !== 'arguments' && p.name.text !== 'eval';
      out.push(!named ? 'void 0' : (p.dotDotDotToken ? '...' : '') + (p.name as TS.Identifier).text);
    }
    return out;
  }

  private parameterInitialized(fn: TS.FunctionLikeDeclaration, i: number): boolean {
    const ts = this.ts;
    const parameters = fn.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'));
    return parameters[i]?.initializer !== undefined;
  }

  private shadowsArguments(fn: TS.FunctionLikeDeclaration): boolean {
    const ts = this.ts;
    if (fn.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === 'arguments')) return true;
    const body = fn.body;
    if (!body || !ts.isBlock(body)) return false;
    return body.statements.some((s) => {
      if (ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.BlockScoped) !== 0) {
        return s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'arguments');
      }
      return (ts.isClassDeclaration(s) || ts.isFunctionDeclaration(s)) && s.name?.text === 'arguments';
    });
  }

  /** `arguments` belongs to the nearest enclosing function that is not an arrow. */
  private noteArguments(): void {
    let frame = this.frame;
    while (frame?.arrow) frame = frame.outer;
    if (frame) frame.usesArguments = true;
  }

  private staticPrefix(node: TS.ClassElement | TS.ObjectLiteralElement): string {
    const modifiers = (node as { modifiers?: TS.NodeArray<TS.ModifierLike> }).modifiers;
    return modifiers?.some((m) => m.kind === this.ts.SyntaxKind.StaticKeyword) ? 'static ' : '';
  }

  private visitComputedName(name: TS.PropertyName): void {
    if (this.ts.isComputedPropertyName(name)) this.visit(name.expression);
  }

  private keyName(name: TS.PropertyName): string {
    const ts = this.ts;
    if (ts.isIdentifier(name)) return name.text;
    if (ts.isPrivateIdentifier(name)) return name.text;
    if (ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
    if (ts.isComputedPropertyName(name)) {
      const e = name.expression;
      if (ts.isStringLiteral(e) || ts.isNumericLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
      // A key held in a variable or a well-known symbol (`[CHECKPATH]`, `[Symbol.iterator]`) keeps its source text.
      const dotted = (n: TS.Expression): string | null => {
        if (ts.isIdentifier(n)) return n.text;
        if (!ts.isPropertyAccessExpression(n) || !ts.isIdentifier(n.name)) return null;
        const left = dotted(n.expression);
        return left === null ? null : `${left}.${n.name.text}`;
      };
      const text = dotted(e);
      return text ? `[${text}]` : '[computed]';
    }
    return '[key]';
  }

  private memberName(node: TS.Expression): string | null {
    const ts = this.ts;
    if (ts.isIdentifier(node)) return node.text;
    if (node.kind === ts.SyntaxKind.ThisKeyword) return 'this';
    if (ts.isParenthesizedExpression(node)) return this.memberName(node.expression);
    if (ts.isPropertyAccessExpression(node)) {
      const object = this.memberName(node.expression);
      return object === null ? null : `${object}.${node.name.text}`;
    }
    if (ts.isElementAccessExpression(node)) {
      const object = this.memberName(node.expression);
      const arg = node.argumentExpression;
      if (object !== null && (ts.isStringLiteral(arg) || ts.isNumericLiteral(arg))) return `${object}[${arg.text}]`;
    }
    return null;
  }

  private anonymous(label: string, node: TS.Node): string {
    const { line, character } = this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf));
    return `${label}@${line + 1}:${character}`;
  }

  private fingerprint(fn: TS.Node, start: number): string {
    this.tokens ??= tokenIndex(this.ts, this.text, regexStarts(this.ts, this.sf));
    return fingerprintOf(this.tokens, start, fn.end);
  }
}

interface TokenIndex {
  starts: number[];
  norm: string[];
}

/**
 * The file as a list of normalised tokens, for fingerprints. Comments, whitespace and semicolons are
 * dropped, identifiers other than property names become `$`, and string literals are compared by value.
 * So the same function fingerprints the same in a package's CommonJS and ESM builds, and after a
 * minifier renames its local variables. It does not survive rewrites of the code itself.
 */
function tokenIndex(ts: typeof TS, text: string, regexes: Set<number> | null): TokenIndex {
  const K = ts.SyntaxKind;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const starts: number[] = [];
  const norm: string[] = [];
  const braces: boolean[] = []; // true: the brace closes a template substitution
  let prev: TS.SyntaxKind | undefined;
  for (let guard = 0; guard < text.length + 2; guard++) {
    let kind = scanner.scan();
    if (kind === K.EndOfFileToken) break;
    const slash = kind === K.SlashToken || kind === K.SlashEqualsToken;
    if (slash && (regexes ? regexes.has(scanner.getTokenStart()) : regexMayFollow(ts, prev))) {
      kind = scanner.reScanSlashToken();
    } else if (kind === K.CloseBraceToken) {
      if (braces.pop() === true) kind = scanner.reScanTemplateToken(false);
    } else if (kind === K.OpenBraceToken) {
      braces.push(false);
    }
    if (kind === K.TemplateHead || kind === K.TemplateMiddle) braces.push(true);
    starts.push(scanner.getTokenStart());
    norm.push(normaliseToken(ts, scanner, kind, prev));
    prev = kind;
  }
  return { starts, norm };
}

/**
 * Where the parser found regular expression literals. A slash can start a regex or divide, and only the
 * grammar knows which (`if (ok) /x/.test(s)` against `(a) / b`), so a parsed file takes the parser's word.
 */
function regexStarts(ts: typeof TS, sf: TS.SourceFile): Set<number> {
  const out = new Set<number>();
  const visit = (node: TS.Node): void => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) out.add(node.getStart(sf));
    else ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** The guess for text that does not parse on its own, such as a method copied out of its class. */
function regexMayFollow(ts: typeof TS, prev: TS.SyntaxKind | undefined): boolean {
  const K = ts.SyntaxKind;
  if (prev === undefined) return true;
  if (prev === K.Identifier || prev === K.PrivateIdentifier || prev === K.NumericLiteral || prev === K.BigIntLiteral
    || prev === K.StringLiteral || prev === K.CloseParenToken || prev === K.CloseBracketToken
    || prev === K.CloseBraceToken || prev === K.ThisKeyword || prev === K.SuperKeyword
    || prev === K.NoSubstitutionTemplateLiteral || prev === K.TemplateTail || prev === K.RegularExpressionLiteral
    || prev === K.PlusPlusToken || prev === K.MinusMinusToken || prev === K.TrueKeyword || prev === K.FalseKeyword
    || prev === K.NullKeyword) {
    return false;
  }
  return true;
}

function normaliseToken(ts: typeof TS, scanner: TS.Scanner, kind: TS.SyntaxKind, prev: TS.SyntaxKind | undefined): string {
  const K = ts.SyntaxKind;
  switch (kind) {
    case K.Identifier:
      return prev === K.DotToken || prev === K.QuestionDotToken ? scanner.getTokenText() : '$';
    case K.SemicolonToken:
      return '';
    case K.StringLiteral:
    case K.NoSubstitutionTemplateLiteral:
    case K.TemplateHead:
    case K.TemplateMiddle:
    case K.TemplateTail:
      return kind + JSON.stringify(scanner.getTokenValue());
    case K.NumericLiteral:
      return String(Number(scanner.getTokenValue()));
    default:
      return scanner.getTokenText();
  }
}

function fingerprintOf(tokens: TokenIndex, start: number, end: number): string {
  const { starts, norm } = tokens;
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! < start) lo = mid + 1;
    else hi = mid;
  }
  // One string hashed once: the same digest as updating per token, without a call per token.
  let text = '';
  for (let i = lo; i < starts.length && starts[i]! < end; i++) {
    if (norm[i] !== '') text += norm[i]! + '\u0001';
  }
  return createHash('sha256').update(text).digest('hex').slice(0, FINGERPRINT_LENGTH);
}

/** Fingerprint a standalone function source, the way a rule author computes one for a target. */
export function fingerprintSource(source: string): string | null {
  const ts = compiler();
  if (!ts) return null;
  const sf = ts.createSourceFile('fingerprint.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const parsed = (sf as TS.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length === 0;
  return fingerprintOf(tokenIndex(ts, source, parsed ? regexStarts(ts, sf) : null), 0, source.length);
}

// ---- source maps ----

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function vlq(value: number): string {
  let v = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += VLQ_CHARS[digit];
  } while (v > 0);
  return out;
}

/**
 * A map from the transformed file back to the original. Insertions never contain a newline, so lines
 * correspond one to one; within a line there is a segment at every word start and at every insertion, so
 * a stack frame resolves to the original column.
 */
function sourceMapFor(source: string, edits: Edit[], sourceName: string): RawSourceMap {
  const lines: string[] = [];
  let segments: string[] = [];
  let lastGenCol = 0;
  let lastOrigLine = 0;
  let lastOrigCol = 0;
  let line = 0;
  let lineStart = 0;
  let shift = 0;
  let prevGen = -1;
  const emit = (genCol: number, origCol: number) => {
    if (genCol === prevGen) return;
    prevGen = genCol;
    segments.push(vlq(genCol - lastGenCol) + 'A' + vlq(line - lastOrigLine) + vlq(origCol - lastOrigCol));
    lastGenCol = genCol;
    lastOrigLine = line;
    lastOrigCol = origCol;
  };
  // The next line break at or after `lineStart`, found once per line rather than once per word: on a
  // minified file of one long line, searching again for every word would be quadratic.
  let nextBreak = source.indexOf('\n', lineStart);
  const advanceTo = (pos: number) => {
    while (nextBreak !== -1 && nextBreak < pos) {
      lines.push(segments.join(','));
      segments = [];
      line++;
      lineStart = nextBreak + 1;
      shift = 0;
      lastGenCol = 0;
      prevGen = -1;
      nextBreak = source.indexOf('\n', lineStart);
    }
  };
  const words = /[\w$]+/g;
  let e = 0;
  let match = words.exec(source);
  while (e < edits.length || match) {
    const editPos = e < edits.length ? edits[e]!.pos : Infinity;
    const wordPos = match ? match.index : Infinity;
    if (editPos <= wordPos) {
      advanceTo(editPos);
      emit(editPos - lineStart + shift, editPos - lineStart);
      shift += edits[e]!.text.length;
      e++;
    } else {
      advanceTo(wordPos);
      emit(wordPos - lineStart + shift, wordPos - lineStart);
      match = words.exec(source);
    }
  }
  advanceTo(source.length + 1);
  lines.push(segments.join(','));
  return { version: 3, sources: [sourceName], names: [], mappings: lines.join(';') };
}

function isAsyncFunction(ts: typeof TS, fn: TS.FunctionLikeDeclaration): boolean {
  return ts.canHaveModifiers(fn) ? (ts.getModifiers(fn) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) : false;
}
