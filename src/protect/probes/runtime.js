// The dormant-probe runtime: turns probes on and off by rule data, and runs their checks.
//
// Instrumented code (see `src/probes/transform.ts`) reads one global per function, `$ps<key><k>`, where
// `key` identifies the file and `k` the function in it:
//   - every function starts with a check that calls `$ps….p(site, this, …args)` once the global is a
//     function, and takes what it answers: nothing, new parameter values, or a value to return (a patch);
//   - with return probes compiled in, `return x` passes `x` through `$ps….r(x, this)`;
//   - every module registers itself with `__patchstack_probes.r(key, count, prefix, flags[, names, fingerprints])`.
// This file upgrades that registry in place. Turning a probe on writes a function into its global and
// nothing else, so no module is reloaded and the application keeps running; turning it off writes 0 back.
//
// Edge-safe by construction: no static imports of Node modules, no network, and no code generation — a
// rule supplies data that selects one of the checks in `checks.js`, never code. On Node the runtime can
// read a build's probe map from disk to learn the names of its probes. Loading this module twice (a
// bundled copy and a Node copy, or the ESM and CommonJS builds) installs the runtime once; every copy then
// works on the same registry and the same rules.
import { currentRegistry, ensureRegistry, FLAG_PREFIX } from './stub.js';
import { CHECK_LIMITS, compileCheck, isProxyValue, MAX_STATE_KEYS, MIN_FROM_REQUEST_LENGTH, UNRESOLVED } from './checks.js';
import { compilePatch, PatchFailure } from './patch.js';
import { checkCostVaries, PROBE_RULE_LIMITS, probeFileMatches, probeRuleWarnings, validateProbeRules } from './rules.js';
import { parseVersion, satisfies } from './semver.js';
import { probesSwitchedOffByEnvironment } from './switch.js';

export const PROBE_RUNTIME_VERSION = 2;

export const PROBE_BLOCKED_CODE = 'PATCHSTACK_PROBE_BLOCKED';

// What `fromRequest` without coordinates compares with: every value of the query string and the body.
const DEFAULT_INPUT_COORDINATES = Object.freeze(['query', 'body']);
/**
 * CPU a rule that does not enforce may use: per request (ms), after which the rest of that request's calls
 * are not checked by it (inconclusive), and per second (ms), after which it pauses for `RULE_PAUSE_MS` and
 * says so. A rule in block mode is never capped or paused: costly input must not switch it off.
 */
const RULE_CPU_PER_REQUEST_MS = 20;
const RULE_CPU_PER_SECOND_MS = 100;
const RULE_PAUSE_MS = 60_000;

/** Milliseconds, as finely as the runtime measures them (a frozen clock on some edge runtimes). */
function clock() {
  try {
    return globalThis.performance?.now?.() ?? Date.now();
  } catch {
    return Date.now();
  }
}
// Bounds on the request values one `fromRequest` reads: how many (above what the common parsers accept,
// 1000 parameters), how many characters in all, how long each, how deep in a body. Past the first two the
// check is inconclusive, and reported as such.
const MAX_INPUT_VALUES = 8192;
const MAX_INPUT_TOTAL = 1024 * 1024;
const MAX_INPUT_LENGTH = 4096;
const MAX_INPUT_DEPTH = 8;

/**
 * The string values, and the field names, found at `coordinates` through `read(coordinate)` (the request's own resolver, which
 * answers with a list of values, or null where it cannot), walked as data: own enumerable properties of
 * plain objects and arrays only. `UNRESOLVED` when no coordinate could be read.
 */
function readRequestInputs(read, coordinates) {
  // exact: every value and field name; contained: the strings that may sit inside a longer value.
  const exact = new Set();
  const contained = [];
  let any = false;
  let complete = true;
  let total = 0;
  const full = () => exact.size >= MAX_INPUT_VALUES || total >= MAX_INPUT_TOTAL;
  const walk = (value, depth) => {
    if (full() || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (value === '' || value.length > MAX_INPUT_LENGTH) return;
      total += value.length;
      exact.add(value);
      if (value.length >= MIN_FROM_REQUEST_LENGTH) contained.push(value);
      return;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      exact.add(String(value));
      return;
    }
    if (typeof value !== 'object' || depth >= MAX_INPUT_DEPTH || isProxyValue(value)) return;
    const proto = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return;
    // `for…in` rather than `Object.keys`: no list of every key of a large body is made, and the walk
    // stops at the bound. Each name read counts towards it, as each value does.
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      // A field's name is an input too (an operator key such as `$ne` in a parsed body), matched whole.
      if (!Array.isArray(value) && key.length <= MAX_INPUT_LENGTH) {
        exact.add(key);
        total += key.length;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value')) walk(descriptor.value, depth + 1);
      if (full()) return;
    }
  };
  for (const coordinate of coordinates) {
    let values;
    try {
      values = read(coordinate);
    } catch {
      values = null;
    }
    if (!Array.isArray(values)) {
      complete = false;
      continue;
    }
    any = true;
    for (const value of values) {
      try {
        walk(value, 0);
      } catch {
        // A value that cannot be walked adds nothing.
      }
    }
  }
  // More inputs than are kept: one left out might have matched.
  if (full()) complete = false;
  return any ? { exact, contained, complete } : UNRESOLVED;
}

/** The inputs outside any request: none, and that is all of them. */
const NO_REQUEST_INPUTS = Object.freeze({ exact: new Set(), contained: Object.freeze([]), complete: true });

/** File name of the probe map a build writes next to its output. */
export const PROBE_MAP_FILE = 'patchstack-probes.json';

const KEY_LENGTH = 10;
const FINGERPRINT_LENGTH = 8;
/** Directories searched upwards from a chunk for its probe map. */
const PROBE_MAP_SEARCH_DEPTH = 6;
const PROBE_MAP_MAX_BYTES = 64 * 1024 * 1024;

/**
 * What a blocking probe throws. Express, Koa, Fastify and most frameworks turn `status`/`statusCode` into
 * the response status, so a blocked call becomes a 403 rather than a 500. Inside an async function it is a
 * rejection; inside a generator it is thrown from the first `next()`.
 *
 * Its message, its stack and every enumerable field are safe to show a client: frameworks that honour
 * `expose` send them, and development error pages print the stack. So the stack holds the message only,
 * with no frames: a frame would name the dependency and the absolute path it was installed at. The rule
 * and the probe are kept in non-enumerable fields, for the application's own logs.
 */
export class ProbeBlockedError extends Error {
  constructor(ruleId, probe) {
    super('Blocked by Patchstack');
    this.name = 'ProbeBlockedError';
    Object.defineProperty(this, 'stack', { value: 'ProbeBlockedError: Blocked by Patchstack', writable: true, configurable: true, enumerable: false });
    this.code = PROBE_BLOCKED_CODE;
    this.status = 403;
    this.statusCode = 403;
    this.expose = true;
    Object.defineProperty(this, 'ruleId', { value: ruleId, enumerable: false, configurable: true });
    Object.defineProperty(this, 'probe', { value: probe, enumerable: false, configurable: true });
  }
}

/**
 * Node's `process`, read through `globalThis`: edge bundlers (Next.js middleware) warn on `process.<name>`
 * for names edge runtimes lack, and every use here is guarded by a check that the name is there.
 */
function nodeProcess() {
  return globalThis.process;
}

function disabledByEnvironment() {
  return probesSwitchedOffByEnvironment();
}

function defaultReport(event) {
  // Once per rule and probe: a hot function can fire thousands of times a second.
  const key = `${event.ruleId}\u0000${event.probe}\u0000${event.blocked}\u0000${event.inconclusive === true}`;
  const seen = defaultReport.seen ?? (defaultReport.seen = new Set());
  if (seen.has(key) || seen.size > 1000) return;
  seen.add(key);
  let verb = event.blocked ? 'blocked' : event.action === 'block' ? 'would block' : 'flagged';
  if (event.inconclusive) verb = 'could not finish checking';
  else if (event.action === 'patch') verb = event.patched ? 'patched' : event.patchError ? 'could not patch' : 'would patch';
  else if (event.unsafeConfiguration) verb = 'found an unsafe configuration passed to';
  else if (event.outsideRequest) verb = 'flagged (outside a request, so not blocked)';
  console.warn(`[patchstack] probe rule ${event.ruleId} ${verb} ${event.unsafeConfiguration ? '' : 'a call to '}${event.probe}`);
}

/** `node:async_hooks`, without a static import; null on a runtime without it (edge runtimes). */
function builtinAsyncHooks() {
  try {
    return typeof process !== 'undefined' && typeof nodeProcess().getBuiltinModule === 'function'
      ? nodeProcess().getBuiltinModule('node:async_hooks') ?? null
      : null;
  } catch {
    return null;
  }
}

/** Node's `AsyncLocalStorage` where the runtime offers one (Node, Workers with Node compatibility, Next.js edge). */
const ErrorType = Error;
let writable;
/** Whether `Error`'s stack settings can be set and put back (not under frozen intrinsics), asked once. */
function errorWritable() {
  if (writable === undefined) {
    const limit = Object.getOwnPropertyDescriptor(ErrorType, 'stackTraceLimit');
    const prepare = Object.getOwnPropertyDescriptor(ErrorType, 'prepareStackTrace');
    const settable = (d) => d === undefined ? Object.isExtensible(ErrorType) : d.writable === true || typeof d.set === 'function';
    writable = settable(limit) && settable(prepare);
  }
  return writable;
}
const captureStack = typeof Error.captureStackTrace === 'function' ? Error.captureStackTrace : null;
// Frames read per call level counted: the calls in between (a decoder's helpers) take their own.
const FRAMES_PER_LEVEL = 16;
const MAX_STACK_FRAMES = 4096;

/**
 * The number of running calls of the function that called the probe's hook, `below` being the runtime
 * function the hook called, counted to `atLeast`. Each frame of the same function, by file and where
 * the function starts, is one call. `undefined` where V8's structured stack is not available or the
 * frames read ran out first.
 */
function stackDepth(below, atLeast, budget) {
  if (captureStack === null || !errorWritable()) return undefined;
  const limit = Math.min(MAX_STACK_FRAMES, (atLeast + 1) * FRAMES_PER_LEVEL);
  const savedLimit = ErrorType.stackTraceLimit;
  const savedPrepare = ErrorType.prepareStackTrace;
  const holder = {};
  let frames;
  try {
    ErrorType.stackTraceLimit = limit;
    ErrorType.prepareStackTrace = (_, structured) => structured;
    captureStack(holder, below);
    frames = holder.stack;
  } catch {
    return undefined;
  } finally {
    ErrorType.stackTraceLimit = savedLimit;
    ErrorType.prepareStackTrace = savedPrepare;
  }
  // The hook, then the probed function.
  if (!Array.isArray(frames) || frames.length < 2) return undefined;
  // Capturing cost a step per frame, as reading them does.
  if (budget && (budget.left -= frames.length) < 0) return undefined;
  const keyOf = (frame) => {
    try {
      const file = frame.getFileName?.() ?? frame.getScriptNameOrSourceURL?.();
      const line = frame.getEnclosingLineNumber?.();
      const column = frame.getEnclosingColumnNumber?.();
      // The name too: code evaluated without a file name shares one.
      return typeof line === 'number' && typeof column === 'number' ? `${file}:${line}:${column}:${frame.getFunctionName?.()}` : null;
    } catch {
      return null;
    }
  };
  const own = keyOf(frames[1]);
  if (own === null) return undefined;
  let depth = 0;
  for (let i = 1; i < frames.length; i++) {
    if (budget && !(budget.left-- > 0)) return undefined;
    if (keyOf(frames[i]) === own && ++depth >= atLeast) return atLeast;
  }
  return frames.length >= limit ? undefined : depth;
}

function createRequestContext(Als = globalThis.AsyncLocalStorage ?? builtinAsyncHooks()?.AsyncLocalStorage) {
  try {
    return typeof Als === 'function' ? new Als() : null;
  } catch {
    return null;
  }
}

/**
 * Whether an error nobody catches ends the process (Node, Bun, Deno), rather than one request (Cloudflare
 * Workers, Vercel Edge), and whether unhandled rejections can be watched (`process.on`).
 */
function uncaughtIsFatal() {
  try {
    if (typeof navigator !== 'undefined' && navigator?.userAgent === 'Cloudflare-Workers') return false;
    if (typeof globalThis.EdgeRuntime === 'string') return false;
    return typeof process !== 'undefined' && typeof nodeProcess().on === 'function';
  } catch {
    return false;
  }
}

/** Node itself, not a runtime that offers Node's modules (Bun, Deno), whose `async_hooks` may only look alike. */
function isNode() {
  try {
    return typeof process !== 'undefined' && typeof nodeProcess().versions?.node === 'string'
      && nodeProcess().versions.bun === undefined && typeof globalThis.Deno === 'undefined';
  } catch {
    return false;
  }
}

/**
 * Start tracking which resource's callback is running (`async_hooks.executionAsyncResource`): a timer, a
 * socket, a promise. Only a function that tells them apart is used. Node's is trusted. Elsewhere it must
 * first show a different resource inside a timer, and inside a promise continuation there, than at the
 * top level: Bun's returns one object everywhere, and unenv's (Cloudflare Workers) a new object per call.
 * Until then, and where it never does, only the request's lifetime counts.
 */
function trackResources(state, get) {
  try {
    if (typeof get !== 'function' || state.tracking !== null) return;
    const first = get();
    if (first === null || typeof first !== 'object' || get() !== first) return;
    if (isNode()) {
      state.tracking = get;
      // Where AsyncLocalStorage needs no promise hooks (Node 24 and later), a promise continuation runs
      // with one shared resource instead of its promise: remember it, to know a continuation by it.
      Promise.resolve().then(() => {
        try {
          const inPromise = get();
          if (inPromise !== null && typeof inPromise === 'object' && !(inPromise instanceof Promise)) state.continuation = inPromise;
        } catch {
          // Continuations are then known by their promise only.
        }
      });
      return;
    }
    const timer = setTimeout(() => {
      try {
        const inTimer = get();
        Promise.resolve().then(() => {
          try {
            const inPromise = get();
            if (inTimer !== first && inPromise !== first && inPromise !== inTimer) state.tracking ??= get;
          } catch {
            // Not usable.
          }
        });
      } catch {
        // Not usable.
      }
    }, 0);
    timer?.unref?.();
  } catch {
    // Not usable.
  }
}

const BLOCKED_MESSAGE = 'This request has been blocked by Patchstack.';

/** Answer a Node response with the usual 403, unless something was already sent. */
function answerBlocked(response) {
  try {
    if (!response || response.headersSent || response.writableEnded) return;
    response.statusCode = 403;
    response.setHeader?.('content-type', 'application/json');
    response.end(JSON.stringify({ error: BLOCKED_MESSAGE, message: BLOCKED_MESSAGE }));
  } catch {
    // A response that cannot be written to is left as it is.
  }
}

/** `--unhandled-rejections`, from the command line or NODE_OPTIONS; Node's default is `throw`. */
function unhandledRejectionMode() {
  try {
    const flags = [...(nodeProcess().execArgv ?? []), ...String(process.env?.NODE_OPTIONS ?? '').split(/\s+/)];
    for (let i = flags.length - 1; i >= 0; i--) {
      const m = /^--unhandled-rejections=([a-z-]+)$/.exec(flags[i]);
      if (m) return m[1];
      if (flags[i] === '--unhandled-rejections' && /^[a-z-]+$/.test(flags[i + 1] ?? '')) return flags[i + 1];
    }
  } catch {
    // The default.
  }
  return 'throw';
}

/**
 * What Node does with an unhandled rejection when no `unhandledRejection` listener is installed. Used
 * for any other rejection that arrives while the probe guard below is listening, so that listening
 * changes nothing for them.
 */
function asNodeWould(reason) {
  const mode = unhandledRejectionMode();
  if (mode === 'none') return;
  if (mode === 'warn' || mode === 'warn-with-error-code') {
    try {
      nodeProcess().emitWarning(reason instanceof Error ? reason : String(reason), 'UnhandledPromiseRejectionWarning');
    } catch {
      // Nothing to warn with.
    }
    if (mode === 'warn-with-error-code') nodeProcess().exitCode = 1;
    return;
  }
  const error = reason instanceof Error
    ? reason
    : Object.assign(
      new Error(`This error originated either by throwing inside of an async function without a catch block, or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason "${String(reason)}".`),
      { code: 'ERR_UNHANDLED_REJECTION' },
    );
  nodeProcess().nextTick(() => {
    throw error;
  });
}

/** Node's file system and path helpers, when this runtime has them, without a static import. */
function nodeFiles() {
  try {
    if (typeof process === 'undefined' || typeof nodeProcess().getBuiltinModule !== 'function') return null;
    const fs = nodeProcess().getBuiltinModule('node:fs');
    const path = nodeProcess().getBuiltinModule('node:path');
    const url = nodeProcess().getBuiltinModule('node:url');
    return fs && path && url ? { fs, path, url } : null;
  } catch {
    return null;
  }
}

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// A file key: ten base-36 characters, after a `_` where the file's probes are patch sites that call `p`
// with no fallback (a build since that change; an older runtime refuses such a key and leaves it dormant).
const KEY = new RegExp(`^_?[0-9a-z]{${KEY_LENGTH}}$`);
const keyLength = (q) => (q.charAt(FLAG_PREFIX.length) === '_' ? KEY_LENGTH + 1 : KEY_LENGTH);
const FINGERPRINTS = /^(?:[0-9a-f]{8})*$/;

/** Install the runtime (once per global scope) and return the registry, or null if the scope refuses it. */
const arraySlice = Array.prototype.slice;

/**
 * New parameter values in the shape a site reads them back by index: as passed, except that a rest
 * parameter (`+` in the descriptor) takes everything from its place on as one array.
 */
function siteArguments(site, args) {
  const at = typeof site === 'string' ? site.indexOf('+') : -1;
  if (at === -1) return args;
  const out = arraySlice.call(args, 0, at - 1);
  while (out.length < at - 1) out.push(undefined);
  out.push(arraySlice.call(args, at - 1));
  return out;
}

export function installProbeRuntime() {
  const ps = ensureRegistry();
  if (!ps) return null;
  if (ps.full) return ps;
  const g = globalThis;
  const state = {
    // Modules by key, and by package name for rule resolution.
    modules: new Map(),
    // One sequence for module loads and the first time each rule id is applied: a patch or configuration
    // rule first applied after its package loaded may have missed objects built before it.
    sequence: 0,
    firstApplied: new Map(),
    byPackage: new Map(),
    conflicts: new Set(),
    seen: 0,
    // Names from probe maps, by key; and how many chunk locations have been searched.
    mapped: new Map(),
    located: 0,
    searchedDirs: new Set(),
    // Rule sets by owner (each protection linked to the runtime has its own), and their compiled rules.
    owners: new Map(),
    rules: [],
    compiledChecks: new Map(),
    entry: new Map(),
    exit: new Map(),
    hooks: new Map(),
    written: new Set(),
    report: defaultReport,
    onError: null,
    forceMonitor: false,
    blockOutsideRequests: false,
    context: createRequestContext(),
    tracking: null,
    continuation: null,
    fatalUncaught: uncaughtIsFatal(),
    // Node reads the mode once at start-up; a later change to NODE_OPTIONS does not alter it.
    rejectionMode: unhandledRejectionMode(),
    // Compiled rules that may block; with none, requests run without a request context at all.
    enforcing: 0,
    // Compiled rules whose checks read or keep per-request state: they need a request context too.
    requestState: 0,
    // What checks keep per `this` (`scope: "instance"`), dropped with the object.
    instances: new WeakMap(),
    // The site's own hostnames and values (`$site.…`), and the sources they came from (see site.js).
    site: { hosts: Object.freeze([]), values: Object.freeze(Object.create(null)), sources: Object.freeze([]) },
    // Whether `$request.host` may take the forwarded host: only behind a proxy the application trusts.
    trustProxy: false,
    warnedNoContext: false,
    busy: 0,
    stats: { hits: 0, violations: 0, blocked: 0, inconclusive: 0, notBlockedOutsideRequest: 0, contained: 0, unsafeConfiguration: 0, patched: 0, patchFailed: 0, paused: 0 },
    errorsReported: new Set(),
    warned: new Set(),
  };
  trackResources(state, builtinAsyncHooks()?.executionAsyncResource);
  const Blocked = ProbeBlockedError;
  const stubRegister = ps.r;

  const define = (name, value) => Object.defineProperty(ps, name, { value, writable: true, configurable: true, enumerable: false });

  const safeError = (error) => {
    try {
      state.onError?.(error);
    } catch {
      // A failing error callback must not affect loading a module or calling a function.
    }
  };

  // ---- modules ----

  const addModule = (entry) => {
    const [key, count, prefix, flags, names, fingerprints] = entry;
    if (typeof key !== 'string' || !KEY.test(key) || !Number.isSafeInteger(count) || count < 0 || typeof prefix !== 'string') return;
    const known = state.modules.get(key);
    if (known) {
      if (known.prefix !== prefix || known.count !== count) conflict(key, known.prefix, prefix);
      return;
    }
    const colon = prefix.indexOf(':');
    const pkg = colon === -1 ? prefix : prefix.slice(0, colon);
    const at = pkg.lastIndexOf('@');
    const mod = {
      key,
      count,
      prefix,
      returnProbes: (flags & 1) === 1,
      // Its probes take new parameter values and early returns (a build since patch rules).
      patchSites: key.charAt(0) === '_' || (flags & 2) === 2,
      // Its probes block and report only because the build left the package out of its patch set.
      blockOnly: (flags & 4) === 4,
      name: at > 0 ? pkg.slice(0, at) : pkg,
      version: at > 0 ? pkg.slice(at + 1) : '',
      parsedVersion: null,
      file: colon === -1 ? '' : prefix.slice(colon + 1, -1),
      names: null,
      fingerprints: null,
      byName: null,
      byFingerprint: null,
    };
    mod.parsedVersion = parseVersion(mod.version);
    mod.sequence = ++state.sequence;
    if (names !== undefined) setNames(mod, names, fingerprints);
    state.modules.set(key, mod);
    const list = state.byPackage.get(mod.name);
    if (list) list.push(mod);
    else state.byPackage.set(mod.name, [mod]);
    return mod;
  };

  /** Accept a module's names only when there is exactly one per probe: anything else would misplace rules. */
  const setNames = (mod, names, fingerprints) => {
    if (mod.names) return true;
    const ok = Array.isArray(names) && names.length === mod.count && names.every((n) => typeof n === 'string')
      && typeof fingerprints === 'string' && fingerprints.length === mod.count * FINGERPRINT_LENGTH && FINGERPRINTS.test(fingerprints);
    if (!ok) {
      safeError(new Error(`Patchstack probe names for ${mod.prefix} do not match its ${mod.count} probes; rules cannot target it.`));
      return false;
    }
    mod.names = names;
    mod.fingerprints = fingerprints;
    return true;
  };

  /** Two files that claim one key: a rule meant for one would run in the other, so neither gets probes. */
  const conflict = (key, a, b) => {
    if (state.conflicts.has(key)) return;
    state.conflicts.add(key);
    for (const table of [state.entry, state.exit]) {
      for (const q of [...table.keys()]) if (q.startsWith(FLAG_PREFIX + key)) table.delete(q);
    }
    commit();
    safeError(new Error(`Patchstack probes of ${a} and ${b} share the key ${key}; their probes stay off.`));
  };

  const syncModules = () => {
    for (; state.seen < ps.m.length; state.seen++) addModule(ps.m[state.seen]);
  };
  syncModules();

  /** Names for a module: carried inline, given in a probe map, or read from the map next to its chunk. */
  const namesOf = (mod) => {
    if (mod.names) return true;
    const mapped = state.mapped.get(mod.key);
    if (mapped && setNames(mod, mapped.names, mapped.fingerprints)) return true;
    if (state.located < ps.l.length) {
      readProbeMaps();
      const found = state.mapped.get(mod.key);
      if (found && setNames(mod, found.names, found.fingerprints)) return true;
    }
    return false;
  };

  const addProbeMap = (map) => {
    const modules = map && typeof map === 'object' && map.version === 2 && map.modules && typeof map.modules === 'object' ? map.modules : null;
    if (!modules) return false;
    for (const key of Object.keys(modules)) {
      const entry = modules[key];
      if (!KEY.test(key) || !entry || typeof entry !== 'object' || state.mapped.has(key)) continue;
      state.mapped.set(key, { names: entry.names, fingerprints: entry.fingerprints });
    }
    return true;
  };

  const readProbeMaps = () => {
    const files = nodeFiles();
    const locations = ps.l.slice(state.located);
    state.located = ps.l.length;
    if (!files) return;
    const { fs, path, url } = files;
    for (const location of locations) {
      let dir;
      try {
        dir = path.dirname(location.startsWith('file:') ? url.fileURLToPath(location) : location);
      } catch {
        continue;
      }
      for (let i = 0; i < PROBE_MAP_SEARCH_DEPTH; i++) {
        if (state.searchedDirs.has(dir)) break;
        state.searchedDirs.add(dir);
        const file = path.join(dir, PROBE_MAP_FILE);
        try {
          const stat = fs.statSync(file, { throwIfNoEntry: false });
          if (stat?.isFile() && stat.size <= PROBE_MAP_MAX_BYTES) {
            addProbeMap(JSON.parse(fs.readFileSync(file, 'utf8')));
            break;
          }
        } catch (error) {
          safeError(new Error(`Patchstack probe map ${file} could not be read: ${error?.message ?? error}`));
          break;
        }
        const up = path.dirname(dir);
        if (up === dir || path.basename(dir) === 'node_modules') break;
        dir = up;
      }
    }
  };

  const nameIndex = (mod) => {
    if (mod.byName) return;
    mod.byName = new Map();
    mod.byFingerprint = new Map();
    for (let k = 0; k < mod.count; k++) {
      mod.byName.set(mod.names[k], k);
      const fp = mod.fingerprints.slice(k * FINGERPRINT_LENGTH, (k + 1) * FINGERPRINT_LENGTH);
      const list = mod.byFingerprint.get(fp);
      if (list) list.push(k);
      else mod.byFingerprint.set(fp, [k]);
    }
  };

  const flagOf = (mod, k) => FLAG_PREFIX + mod.key + k.toString(36);

  // A probe's ID, kept once its module's names are known: a key names one file's content, so it never changes.
  const ids = new Map();
  const idOf = (q) => {
    const known = ids.get(q);
    if (known !== undefined) return known;
    const length = keyLength(q);
    const key = q.slice(FLAG_PREFIX.length, FLAG_PREFIX.length + length);
    const k = parseInt(q.slice(FLAG_PREFIX.length + length), 36);
    const mod = state.modules.get(key);
    if (!mod) return q;
    if (!mod.names) return `${mod.prefix}#${k}`;
    const id = mod.prefix + mod.names[k];
    if (ids.size < 65536) ids.set(q, id);
    return id;
  };

  // ---- flags ----

  const setFlag = (q, value) => {
    try {
      if (!hasOwn(g, q)) Object.defineProperty(g, q, { value, writable: true, configurable: true });
      else if (g[q] !== value) g[q] = value;
    } catch {
      // A global scope that refuses the write leaves this probe dormant.
    }
  };

  const hookFor = (q) => {
    let hook = state.hooks.get(q);
    if (hook) return hook;
    // A build before patch sites calls the hook itself or `a`; since then, `p` and `q` with the site's
    // descriptor, and the probe takes what they answer.
    hook = function patchstackProbe(self, ...args) {
      enter(q, args, self, null, false);
    };
    hook.a = (self, args) => {
      enter(q, args, self, null, false);
    };
    hook.p = (site, self, ...args) => enter(q, args, self, site, false);
    hook.q = (site, self, args) => enter(q, args, self, site, true);
    hook.r = (value, self) => leave(q, value, self);
    state.hooks.set(q, hook);
    return hook;
  };

  /**
   * Make every probe global match the rule tables, checking the globals themselves rather than what was
   * last written, so a refresh also repairs a global something else overwrote. Writing a global
   * deoptimises the functions that read it, so one that already holds the right value is left alone.
   */
  function commit() {
    const wanted = new Set([...state.entry.keys(), ...state.exit.keys()]);
    for (const q of wanted) setFlag(q, hookFor(q));
    for (const q of state.written) {
      if (wanted.has(q)) continue;
      setFlag(q, 0);
      state.hooks.delete(q);
    }
    state.written = wanted;
  }

  // ---- rules ----

  const compile = (rule, owner) => {
    let signature;
    try {
      signature = JSON.stringify(rule.check);
    } catch {
      signature = null;
    }
    let checked = signature === null ? null : state.compiledChecks.get(signature);
    if (!checked) {
      checked = compileCheck(rule.check);
      if (signature !== null) state.compiledChecks.set(signature, checked);
    }
    return {
      id: String(rule.id),
      ruleClass: typeof rule.class === 'string' ? rule.class : null,
      owner,
      target: rule.probe,
      action: rule.action ?? 'block',
      mode: rule.mode ?? 'monitor',
      scope: rule.scope ?? 'request',
      // `inconclusive: "block"`: a check that could not finish blocks, where the rule blocks.
      blockInconclusive: rule.inconclusive === 'block',
      // `outsideRequest: "block"`: a block also throws where no request is running (startup, a timer, a job).
      blockOutsideRequest: rule.outsideRequest === 'block',
      // CPU its checks used: this second's (`cpuWindow`, `cpuSpent`), and a pause after too much. Measured
      // only where a check's cost can grow with its input.
      costVaries: checkCostVaries(rule.check),
      cpuWindow: 0,
      cpuSpent: 0,
      pausedUntil: 0,
      phase: checked.phase,
      test: checked.test,
      usesRequest: checked.uses?.request === true,
      patch: rule.action === 'patch' ? compilePatch(rule.patch) : null,
      probes: new Set(),
      unsupported: null,
      // The rule needs probes this build did not write (patch sites, return probes): a rebuild fixes it.
      rebuild: false,
      unnamed: null,
    };
  };

  /** Probes in one module that a compiled rule targets. */
  const targetsIn = (compiled, mod) => {
    const t = compiled.target;
    if (state.conflicts.has(mod.key)) return [];
    if (t.file !== undefined && !probeFileMatches(t.file, mod.file)) return [];
    if (t.versions !== undefined && !(mod.parsedVersion && satisfies(mod.parsedVersion, t.versions))) return [];
    if (compiled.phase === 'return' && !mod.returnProbes) {
      compiled.unsupported = 'the build that instrumented this package did not compile return probes in';
      compiled.rebuild = true;
      return [];
    }
    if (compiled.patch !== null && compiled.phase === 'entry' && !mod.patchSites) {
      compiled.unsupported = mod.blockOnly
        ? 'the build gave this package block-only probes: add it to the probes\' patchSites and rebuild (on disk: probes restore, then probes instrument)'
        : 'the build that instrumented this package predates patch rules: instrument it again with this version (on disk: probes restore first)';
      compiled.rebuild = true;
      return [];
    }
    if (!namesOf(mod)) {
      compiled.unnamed = `the names of the probes in ${mod.prefix} are not available (pass the build's probe map)`;
      return [];
    }
    nameIndex(mod);
    let found;
    if (t.function !== undefined) {
      const k = mod.byName.get(t.function);
      found = k === undefined ? [] : [k];
      if (t.fingerprint !== undefined) found = found.filter((k2) => mod.fingerprints.slice(k2 * 8, k2 * 8 + 8) === t.fingerprint);
    } else {
      found = mod.byFingerprint.get(t.fingerprint) ?? [];
    }
    return found.map((k) => flagOf(mod, k));
  };

  const attach = (compiled, q) => {
    if (compiled.probes.size >= PROBE_RULE_LIMITS.maxTargetsPerRule || compiled.probes.has(q)) return;
    compiled.probes.add(q);
    const table = compiled.phase === 'return' ? state.exit : state.entry;
    const list = table.get(q);
    if (list) list.push(compiled);
    else table.set(q, [compiled]);
  };

  const resolve = (compiled, mods) => {
    for (const mod of mods) for (const q of targetsIn(compiled, mod)) attach(compiled, q);
  };

  const rebuild = () => {
    state.entry.clear();
    state.exit.clear();
    state.rules = [];
    for (const { rules } of state.owners.values()) state.rules.push(...rules);
    state.enforcing = state.rules.filter((c) => c.action === 'block' && c.mode === 'block' && !c.forceMonitor).length;
    state.requestState = state.rules.filter((c) => c.usesRequest).length;
    // Before Node 24, AsyncLocalStorage tracks every promise once it has run, which slows each await about
    // threefold: with no rule that needs to know the request, it is switched off again (`run` switches it
    // back on when one does).
    if (state.context !== null && state.enforcing === 0 && state.requestState === 0) {
      try {
        state.context.disable?.();
      } catch {
        // A context that cannot be switched off keeps running.
      }
    }
    for (const compiled of state.rules) {
      compiled.probes.clear();
      compiled.unsupported = null;
      compiled.rebuild = false;
      compiled.unnamed = null;
      resolve(compiled, state.byPackage.get(compiled.target.package) ?? []);
    }
    commit();
  };

  const reportError = (compiled, error) => {
    if (state.errorsReported.has(compiled.id)) return;
    state.errorsReported.add(compiled.id);
    safeError(new Error(`Patchstack probe rule ${compiled.id} could not be evaluated: ${error?.message ?? error}`));
  };

  // Frames this runtime made, so `resumeRequest` runs only those.
  const frames = new WeakSet();
  const currentFrame = () => {
    try {
      return state.context?.getStore() ?? null;
    } catch {
      return null;
    }
  };

  /**
   * The request's host for `$request.host`: its `Host`, or the first forwarded host where the request came
   * through a proxy the application trusts (per request, or the configured `trustProxy`, called with the
   * request's peer address). Null when it is not known.
   */
  const hostOfRequest = (source) => {
    let fields = source;
    try {
      if (typeof source === 'function') fields = source();
      if (!fields || typeof fields !== 'object') return null;
      const own = typeof fields.host === 'string' && fields.host !== '' ? fields.host : null;
      const forwarded = typeof fields.forwardedHost === 'string' ? fields.forwardedHost.split(',')[0].trim() : '';
      if (forwarded === '') return own;
      // Own fields only: a value inherited from a prototype someone changed never trusts a proxy.
      const ownField = (name) => (Object.prototype.hasOwnProperty.call(fields, name) ? fields[name] : undefined);
      let trusted = ownField('trustProxy') === true || state.trustProxy === true;
      const peer = ownField('peer');
      if (!trusted && typeof state.trustProxy === 'function' && typeof peer === 'string') trusted = state.trustProxy(peer) === true;
      return trusted ? forwarded : own;
    } catch {
      return null;
    }
  };

  // What a check reads beyond the call (see checks.js): the site's values, the current request's host and
  // what state leaves kept. Anything not known is `UNRESOLVED`, which leaves the check inconclusive.
  const checkContext = {
    variable(kind, name, self) {
      if (kind === 'site') {
        if (name === 'hosts') return state.site.hosts.length > 0 ? state.site.hosts : UNRESOLVED;
        return hasOwn(state.site.values, name) ? state.site.values[name] : UNRESOLVED;
      }
      if (kind === 'request' && name === 'host') {
        const frame = currentFrame();
        if (frame === null || !frames.has(frame)) return UNRESOLVED;
        if (frame.host === undefined) frame.host = hostOfRequest(frame.hostSource);
        return typeof frame.host === 'string' ? frame.host : UNRESOLVED;
      }
      if (kind === 'request' && (name === 'method' || name.startsWith('query.'))) {
        const frame = currentFrame();
        if (frame === null || !frames.has(frame)) return UNRESOLVED;
        if (name === 'method') return typeof frame.request?.method === 'string' ? frame.request.method.toUpperCase() : UNRESOLVED;
        if (typeof frame.inputs !== 'function') return UNRESOLVED;
        let values;
        try {
          values = frame.inputs(`get.${name.slice(6)}`);
        } catch {
          return UNRESOLVED;
        }
        // Absent is a value; a name given twice, or a nested value, is not one value.
        if (!Array.isArray(values) || values.length > 1) return UNRESOLVED;
        if (values.length === 0) return undefined;
        return typeof values[0] === 'string' ? values[0] : UNRESOLVED;
      }
      const store = checkContext.store(kind, self, false);
      return store !== null && store.has(name) ? store.get(name) : UNRESOLVED;
    },
    // How many calls of the probed function are running in this chain of calls, counting this one and
    // the async functions awaiting it, read from the stack: up to `atLeast`, then `atLeast`. Inconclusive
    // where the stack cannot be read that far. Only at a function's entry.
    callDepth(atLeast, budget) {
      return stackDepth(enter, atLeast, budget);
    },
    // The current request's input values at `coordinates` (every query and body value without), as
    // strings: read once per request and coordinates, when a check first asks, and bounded.
    requestInputs(coordinates) {
      const frame = currentFrame();
      // Outside any request (startup, a timer of no request), where requests are tracked: no value came
      // from one. Without request tracking it is not known.
      if (frame === null && state.context !== null && state.requestState) return NO_REQUEST_INPUTS;
      if (frame === null || !frames.has(frame) || typeof frame.inputs !== 'function') return UNRESOLVED;
      const list = coordinates ?? DEFAULT_INPUT_COORDINATES;
      const key = list.join('\u0000');
      frame.inputCache ??= new Map();
      let found = frame.inputCache.get(key);
      if (found === undefined) {
        found = readRequestInputs(frame.inputs, list);
        if (frame.inputCache.size < MAX_STATE_KEYS) frame.inputCache.set(key, found);
      }
      return found;
    },
    store(scope, self, create = true) {
      if (scope === 'request') {
        const frame = currentFrame();
        if (frame === null || !frames.has(frame)) return null;
        if (!frame.state && create) frame.state = new Map();
        return frame.state ?? null;
      }
      if (self === null || (typeof self !== 'object' && typeof self !== 'function')) return null;
      let kept = state.instances.get(self);
      if (!kept && create) state.instances.set(self, (kept = new Map()));
      return kept ?? null;
    },
  };

  /**
   * Whether a throw here reaches the request's handler. The request must still be open, and the call must
   * run in the handler's own chain: synchronously where the request began, where the handler's caller
   * catches it; or, where the caller awaits the handler (`fetch(handler)`), also in a promise
   * continuation. A timer, a socket or stream callback, an emitter fired later, or a promise nobody may
   * await inherits the request's context but not its handler: a throw there could stop the process.
   *
   * Without a way to tell those apart, a throw is allowed only while `runInRequest` is still on the stack,
   * or where an uncaught error ends one request, not the process (Workers, Vercel Edge).
   */
  const throwReaches = (frame) => {
    if (frame === null || frame.open !== true) return false;
    // Still inside `runInRequest` itself: the throw goes straight back to its caller.
    if (frame.sync) return true;
    if (state.tracking === null || frame.entry === null) return !state.fatalUncaught;
    let resource;
    try {
      resource = state.tracking();
    } catch {
      return false;
    }
    if (resource === frame.entry) return true;
    // A throw in a promise continuation rejects that promise; the rejection guard answers it if nothing awaits it.
    if (frame.awaited !== true || !(resource instanceof Promise || (state.continuation !== null && resource === state.continuation))) return false;
    // A request whose router does not await its handlers (Express 4's, through a guard's middleware in the
    // server seam's request) relies on that guard alone. Node also calls the application's own `unhandledRejection` listeners, which may end the
    // process, and `--unhandled-rejections=strict` raises before any listener: there it only reports.
    return frame.contained !== true || rejectionsContainable();
  };
  const rejectionsContainable = () => {
    try {
      if (!state.fatalUncaught) return true;
      // Strict mode raises the rejection as an uncaught exception before any rejection listener runs.
      if (state.rejectionMode === 'strict') return nodeProcess().listeners('uncaughtException').every((listener) => listener === onUncaught);
      return nodeProcess().listeners('unhandledRejection').every((listener) => listener === onRejection);
    } catch {
      return false;
    }
  };

  // A block is meant to end one call, never the process. Two ways it could get further are watched from
  // each block until that turn of the event loop is over:
  //   - a rejected promise nobody handles: inside an async function a route handler starts (Express 4
  //     ignores the promise), or an async listener;
  //   - a synchronous throw nothing catches: a `scope: "caller"` rule on a target whose caller does not
  //     catch after all (Fastify's router, an `upgrade` or socket listener), or any block where no seam
  //     sits between the target and the event loop.
  // A listener answers a blocked request's error with the 403, reports what it contained, and keeps it
  // from ending the process. Any other error meanwhile is left to the application's own listeners, or
  // treated as Node would treat it without these.
  const blockedResponses = new WeakMap();
  const watching = { holds: 0, listening: false };
  const containedRules = new Set();
  const isBlocked = (error) => error instanceof Blocked || error?.code === PROBE_BLOCKED_CODE;
  const contain = (error, how) => {
    answerBlocked(blockedResponses.get(error));
    state.stats.contained++;
    const id = typeof error?.ruleId === 'string' ? error.ruleId : '?';
    if (containedRules.has(`${how}\u0000${id}`) || containedRules.size > 1000) return;
    containedRules.add(`${how}\u0000${id}`);
    // No request was answered: what stopped was startup, a timer or a job. Said where it is always seen.
    if (!blockedResponses.has(error)) {
      try {
        console.error(`[patchstack] probe rule ${id} blocked a call outside any request (${how}); what made that call stopped there`);
      } catch {
        // Saying it is best effort.
      }
    }
    safeError(new Error(`Patchstack probe rule ${id} blocked a call whose caller did not handle the error (${how}); the error was contained and the process keeps running.`));
  };
  const onRejection = (reason) => {
    if (isBlocked(reason)) {
      // An unhandled block rejection is the expected outcome on routers that ignore a handler's promise.
      answerBlocked(blockedResponses.get(reason));
      return;
    }
    if (nodeProcess().listenerCount('unhandledRejection') > 1) return;
    asNodeWould(reason);
  };
  const stopWatching = () => {
    if (!watching.listening) return;
    nodeProcess().removeListener('unhandledRejection', onRejection);
    nodeProcess().removeListener('uncaughtException', onUncaught);
    watching.listening = false;
  };
  function onUncaught(error) {
    if (isBlocked(error)) {
      contain(error, 'uncaught exception');
      return;
    }
    if (nodeProcess().listenerCount('uncaughtException') > 1) return;
    // Nothing else listens: end the process as Node would have, with this error.
    stopWatching();
    nodeProcess().nextTick(() => {
      throw error;
    });
  }
  const guardBlock = (error, frame) => {
    if (!state.fatalUncaught) return;
    try {
      if (frame?.response) blockedResponses.set(error, frame.response);
      watching.holds++;
      if (!watching.listening) {
        // First, so the block's request is answered before the application's own listeners run.
        nodeProcess().prependListener('unhandledRejection', onRejection);
        nodeProcess().prependListener('uncaughtException', onUncaught);
        watching.listening = true;
      }
      const release = () => {
        if (--watching.holds > 0) return;
        stopWatching();
      };
      // Read off globalThis: edge runtimes that do not list setImmediate refuse it as a free identifier.
      const immediate = globalThis.setImmediate;
      if (typeof immediate === 'function') immediate(release);
      else setTimeout(release, 0);
    } catch {
      // Without the listeners the block still stands; only an error nothing handles goes unanswered.
    }
  };

  /** Whether this event is reported, for a rule whose events only feed a throttled report. */
  const reportable = (compiled, key) => {
    if (!(compiled.reportEveryMs > 0)) return true;
    const t = compiled.now();
    const last = compiled.reported.get(key);
    if (last !== undefined && t - last < compiled.reportEveryMs) return false;
    if (compiled.reported.size >= 4096) compiled.reported.delete(compiled.reported.keys().next().value);
    compiled.reported.set(key, t);
    return true;
  };

  /**
   * A patch rule's match: the patch is worked out (never applied here) and reported. Answers what the
   * call should take, `{ compiled, result }`, or null. A patch never throws: one that cannot be worked out
   * is reported and the call runs unchanged. `free` is false once another patch rule changed this call.
   */
  const patchCall = (compiled, q, args, self, ret, site, free, inconclusive, request) => {
    const enforcing = compiled.mode === 'block' && !compiled.forceMonitor && !state.forceMonitor;
    let result = null;
    let error = null;
    if (!inconclusive && !free) error = 'another patch rule already changed this call';
    else if (!inconclusive) {
      try {
        result = compiled.patch.run({ args, self, ret, site, budget: { left: CHECK_LIMITS.budget } });
      } catch (e) {
        error = e instanceof PatchFailure ? e.message : 'the patch could not be worked out';
      }
    }
    const patched = enforcing && result !== null;
    if (patched) state.stats.patched++;
    else if (error !== null && free) state.stats.patchFailed++;
    if (reportable(compiled, patched ? `${q}!` : q)) {
      try {
        state.report({
          type: 'probe',
          ruleId: compiled.id,
          ...(compiled.ruleClass !== null ? { ruleClass: compiled.ruleClass } : {}),
          probe: idOf(q),
          phase: compiled.phase,
          action: 'patch',
          mode: compiled.mode,
          blocked: false,
          patched,
          ...(result !== null ? { changes: result.changes } : {}),
          ...(error !== null ? { patchError: error } : {}),
          ...(inconclusive ? { inconclusive: true } : {}),
          ...(request ? { request } : {}),
        }, compiled.owner);
      } catch {
        // Reporting never changes what the call does.
      }
    }
    return patched ? { compiled, result } : null;
  };

  /** Counts the time a rule's check took, for the request and for this second; pauses a costly monitor rule. */
  const chargeCpu = (compiled, frame, spent, now) => {
    if (!(spent > 0)) return;
    if (frame !== null && frames.has(frame)) {
      frame.cpu ??= new Map();
      if (frame.cpu.size < MAX_STATE_KEYS || frame.cpu.has(compiled.id)) frame.cpu.set(compiled.id, (frame.cpu.get(compiled.id) ?? 0) + spent);
    }
    if (now - compiled.cpuWindow >= 1000) {
      compiled.cpuWindow = now;
      compiled.cpuSpent = 0;
    }
    compiled.cpuSpent += spent;
    if (compiled.cpuSpent <= RULE_CPU_PER_SECOND_MS) return;
    compiled.pausedUntil = now + RULE_PAUSE_MS;
    compiled.cpuSpent = 0;
    safeError(new Error(`Patchstack probe rule ${compiled.id} used more than ${RULE_CPU_PER_SECOND_MS} ms of CPU in a second; its checks are paused for ${RULE_PAUSE_MS / 1000} s`));
  };

  const evaluate = (compiled, q, args, self, ret, site = null, free = true) => {
    // A rule that enforces (a block or a patch, in block mode) is never paused or capped: that would let
    // costly input switch it off.
    const enforces = compiled.mode === 'block' && (compiled.action === 'block' || compiled.action === 'patch') && !compiled.forceMonitor && !state.forceMonitor;
    // Only what can be capped is measured: the clock costs more than a cheap check.
    const timed = !enforces && compiled.costVaries;
    const started = timed ? clock() : 0;
    if (timed && compiled.pausedUntil > started) {
      state.stats.paused++;
      return;
    }
    const frame = currentFrame();
    const spentHere = timed && frame !== null && frames.has(frame) ? frame.cpu?.get(compiled.id) ?? 0 : 0;
    let verdict;
    if (spentHere > RULE_CPU_PER_REQUEST_MS) {
      // This request has had its share of this rule's checks: the rest of its calls are not checked. Not
      // for a rule that enforces, which costly calls earlier in a request must not switch off; each of its
      // checks still has its own step budget.
      verdict = undefined;
    } else {
      try {
        verdict = compiled.test(args, self, ret, { left: CHECK_LIMITS.budget, context: checkContext });
      } catch (error) {
        reportError(compiled, error);
        return;
      } finally {
        if (timed) chargeCpu(compiled, frame, clock() - started, started);
      }
    }
    if (verdict === false) return;
    const inconclusive = verdict !== true;
    const request = frame?.request ?? null;
    // A configuration rule's match is a finding about how the application is set up, not a call to stop.
    const configuration = !inconclusive && compiled.action === 'configuration';
    if (inconclusive) state.stats.inconclusive++;
    else if (configuration) state.stats.unsafeConfiguration++;
    else state.stats.violations++;
    if (compiled.patch !== null) return patchCall(compiled, q, args, self, ret, site, free, inconclusive, request);
    const enforcing = (!inconclusive || compiled.blockInconclusive) && compiled.action === 'block' && compiled.mode === 'block' && !compiled.forceMonitor && !state.forceMonitor;
    // A throw outside a request reaches no handler that turns it into a response — in an event listener or
    // a timer it ends the process — so a block only happens inside a request the protection is handling.
    // A rule with `scope: "caller"` says that its target's callers catch what it throws, inside a request;
    // where no request runs at all (startup, a timer, a job) it reports only, unless the rule says
    // `outsideRequest: "block"`. Where a throw turns out not to be caught, it is contained rather than
    // ending the process (see `guardBlock`).
    const inRequest = frame !== null && frames.has(frame);
    const callerMayThrow = compiled.scope === 'caller' && (inRequest || compiled.blockOutsideRequest);
    const outsideRequest = enforcing && !state.blockOutsideRequests && !compiled.blockOutsideRequest && !callerMayThrow && !throwReaches(frame);
    const blocked = enforcing && !outsideRequest;
    if (outsideRequest) state.stats.notBlockedOutsideRequest++;
    // A rule whose events only feed a throttled report skips building the event inside its window.
    if (reportable(compiled, blocked ? `${q}!` : q)) try {
      state.report({
        type: 'probe',
        ruleId: compiled.id,
        ...(compiled.ruleClass !== null ? { ruleClass: compiled.ruleClass } : {}),
        probe: idOf(q),
        phase: compiled.phase,
        action: compiled.action,
        mode: compiled.mode,
        blocked,
        ...(inconclusive ? { inconclusive: true } : {}),
        ...(outsideRequest ? { outsideRequest: true } : {}),
        ...(configuration ? { unsafeConfiguration: true } : {}),
        ...(request ? { request } : {}),
      }, compiled.owner);
    } catch {
      // Reporting never changes what the call does.
    }
    if (blocked) {
      state.stats.blocked++;
      const error = new Blocked(compiled.id, idOf(q));
      guardBlock(error, frame);
      // A server that catches errors itself (Next.js renders its own 500) is told, so it answers 403.
      if (frame !== null && frame.open === true && typeof frame.onBlock === 'function') {
        try {
          frame.onBlock(error);
        } catch {
          // Answering is best effort; the throw still stops the call.
        }
      }
      throw error;
    }
    return null;
  };

  /** Make a patch's writes to objects the caller holds; false (reported) where one could not be made. */
  const commitPatch = (patch) => {
    try {
      patch.result.commit();
      return true;
    } catch (error) {
      state.stats.patchFailed++;
      reportError(patch.compiled, error);
      return false;
    }
  };

  /**
   * At a function's entry: the rules' checks in order. A block throws; the first patch that applies
   * decides what the probe takes: `{ r: 1, v }` to return `v` without running the body, `{ r: 0, a }` for
   * new parameter values, or nothing. `live` is the function's own `arguments`, written too.
   */
  function enter(q, args, self, site, live) {
    const list = state.entry.get(q);
    if (list === undefined || state.busy > 0) return undefined;
    state.stats.hits++;
    state.busy++;
    let patch = null;
    try {
      for (let i = 0; i < list.length; i++) {
        const r = evaluate(list[i], q, args, self, undefined, site, patch === null);
        if (r) patch = r;
      }
    } finally {
      state.busy--;
    }
    if (patch === null || !commitPatch(patch)) return undefined;
    const { result } = patch;
    if (live && result.args !== null) {
      for (let i = 0; i < result.args.length && i < args.length; i++) if (args[i] !== result.args[i]) args[i] = result.args[i];
    }
    // The function's own callback hears the error the fixed version gives it, on a later tick as an
    // asynchronous API calls back; what the callback throws is reported, never thrown into the caller.
    if (result.callback !== null) {
      const { fn, error } = result.callback;
      const ruleId = patch.compiled.id;
      queueMicrotask(() => {
        try {
          fn(error);
        } catch (thrown) {
          safeError(new Error(`Patchstack probe rule ${ruleId} called a callback with the patched error, and the callback threw: ${String(thrown instanceof Error ? thrown.message : thrown).slice(0, 200)}`));
        }
      });
    }
    if (result.exit !== null) return { r: 1, v: result.exit.value };
    if (result.args !== null) return { r: 0, a: siteArguments(site, result.args) };
    return undefined;
  }

  function leave(q, value, self) {
    const list = state.exit.get(q);
    if (list === undefined || state.busy > 0) return value;
    state.stats.hits++;
    state.busy++;
    let patch = null;
    try {
      for (let i = 0; i < list.length; i++) {
        const r = evaluate(list[i], q, undefined, self, value, null, patch === null);
        if (r) patch = r;
      }
    } finally {
      state.busy--;
    }
    if (patch === null || !commitPatch(patch)) return value;
    return patch.result.ret !== null ? patch.result.ret.value : value;
  }

  /**
   * Why a rule has no probe yet, from the instrumented modules loaded in this process:
   * `uninstrumented`, no instrumented code of its package has loaded (not instrumented, or not loaded
   * yet); `unaffected`, the package is loaded at a version outside the rule's range; `missing`, the file
   * the rule names is loaded and has no such function; `pending`, anything that a later load can still
   * settle (a rule without a file, whose function may be in a file not loaded yet).
   */
  const whyInactive = (compiled, byPackage) => {
    const t = compiled.target;
    let loaded = false;
    let inRange = false;
    let fileLoaded = false;
    for (const mod of byPackage.get(t.package) ?? []) {
      loaded = true;
      if (t.versions !== undefined && !(mod.parsedVersion && satisfies(mod.parsedVersion, t.versions))) continue;
      inRange = true;
      if (t.file !== undefined && probeFileMatches(t.file, mod.file)) fileLoaded = true;
    }
    if (!loaded) return 'uninstrumented';
    if (!inRange) return 'unaffected';
    return fileLoaded ? 'missing' : 'pending';
  };

  function summary(owner, rejected) {
    const out = { active: [], pending: [], uninstrumented: [], unaffected: [], missing: [], rejected, unsupported: [], restart: [] };
    // The loaded modules by package, made once: each inactive rule looks up its own package's.
    let byPackage = null;
    const modulesByPackage = () => {
      if (byPackage !== null) return byPackage;
      byPackage = new Map();
      for (const mod of state.modules.values()) {
        const list = byPackage.get(mod.name);
        if (list) list.push(mod);
        else byPackage.set(mod.name, [mod]);
      }
      return byPackage;
    };
    for (const c of state.owners.get(owner)?.rules ?? []) {
      if (c.probes.size > 0) {
        out.active.push({ id: c.id, probes: [...c.probes].map(idOf) });
        // A patch or configuration rule first applied after its package loaded: what the package built
        // before (a verifier, a pool, a parsed setting) keeps its state until the process restarts.
        const first = state.firstApplied.get(c.id);
        if ((c.action === 'patch' || c.action === 'configuration') && first !== undefined
          && (modulesByPackage().get(c.target.package) ?? []).some((mod) => mod.sequence < first)) {
          out.restart.push(c.id);
        }
      }
      else if (c.unsupported) out.unsupported.push(c.rebuild ? { id: c.id, reason: c.unsupported, rebuild: true } : { id: c.id, reason: c.unsupported });
      else if (c.unnamed) out.unsupported.push({ id: c.id, reason: c.unnamed });
      else out[whyInactive(c, modulesByPackage())].push(c.id);
    }
    return out;
  }

  // ---- the registry's interface ----

  define('full', PROBE_RUNTIME_VERSION);
  // Registration keeps the stub's behaviour, then resolves the active rules against the new module, so a
  // rule whose package has not loaded yet takes effect the moment it does.
  define('r', function register(k, c, x, f, n, h) {
    const known = state.modules.get(String(k));
    if (known) {
      if (known.prefix !== x || known.count !== c) conflict(String(k), known.prefix, x);
      return;
    }
    stubRegister.call(ps, k, c, x, f, n, h);
    syncModules();
    const mod = state.modules.get(String(k));
    if (!mod || state.rules.length === 0) return;
    let changed = false;
    for (const compiled of state.rules) {
      if (compiled.target.package !== mod.name) continue;
      const before = compiled.probes.size;
      resolve(compiled, [mod]);
      changed ||= compiled.probes.size !== before;
    }
    if (changed) commit();
  });
  /**
   * Replace the probe rules of one owner (a protection; `default` for direct calls) and re-resolve. Rules
   * of every owner apply together. `forceMonitor` holds this owner's rules to reporting.
   */
  define('activate', function activate(rules, options = {}) {
    const owner = options.owner ?? 'default';
    const { accepted, rejected } = validateProbeRules(rules);
    state.errorsReported.clear();
    syncModules();
    if (disabledByEnvironment()) {
      state.owners.delete(owner);
      rebuild();
      return {
        active: [],
        pending: [],
        uninstrumented: [],
        unaffected: [],
        missing: [],
        rejected: accepted.map((r) => ({ id: String(r.id), reason: 'probes are switched off (PATCHSTACK_PROBES)' })).concat(rejected),
        unsupported: [],
      };
    }
    const compiled = [];
    for (const rule of accepted) {
      // Said once per rule and warning, not on every refresh.
      for (const warning of probeRuleWarnings(rule)) {
        const key = `${String(rule.id)}\u0000${warning}`;
        if (state.warned.has(key) || state.warned.size > 1000) continue;
        state.warned.add(key);
        safeError(new Error(`Patchstack probe rule ${String(rule.id)}: ${warning}`));
      }
      const c = compile(rule, owner);
      if (!state.firstApplied.has(c.id) && state.firstApplied.size < 4096) state.firstApplied.set(c.id, ++state.sequence);
      c.forceMonitor = options.forceMonitor === true;
      c.reportEveryMs = Number.isFinite(options.reportEveryMs) && options.reportEveryMs > 0 ? options.reportEveryMs : 0;
      c.now = typeof options.now === 'function' ? options.now : Date.now;
      c.reported = new Map();
      compiled.push(c);
    }
    if (compiled.length === 0) state.owners.delete(owner);
    else state.owners.set(owner, { rules: compiled, rejected });
    // Checks no rule uses any more are dropped, so the cache stays the size of the rule set.
    const inUse = new Set();
    for (const { rules: list } of state.owners.values()) for (const c of list) inUse.add(c.test);
    for (const [signature, checked] of state.compiledChecks) if (!inUse.has(checked.test)) state.compiledChecks.delete(signature);
    rebuild();
    if (!state.context && !state.blockOutsideRequests && !state.warnedNoContext && compiled.some((c) => c.action === 'block' && c.mode === 'block')) {
      state.warnedNoContext = true;
      safeError(new Error('This runtime has no AsyncLocalStorage, so blocking probe rules only report.'));
    }
    return summary(owner, rejected);
  });
  // Where an owner's rules stand now: modules that loaded since they were applied count.
  define('activation', function activation(owner = 'default') {
    syncModules();
    return summary(owner, state.owners.get(owner)?.rejected ?? []);
  });
  // The instrumented packages loaded in this process, as `name@version`, sorted.
  define('coverage', function coverage() {
    syncModules();
    const packages = new Set();
    let legacy = 0;
    let blockOnly = 0;
    for (const mod of state.modules.values()) {
      packages.add(mod.version ? `${mod.name}@${mod.version}` : mod.name);
      if (mod.blockOnly) blockOnly++;
      else if (!mod.patchSites) legacy++;
    }
    return { modules: state.modules.size, packages: [...packages].sort(), legacy, blockOnly, site: [...state.site.sources] };
  });
  define('deactivate', function deactivate(options = {}) {
    return ps.activate([], options);
  });
  define('configure', function configure(options = {}) {
    if (typeof options.report === 'function') {
      const report = options.report;
      // The owner routes events between linked protections; a caller's own callback does not see it.
      state.report = (event) => report(event);
    }
    // For linked protections, which route each event to the protection whose rule raised it.
    if (typeof options.reportWithOwner === 'function') state.report = options.reportWithOwner;
    if (options.report === null) state.report = defaultReport;
    if (typeof options.onError === 'function' || options.onError === null) state.onError = options.onError;
    if (typeof options.forceMonitor === 'boolean') state.forceMonitor = options.forceMonitor;
    if (typeof options.blockOutsideRequests === 'boolean') state.blockOutsideRequests = options.blockOutsideRequests;
    // `true` (every request comes through the application's own proxy), `false`, or `(peer) => boolean`:
    // whether a request from that peer address came through it.
    if (typeof options.trustProxy === 'boolean' || typeof options.trustProxy === 'function') state.trustProxy = options.trustProxy;
    // The merged site (site.js `mergeSite`): a later call replaces it.
    if (options.site && typeof options.site === 'object') {
      const { hosts, values, sources } = options.site;
      state.site = {
        hosts: Object.freeze(Array.isArray(hosts) ? hosts.filter((h) => typeof h === 'string') : []),
        values: Object.freeze(values && typeof values === 'object' ? { ...values } : Object.create(null)),
        sources: Object.freeze(Array.isArray(sources) ? sources.filter((x) => typeof x === 'string') : []),
      };
    }
    if (options.manifest !== undefined) {
      if (!addProbeMap(options.manifest)) safeError(new Error('The probe map given to Patchstack is not a version 2 probe map.'));
      else if (state.rules.length > 0) rebuild();
    }
  });
  /** Run `fn` as part of a request: a blocking rule may throw inside it. `request` is reported with each event. */
  // A request stays open until `fn` returns, or settles when it returns a promise; with a `response` that
  // emits `finish` or `close` (Node's), until that response ends.
  // `awaited` says the caller awaits `fn`'s promise, so a rejection in its promise chain reaches it. It
  // defaults to true without a `response`: then what `fn` returns is the only way the request ends, so the
  // caller takes it. With a response (Node, Express) the caller may ignore the promise.
  // Without a rule that may block, `fn` runs as it is: no request context, no listeners.
  define('runInRequest', function runInRequest(request, fn, ...args) {
    if (!state.context || ((state.enforcing === 0 || state.forceMonitor) && state.requestState === 0)) return fn(...args);
    const { response, awaited, contained, onBlock, host, forwardedHost, trustProxy, inputs, ...described } = request ?? {};
    // The request's host for `$request.host`: the forwarded one only behind a proxy the application trusts.
    // Read only when a check asks for it: `host` is the value, or a function giving `{ host, forwardedHost,
    // peer }` so a request whose rules never compare with its host costs nothing.
    const ownTrust = request !== null && typeof request === 'object' && Object.prototype.hasOwnProperty.call(request, 'trustProxy') ? trustProxy : undefined;
    const hostSource = typeof host === 'function' ? host : { host, forwardedHost, trustProxy: ownTrust };
    // The same response already has an open request around this call (the server seam's, with a guard's
    // middleware inside it): `fn` runs in that one, so what it knows — that a rejection in the request's
    // promise chain is answered — still holds in what `fn` starts. A narrower request opened here would
    // take its place for everything `fn` starts, and turn those blocks into reports. The caller's own
    // `onBlock` answers the same response as the outer request's, so the outer one stands.
    const outer = response ? currentFrame() : null;
    if (outer !== null && frames.has(outer) && outer.open === true && outer.response === response) {
      // A caller whose router does not await its handlers (Express 4, `node()`) leaves a rejection in the
      // request's promise chain to the runtime's guard alone, which is safe only while nothing else listens.
      if (awaited !== true) outer.contained = true;
      const sync = outer.sync;
      outer.sync = true;
      try {
        return state.context.run(outer, fn, ...args);
      } finally {
        outer.sync = sync;
      }
    }
    let entry = null;
    try {
      entry = state.tracking?.() ?? null;
    } catch {
      entry = null;
    }
    const frame = { request: described, hostSource, host: undefined, inputs: typeof inputs === 'function' ? inputs : null, inputCache: null, state: null, open: true, sync: true, entry, awaited: awaited === true || (awaited === undefined && !response), contained: contained === true, response: response ?? null, onBlock: typeof onBlock === 'function' ? onBlock : null };
    frames.add(frame);
    const close = () => {
      frame.open = false;
    };
    const waitsForResponse = response && typeof response.once === 'function' && response.writableEnded !== true;
    if (waitsForResponse) {
      try {
        response.once('finish', close);
        response.once('close', close);
      } catch {
        // A response that takes no listeners: the request ends with `fn`.
      }
    }
    let result;
    try {
      result = state.context.run(frame, fn, ...args);
    } catch (error) {
      if (!waitsForResponse) close();
      throw error;
    } finally {
      frame.sync = false;
    }
    if (!waitsForResponse) {
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).then(close, close);
      } else {
        close();
      }
    }
    return result;
  });
  /** The probe request running now, for a seam that resumes it later (`resumeRequest`); null outside one. */
  define('requestFrame', function requestFrame() {
    const frame = currentFrame();
    return frame !== null && frames.has(frame) ? frame : null;
  });
  /**
   * Run `fn` as part of a request that began earlier, from a callback the request's own context does not
   * reach (a request stream's `data` and `end` events). The caller catches what a block throws in `fn`,
   * so a block may throw anywhere inside it.
   */
  define('resumeRequest', function resumeRequest(frame, fn, ...args) {
    if (!state.context || ((state.enforcing === 0 || state.forceMonitor) && state.requestState === 0) || !frames.has(frame) || frame.open !== true) return fn(...args);
    const sync = frame.sync;
    frame.sync = true;
    try {
      return state.context.run(frame, fn, ...args);
    } finally {
      frame.sync = sync;
    }
  });
  define('status', function status() {
    syncModules();
    let probes = 0;
    for (const mod of state.modules.values()) probes += mod.count;
    return {
      runtime: PROBE_RUNTIME_VERSION,
      disabled: disabledByEnvironment(),
      requestContext: state.context !== null,
      modules: state.modules.size,
      probes,
      conflicts: state.conflicts.size,
      rules: state.rules.map((c) => ({ id: c.id, ...(c.ruleClass !== null ? { class: c.ruleClass } : {}), action: c.action, mode: c.mode, phase: c.phase, probes: c.probes.size })),
      stats: { ...state.stats },
      // The site's hostnames for `$site.hosts`, and the sources that gave them and its values.
      site: { hosts: [...state.site.hosts], sources: [...state.site.sources] },
    };
  });
  define('find', function find(text, limit = 50) {
    syncModules();
    const out = [];
    for (const mod of state.modules.values()) {
      if (out.length >= limit) break;
      if (!namesOf(mod)) continue;
      for (let k = 0; k < mod.count && out.length < limit; k++) {
        const id = mod.prefix + mod.names[k];
        const fingerprint = mod.fingerprints.slice(k * 8, k * 8 + 8);
        if (id.includes(text) || fingerprint === text) out.push({ probe: flagOf(mod, k), id, fingerprint });
      }
    }
    return out;
  });

  return ps;
}

const unavailable = () => ({ active: [], pending: [], rejected: [], unsupported: [] });

/** Replace the active probe rules. Rules whose package has not loaded yet stay pending until it does. */
export function activateProbeRules(rules, options) {
  return installProbeRuntime()?.activate(rules, options) ?? unavailable();
}

/** Switch every probe off. */
export function deactivateProbeRules(options) {
  return installProbeRuntime()?.deactivate(options) ?? unavailable();
}

/**
 * Whether instrumented code has loaded in this global scope: a build plugin, the load-time hooks or files
 * instrumented on disk registered at least one module. Reads the registry without creating it.
 */
export function instrumentedCodePresent() {
  try {
    if (disabledByEnvironment()) return false;
    const p = currentRegistry();
    return Boolean(p && Array.isArray(p.m) && p.m.some((entry) => Array.isArray(entry) && entry[3] !== -1));
  } catch {
    return false;
  }
}

/** Whether `PATCHSTACK_PROBES` switches probes off in this process. */
export function probesSwitchedOff() {
  return disabledByEnvironment();
}

/** Counts, active rules and hit statistics. */
export function probeStatus() {
  return installProbeRuntime()?.status() ?? null;
}

/**
 * Where violations are reported (`report(event)`), where evaluation errors go (`onError`), whether blocking
 * is held back so every rule only reports (`forceMonitor`), whether a block may happen outside a request
 * (`blockOutsideRequests`), and a build's probe map (`manifest`).
 */
export function configureProbes(options) {
  installProbeRuntime()?.configure(options);
}

/** Run `fn` as part of a request, so a blocking probe rule may throw inside it. */
export function runInProbeRequest(request, fn, ...args) {
  const ps = installProbeRuntime();
  return ps ? ps.runInRequest(request, fn, ...args) : fn(...args);
}

/** Probe IDs containing `text`, or carrying `text` as their fingerprint. For finding a rule's target. */
export function findProbes(text, limit) {
  return installProbeRuntime()?.find(text, limit) ?? [];
}
