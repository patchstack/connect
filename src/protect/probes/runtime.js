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
import { ensureRegistry, FLAG_PREFIX } from './stub.js';
import { wallClock } from '../clock.js';
import { CHECK_LIMITS, compileCheck, MAX_STATE_KEYS, MIN_FROM_REQUEST_LENGTH, stoppedAtLimit, UNRESOLVED } from './checks.js';
import { compilePatch, PatchFailure } from './patch.js';
import { checkCostVaries, checkInheritedParts, checkKeepsState, checkReadsOneArg, PROBE_RULE_LIMITS, probeFileMatches, probeRuleWarnings, probeTargetKey, validateProbeRules } from './rules.js';
import { parseVersion, satisfies } from './semver.js';
import { PROBE_CONTRACT } from './probe-contract.js';
import { probesSwitchedOffByEnvironment } from './switch.js';
import { instrumentedCodePresent, isProbeCanary, isProxyValue, PROBE_BLOCKED_CODE, PROBE_MAP_FILE, ProbeBlockedError, probesSwitchedOff } from './core.js';
import { PROVIDED_RUNTIME } from './stub.js';
import { activationHeader, describeProbeEvent } from './state.js';
import { entryRequest, nodeRequest } from './entry-requests.js';
import { partialSelfTest } from './self-test-result.js';

export { instrumentedCodePresent, PROBE_BLOCKED_CODE, PROBE_MAP_FILE, ProbeBlockedError, probesSwitchedOff };

export const PROBE_RUNTIME_VERSION = 2;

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
// How long a request held open by a wrapper counts as open beside others (see `ownCall`).
const WRAPPER_COUNTED_MS = 30_000;

/** Milliseconds, as finely as the runtime measures them (a frozen clock on some edge runtimes). */
function clock() {
  try {
    return globalThis.performance?.now?.() ?? Date.now();
  } catch {
    return Date.now();
  }
}
// Bounds on the request values one `fromRequest` reads: how many distinct values and field names, and how
// much in all (each value and name counts its length and one), sized to the largest bodies servers accept
// rather than to the default limits: a JSON body of 10 MiB holds at most about 5.3 million values written
// as `1,`, and every value and name it holds takes at least its length and one in it, so no such body, nor
// its query and form fields, reaches either. A value past one of them, or deeper than the depth, is not
// read, and leaves a check that found nothing inconclusive, stopped at a bound: what a padded request sends
// must not read as a definite no.
const MAX_INPUT_VALUES = 8 * 1024 * 1024;
const MAX_INPUT_TOTAL = 16 * 1024 * 1024;
const MAX_INPUT_DEPTH = 32;

/**
 * The string values, and the field names, found at `coordinates` through `read(coordinate)` (the request's own resolver, which
 * answers with a list of values, or null where it cannot), walked as data: own enumerable properties of
 * plain objects and arrays only. `complete` is false where anything was left out, and `limited` where
 * that was for a bound rather than a value that cannot be walked (a proxy, an object of a class).
 * `UNRESOLVED` when no coordinate could be read.
 */
function readRequestInputs(read, coordinates) {
  // exact: every value and field name; contained: the strings that may sit inside a longer value.
  const exact = new Set();
  const contained = [];
  let any = false;
  let complete = true;
  let limited = false;
  let total = 0;
  const full = () => {
    if (exact.size < MAX_INPUT_VALUES && total < MAX_INPUT_TOTAL) return false;
    limited = true;
    return true;
  };
  // `inside`: a string value, which may sit inside a longer value; names and numbers match whole only.
  const keep = (text, inside) => {
    total += text.length + 1;
    if (text === '' || exact.has(text)) return;
    exact.add(text);
    if (inside && text.length >= MIN_FROM_REQUEST_LENGTH) contained.push(text);
  };
  const walk = (value, depth) => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string') {
      keep(value, true);
      return;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) keep(String(value), false);
      return;
    }
    if (typeof value !== 'object') return;
    if (depth >= MAX_INPUT_DEPTH) {
      complete = false;
      limited = true;
      return;
    }
    const isArray = Array.isArray(value);
    const proto = isProxyValue(value) ? undefined : Object.getPrototypeOf(value);
    if (proto === undefined || (!isArray && proto !== Object.prototype && proto !== null)) {
      complete = false;
      return;
    }
    if (isArray) {
      // By index: `for…in` would list every index of a long array before its first step.
      const length = value.length;
      for (let i = 0; i < length; i++) {
        if (full()) return;
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        if (descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value')) walk(descriptor.value, depth + 1);
      }
      return;
    }
    // A plain object's keys were made one by one by the parser, at a cost already paid. A field's name is
    // an input too (an operator key such as `$ne` in a parsed body), matched whole.
    for (const key in value) {
      if (full()) return;
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      keep(key, false);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value')) walk(descriptor.value, depth + 1);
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
      if (full()) break;
      try {
        walk(value, 0);
      } catch {
        // A value that cannot be walked adds nothing, and leaves the inputs incomplete.
        complete = false;
      }
    }
  }
  // More inputs than are kept: one left out might have matched.
  if (limited) complete = false;
  return any ? { exact, contained, complete, limited } : UNRESOLVED;
}

/** The inputs outside any request: none, and that is all of them. */
const NO_REQUEST_INPUTS = Object.freeze({ exact: new Set(), contained: Object.freeze([]), complete: true, limited: false });

const KEY_LENGTH = 10;
const FINGERPRINT_LENGTH = 8;
/** Directories searched upwards from a chunk for its probe map. */
const PROBE_MAP_SEARCH_DEPTH = 6;
const PROBE_MAP_MAX_BYTES = 64 * 1024 * 1024;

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
  else if (event.outsideRequest) verb = event.request ? 'flagged (in a callback that catches no error, so not blocked)' : 'flagged (outside a request, so not blocked)';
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
// Frames read first: most calls are not deep, and their whole stack fits. Only a stack that fills them is
// read again, to the full limit.
const FIRST_FRAMES = 64;

// The methods of a V8 stack frame that `stackDepth` calls, taken when this module loads from a frame of
// its own: null where the runtime has no structured stack, or frames without the position of the function
// they run in.
const DEPTH_METHODS = (() => {
  if (captureStack === null || !errorWritable()) return null;
  const savedLimit = ErrorType.stackTraceLimit;
  const savedPrepare = ErrorType.prepareStackTrace;
  try {
    ErrorType.stackTraceLimit = 1;
    ErrorType.prepareStackTrace = (_, structured) => structured;
    const holder = {};
    captureStack(holder);
    const frame = Array.isArray(holder.stack) ? holder.stack[0] : undefined;
    const proto = frame !== null && typeof frame === 'object' ? Object.getPrototypeOf(frame) : null;
    const take = (key) => {
      const d = proto ? Object.getOwnPropertyDescriptor(proto, key) : undefined;
      return d !== undefined && typeof d.value === 'function' ? d.value : null;
    };
    const methods = { line: take('getEnclosingLineNumber'), column: take('getEnclosingColumnNumber'), file: take('getFileName'), script: take('getScriptNameOrSourceURL'), name: take('getFunctionName') };
    if (methods.line === null || methods.column === null) return null;
    return typeof Reflect.apply(methods.line, frame, []) === 'number' ? methods : null;
  } catch {
    return null;
  } finally {
    ErrorType.stackTraceLimit = savedLimit;
    ErrorType.prepareStackTrace = savedPrepare;
  }
})();

/** The structured frames below `below`, at most `limit`; undefined where they cannot be read. */
function framesBelow(below, limit) {
  const savedLimit = ErrorType.stackTraceLimit;
  const savedPrepare = ErrorType.prepareStackTrace;
  const holder = {};
  try {
    ErrorType.stackTraceLimit = limit;
    ErrorType.prepareStackTrace = (_, structured) => structured;
    captureStack(holder, below);
    return Array.isArray(holder.stack) ? holder.stack : undefined;
  } catch {
    return undefined;
  } finally {
    ErrorType.stackTraceLimit = savedLimit;
    ErrorType.prepareStackTrace = savedPrepare;
  }
}

/** A frame's answer to one of `DEPTH_METHODS`, or undefined. */
function depthRead(method, frame) {
  if (method === null) return undefined;
  try {
    return Reflect.apply(method, frame, []);
  } catch {
    return undefined;
  }
}

/**
 * The number of running calls of the function that called the probe's hook, `below` being the runtime
 * function the hook called, counted to `atLeast`. Each frame of the same function, by where the function
 * starts, its file and its name, is one call. `undefined` where V8's structured stack is not available,
 * and also, with `budget.limited` set, where MAX_STACK_FRAMES or the budget ran out first. Frames are
 * compared by their numbers first, so most cost two reads, and a shallow stack is captured once, with few
 * frames.
 */
function stackDepth(below, atLeast, budget) {
  if (DEPTH_METHODS === null || !errorWritable()) return undefined;
  // Frames are read in stages: the first few, then 16 per level counted, then up to MAX_STACK_FRAMES, so a
  // chain whose helpers take more frames per level is still counted. A stack longer than that, or a
  // budget that runs out first, stopped at a bound: `budget.limited`, so a block rule blocks.
  let limit = Math.min(FIRST_FRAMES, MAX_STACK_FRAMES);
  const next = [Math.min(MAX_STACK_FRAMES, (atLeast + 1) * FRAMES_PER_LEVEL), MAX_STACK_FRAMES];
  let spent = 0;
  for (;;) {
    const frames = framesBelow(below, limit);
    // The hook, then the probed function.
    if (frames === undefined || frames.length < 2) return undefined;
    // Capturing cost a step per frame, as reading them does.
    if (budget && (budget.left -= frames.length - spent) < 0) return boundReached(budget);
    spent = frames.length;
    const depth = depthIn(frames, atLeast, budget);
    if (depth === BOUND) return boundReached(budget);
    if (depth === undefined || depth >= atLeast || frames.length < limit) return depth;
    while (next.length > 0 && next[0] <= limit) next.shift();
    if (next.length === 0) return boundReached(budget);
    limit = next.shift();
  }
}

const BOUND = Symbol('bound');

/** Inconclusive at a bound (the frames read or the budget): marks the evaluation, as a check does. */
function boundReached(budget) {
  if (budget !== null && typeof budget === 'object') budget.limited = true;
  return undefined;
}

/** The calls of the function in `frames[1]` counted in `frames`, up to `atLeast`; BOUND when the budget ran out. */
function depthIn(frames, atLeast, budget) {
  const { line, column, name } = DEPTH_METHODS;
  const ownLine = depthRead(line, frames[1]);
  const ownColumn = depthRead(column, frames[1]);
  if (typeof ownLine !== 'number' || typeof ownColumn !== 'number') return undefined;
  // The file and the name are read only for a frame at the same position: code evaluated without a file
  // name shares one.
  const fileOf = (frame) => depthRead(DEPTH_METHODS.file, frame) ?? depthRead(DEPTH_METHODS.script, frame);
  const ownFile = fileOf(frames[1]);
  const ownName = depthRead(name, frames[1]);
  let depth = 0;
  for (let i = 1; i < frames.length; i++) {
    if (budget && !(budget.left-- > 0)) return BOUND;
    const frame = frames[i];
    if (depthRead(line, frame) !== ownLine || depthRead(column, frame) !== ownColumn) continue;
    if (i > 1 && (fileOf(frame) !== ownFile || depthRead(name, frame) !== ownName)) continue;
    if (++depth >= atLeast) return atLeast;
  }
  return depth;
}

/**
 * The calls a check counts with `callDepth` (one more than its largest value), 0 for a check without one:
 * a probe with such a rule counts the calls entered per request.
 */
function callsCounted(check, depth = 0) {
  if (check === null || typeof check !== 'object' || depth > 16) return 0;
  if (check.type === 'callDepth') return Number.isInteger(check.value) ? check.value + 1 : 0;
  let most = callsCounted(check.not, depth + 1);
  for (const key of ['all', 'any']) if (Array.isArray(check[key])) for (const c of check[key]) most = Math.max(most, callsCounted(c, depth + 1));
  return most;
}

/** The directory of the package a file is in (through its last `node_modules`), or the file itself. */
function packageOf(file) {
  if (typeof file !== 'string') return null;
  const path = file.replace(/\\/g, '/');
  const at = path.lastIndexOf('/node_modules/');
  if (at === -1) return path;
  const rest = path.slice(at + 14).split('/');
  return path.slice(0, at + 14) + (rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0]);
}

// The methods of a V8 stack frame that `callerIn` calls, taken when this module loads from a frame of a
// function of its own, and only where that frame names the function as written: a runtime whose frames
// carry no names (Bun's) or that has no structured stack at all leaves `calledFrom` inconclusive.
const FRAME_METHODS = (() => {
  if (captureStack === null || !errorWritable()) return null;
  const savedLimit = ErrorType.stackTraceLimit;
  const savedPrepare = ErrorType.prepareStackTrace;
  try {
    ErrorType.stackTraceLimit = 1;
    ErrorType.prepareStackTrace = (_, structured) => structured;
    // Read as `callerIn` reads: the frames below a function, here those of a method that called it.
    const below = function below() {
      const holder = {};
      captureStack(holder, below);
      return holder.stack;
    };
    const sample = { sampleCaller: () => below() };
    const frames = sample.sampleCaller();
    const frame = Array.isArray(frames) ? frames[0] : undefined;
    const proto = frame !== null && typeof frame === 'object' ? Object.getPrototypeOf(frame) : null;
    const take = (key) => {
      const d = proto ? Object.getOwnPropertyDescriptor(proto, key) : undefined;
      return d !== undefined && typeof d.value === 'function' ? d.value : null;
    };
    const methods = { functionName: take('getFunctionName'), methodName: take('getMethodName'), fileName: take('getFileName'), scriptName: take('getScriptNameOrSourceURL') };
    if (methods.functionName === null || methods.methodName === null || methods.fileName === null) return null;
    return Reflect.apply(methods.functionName, frame, []) === 'sampleCaller' ? methods : null;
  } catch {
    return null;
  } finally {
    ErrorType.stackTraceLimit = savedLimit;
    ErrorType.prepareStackTrace = savedPrepare;
  }
})();

// The platform methods `callerIn` calls, taken when this module loads.
const applyFrame = Reflect.apply;
const setHas = Set.prototype.has;

/** A frame's answer to one of the methods taken at load, or null. */
function frameRead(method, frame) {
  if (method === null) return null;
  const value = applyFrame(method, frame, []);
  return typeof value === 'string' ? value : null;
}

/**
 * Whether a frame's function is one of `names`: by the name V8 gives it, by the part of that name after
 * its last `.` (V8 names a function assigned as `Indexer.prototype.notify = function () {}` `Indexer.notify`, and
 * `exports.x = function () {}` `exports.x`), or by the property of the receiver it was called through.
 */
function frameNamed(frame, names) {
  const name = frameRead(FRAME_METHODS.functionName, frame);
  if (name !== null) {
    if (applyFrame(setHas, names, [name])) return true;
    const dot = name.lastIndexOf('.');
    if (dot !== -1 && applyFrame(setHas, names, [name.slice(dot + 1)])) return true;
  }
  const method = frameRead(FRAME_METHODS.methodName, frame);
  return method !== null && applyFrame(setHas, names, [method]);
}

/** The file of a frame, for `packageOf`. */
const frameFile = (frame) => frameRead(FRAME_METHODS.fileName, frame) ?? frameRead(FRAME_METHODS.scriptName, frame);

/**
 * Whether the function that called the probed one (the frame after it) is named one of `names` and is in
 * the probed function's package: true or false, from the three frames read. `undefined` where V8's
 * structured stack is not available or a frame cannot be read.
 */
function callerIn(below, names, budget) {
  if (FRAME_METHODS === null || !errorWritable()) return undefined;
  if (budget && (budget.left -= 3) < 0) return undefined;
  const savedLimit = ErrorType.stackTraceLimit;
  const savedPrepare = ErrorType.prepareStackTrace;
  const holder = {};
  let frames;
  try {
    ErrorType.stackTraceLimit = 3;
    ErrorType.prepareStackTrace = (_, structured) => structured;
    captureStack(holder, below);
    frames = holder.stack;
  } catch {
    return undefined;
  } finally {
    ErrorType.stackTraceLimit = savedLimit;
    ErrorType.prepareStackTrace = savedPrepare;
  }
  // The hook, then the probed function, then its caller: none means it was called from no function.
  if (!Array.isArray(frames) || frames.length < 2) return undefined;
  if (frames.length < 3) return false;
  try {
    if (!frameNamed(frames[2], names)) return false;
    const own = packageOf(frameFile(frames[1]));
    const caller = packageOf(frameFile(frames[2]));
    if (own === null || caller === null) return undefined;
    return own === caller;
  } catch {
    return undefined;
  }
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
export function trackResources(state, get) {
  try {
    if (typeof get !== 'function' || state.tracking !== null) return;
    const first = get();
    if (first === null || typeof first !== 'object' || get() !== first) return;
    if (isNode()) {
      state.tracking = get;
      // Where AsyncLocalStorage needs no promise hooks (Node 24 and later), a promise continuation has no
      // resource of its own: it shows the resource of whatever ran the microtask queue. That is the
      // top-level resource once a callback has returned, and `process` while Node runs a batch of due
      // timers or immediates, between one callback and the next: under load, most continuations after a
      // timer. Both are remembered, to know a continuation by them. No callback runs as either: a timer,
      // an immediate, a tick and a queued microtask each run as a resource of their own.
      const proc = nodeProcess();
      if (proc !== null && typeof proc === 'object') state.drainResource = proc;
      // The top-level resource is read from a continuation. One that runs while a batch of timers or
      // immediates drains shows `process` instead, so that answer is asked again from a later turn.
      const capture = (tries) => Promise.resolve().then(() => {
        try {
          const inPromise = get();
          if (inPromise === state.drainResource && tries > 0) {
            const again = setTimeout(() => capture(tries - 1), 1);
            if (typeof again?.unref === 'function') again.unref();
            return;
          }
          if (inPromise !== null && typeof inPromise === 'object' && !(inPromise instanceof Promise) && inPromise !== state.drainResource) state.continuation = inPromise;
        } catch {
          // Continuations are then known by their promise only.
        }
      });
      capture(16);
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

/**
 * Whether a compiled rule may stop a call: a block rule, or a patch rule (a patch that stops at one of
 * its limits, or a check that stops at a bound, blocks the call rather than let it run unchanged), in
 * block mode and not held to reporting. `held` is the hold on every rule (`forceMonitor` in `configure`),
 * for a caller that does not apply it itself. Every choice that depends on whether a rule may block (a
 * request context, pausing a costly check, throwing) asks this, so a patch rule is never counted out.
 */
const canBlock = (compiled, held = false) =>
  !held && compiled.mode === 'block' && !compiled.forceMonitor && (compiled.action === 'block' || compiled.action === 'patch');

// Why an active rule runs on some loaded copies of its package only, and why one stays without a probe.
const PARTIAL_REASON = 'a loaded copy of the package in range has no probe the rule matches';
const SKIPPED_REASON = 'the build left the function it names without a probe (the probe map says why): target its caller, or build with trivialFunctions';

export function installProbeRuntime() {
  const ps = ensureRegistry();
  if (!ps) return null;
  if (ps.full) return ps;
  const g = globalThis;
  const state = {
    // Modules by key, and by package name for rule resolution.
    modules: new Map(),
    // One sequence for module loads and the first time each rule is applied (by id, and whether it may
    // change calls: see `activate`): a patch or configuration rule first applied after its package loaded
    // may have missed objects built before it. The same rule refreshed keeps its place; a rule that comes
    // back after no owner held it is applied anew.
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
    // While a registration resolves the rules, the flags it attaches (see commitAttached).
    attaching: null,
    report: defaultReport,
    onError: null,
    forceMonitor: false,
    blockOutsideRequests: false,
    context: createRequestContext(),
    // A host's request that reached a blocking rule with no probe request around it, then whether a second did.
    bareRequest: null,
    bareRequests: false,
    tracking: null,
    earlyRequests: false,
    // Node's AsyncResource: a resource a library made and runs code in (see `throwReaches`).
    asyncResource: typeof builtinAsyncHooks()?.AsyncResource === 'function' ? builtinAsyncHooks().AsyncResource : null,
    continuation: null,
    drainResource: null,
    fatalUncaught: uncaughtIsFatal(),
    // Node reads the mode once at start-up; a later change to NODE_OPTIONS does not alter it.
    rejectionMode: unhandledRejectionMode(),
    // Compiled rules that may block; with none, requests run without a request context at all.
    enforcing: 0,
    // Compiled rules whose checks read or keep per-request state: they need a request context too.
    requestState: 0,
    // What checks keep per `this` (`scope: "instance"`), dropped with the object.
    instances: new WeakMap(),
    // Keys a `mark` leaf of a rule attached to a probe keeps values under; null until asked again.
    liveMarks: null,
    // The site's own hostnames and values (`$site.…`), and the sources they came from (see site.js).
    site: { hosts: Object.freeze([]), values: Object.freeze(Object.create(null)), sources: Object.freeze([]) },
    // Whether `$request.host` may take the forwarded host: only behind a proxy the application trusts.
    trustProxy: false,
    warnedNoContext: false,
    busy: 0,
    // Requests held open by a wrapper that awaits the handler (see `heldByWrapper`).
    // The requests a wrapper that awaits the handler holds open (`fetch(handler)`).
    wrappers: new Set(),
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
    // The self-test's canary is no module of the app's: nothing counts it, and no rule reaches it.
    if (isProbeCanary(prefix)) return;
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
      // Some of its functions have no probe because the file reads their source text.
      sourceRead: (flags & 8) === 8,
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

  /**
   * A probe map's `skipped`, the functions the build left without a probe (each a name, or `{ name, reason }`),
   * as a set of names, or null.
   */
  const skippedNames = (list) => {
    if (!Array.isArray(list) || list.length === 0) return null;
    const out = new Set();
    for (const entry of list.slice(0, 65536)) {
      const name = typeof entry === 'string' ? entry : entry?.name;
      if (typeof name === 'string') out.add(name);
    }
    return out.size > 0 ? out : null;
  };

  const addProbeMap = (map) => {
    const modules = map && typeof map === 'object' && map.version === 2 && map.modules && typeof map.modules === 'object' ? map.modules : null;
    if (!modules) return false;
    for (const key of Object.keys(modules)) {
      const entry = modules[key];
      if (!KEY.test(key) || !entry || typeof entry !== 'object' || state.mapped.has(key)) continue;
      state.mapped.set(key, { names: entry.names, fingerprints: entry.fingerprints, skipped: skippedNames(entry.skipped) });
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

  /**
   * Install only the flags a module's registration attached. Every other flag is as the last full commit
   * left it, so registering module after module costs each its own flags, not every flag so far; a rule
   * change and a repair still go through `commit`.
   */
  function commitAttached(attached) {
    for (const q of attached) {
      setFlag(q, hookFor(q));
      state.written.add(q);
    }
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
      advisory: typeof rule.advisory === 'string' ? rule.advisory : null,
      owner,
      target: rule.probe,
      action: rule.action ?? 'block',
      mode: rule.mode ?? PROBE_CONTRACT.default_mode,
      scope: rule.scope ?? 'request',
      // `inconclusive: "block"`: a check that could not finish blocks, where the rule blocks. Without
      // `inconclusive`, one that stopped at a bound on its input (the step budget, a length, a depth) blocks
      // too, since input past a bound is what a costly or oversized request sends; one that could not read
      // a value (a proxy, an accessor, an unresolved variable) only reports. `"report"` never blocks.
      blockInconclusive: rule.inconclusive === 'block',
      blockLimited: rule.inconclusive !== 'report',
      // `outsideRequest: "block"`: a block also throws where no request is running (startup, a timer, a job).
      blockOutsideRequest: rule.outsideRequest === 'block',
      // CPU its checks used: this second's (`cpuWindow`, `cpuSpent`), and a pause after too much. Measured
      // only where a check's cost can grow with its input.
      costVaries: checkCostVaries(rule.check),
      // Rules with the same check (one compiled test) that keeps no state share its verdict on a call.
      shareable: signature !== null && !checkKeepsState(rule.check),
      // The argument the check reads alone, if it does: in a request, an object it passed is not checked again.
      readsArg: checkReadsOneArg(rule.check),
      // Where it is memoised, the parts that read the prototypes, run again on every call.
      recheck: checkReadsOneArg(rule.check) !== null && checkInheritedParts(rule.check) !== null
        ? compileCheck({ any: checkInheritedParts(rule.check) }).test
        : null,
      callsCounted: callsCounted(rule.check),
      cpuWindow: 0,
      cpuSpent: 0,
      pausedUntil: 0,
      phase: checked.phase,
      test: checked.test,
      // For a call whose check does not run: its `mark` leaves record that they kept nothing.
      skipMarks: checked.uses?.marks?.size > 0 ? checked.skipMarks : null,
      usesRequest: checked.uses?.request === true,
      marks: checked.uses?.marks ?? new Set(),
      patch: rule.action === 'patch' ? compilePatch(rule.patch) : null,
      probes: new Set(),
      // What keys the rule's first application (see `activate`).
      applied: null,
      unsupported: null,
      // The rule needs probes this build did not write (patch sites, return probes): a rebuild fixes it.
      rebuild: false,
      unnamed: null,
      // More functions matched than a rule may probe: those past the limit run without its probe.
      capped: false,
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
    // A fingerprint, where the target gives one, finds the function wherever a release moved or renamed
    // it, whatever the name says (a name given by position, `anon@12:4`, moves with every release).
    const by = probeTargetKey(t);
    if (by?.fingerprint !== undefined) {
      found = mod.byFingerprint.get(by.fingerprint) ?? [];
    } else {
      const k = mod.byName.get(by?.function);
      found = k === undefined ? [] : [k];
    }
    return found.map((k) => flagOf(mod, k));
  };

  const attach = (compiled, q) => {
    if (compiled.probes.has(q)) return;
    if (compiled.probes.size >= PROBE_RULE_LIMITS.maxTargetsPerRule) {
      compiled.capped = true;
      return;
    }
    compiled.probes.add(q);
    if (state.attaching !== null) state.attaching.add(q);
    state.liveMarks = null;
    const table = compiled.phase === 'return' ? state.exit : state.entry;
    let list = table.get(q);
    if (list) list.push(compiled);
    else table.set(q, (list = [compiled]));
    list.callsCounted = Math.max(list.callsCounted ?? 0, compiled.callsCounted);
    // Whether two rules here run one test that keeps no state: only then is a call's verdict worth sharing,
    // so a probe whose rules all check different things pays nothing for it.
    list.shares = list.shares === true || (compiled.shareable && list.some((other) => other !== compiled && other.shareable && other.test === compiled.test));
  };

  const resolve = (compiled, mods) => {
    for (const mod of mods) for (const q of targetsIn(compiled, mod)) attach(compiled, q);
  };

  const rebuild = () => {
    state.liveMarks = null;
    state.entry.clear();
    state.exit.clear();
    state.rules = [];
    for (const { rules } of state.owners.values()) state.rules.push(...rules);
    // Rules that may block need a request around the calls they check (the hold on every rule is applied
    // where a request starts, as it can change without a rebuild).
    state.enforcing = state.rules.filter((c) => canBlock(c)).length;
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
      compiled.capped = false;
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
  // The calls of the probe being checked entered in the current request (see `callsEntered`), or Infinity.
  let callEntries = Infinity;
  // The key lists of large objects the checks of the current probe hit walked (see `eachOwnKey`): made anew
  // at each hit, since the application can change an object between two calls.
  let hitKeyLists = null;
  const currentFrame = () => {
    try {
      return state.context?.getStore() ?? entryFrame();
    } catch {
      return null;
    }
  };

  /** A probe request, not yet running. `entry` is the resource it begins in (see `throwReaches`). */
  const newFrame = (request, entry) => {
    const { response, awaited, contained, onBlock, host, forwardedHost, trustProxy, inputs, signal: _signal, early: _early, ...described } = request ?? {};
    // The request's host for `$request.host`: the forwarded one only behind a proxy the application trusts.
    // Read only when a check asks for it: `host` is the value, or a function giving `{ host, forwardedHost,
    // peer }` so a request whose rules never compare with its host costs nothing.
    const ownTrust = request !== null && typeof request === 'object' && Object.prototype.hasOwnProperty.call(request, 'trustProxy') ? trustProxy : undefined;
    const hostSource = typeof host === 'function' ? host : { host, forwardedHost, trustProxy: ownTrust };
    const frame = { request: described, hostSource, host: undefined, inputs: typeof inputs === 'function' ? inputs : null, inputCache: null, state: null, open: true, sync: true, entry, awaited: awaited === true || (awaited === undefined && !response), contained: contained === true, response: response ?? null, onBlock: typeof onBlock === 'function' ? onBlock : null };
    frames.add(frame);
    return frame;
  };

  /**
   * The probe request of a Next.js entry that something other than Node's HTTP server called (see
   * `entry-requests.js`), made on first need: for the request running now, or for `req`. Null without one,
   * and with no rule that needs a request. One whose response has ended is closed: it only reports.
   */
  const entryFrame = (req) => {
    if (!state.context || (state.enforcing === 0 && state.requestState === 0)) return null;
    const kept = entryRequest(req);
    if (kept === null) return null;
    if (kept.frame) return kept.frame;
    // Next.js's own wrapper around a Node response keeps it as `originalResponse`.
    const response = kept.response.originalResponse ?? kept.response;
    const frame = newFrame(nodeRequest(kept.request, response), kept.entry ?? null);
    frame.sync = false;
    if (response.writableEnded === true || response.destroyed === true) frame.open = false;
    else {
      const close = () => {
        frame.open = false;
      };
      response.once?.('finish', close);
      response.once?.('close', close);
    }
    kept.frame = frame;
    return frame;
  };

  /**
   * Notice requests a hosted function handles without a seam around them: a blocking rule can only report
   * there, which the self-test cannot see. Vercel's request context shows that a request runs. The first such
   * request is let pass: the rules may have arrived while it ran.
   */
  const noteBareRequest = () => {
    if (state.bareRequests) return;
    let host;
    try {
      host = globalThis[Symbol.for('@vercel/request-context')]?.get?.();
    } catch {
      return;
    }
    if (typeof host?.waitUntil !== 'function') return;
    state.bareRequest ??= host;
    if (state.bareRequest === host) return;
    state.bareRequests = true;
    state.bareRequest = null;
    const why = 'this function handles requests outside Patchstack\'s request seam, so blocking probe rules only report there';
    if (!partialSelfTest(why)) console.warn(`[patchstack] dormant probes: ${why}`);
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
    // The key lists of large objects a check walked, kept for the rules checked at the same probe hit (see
    // `eachOwnKey`): no application code runs between them, so none can add a key. Null outside a hit.
    keyLists() {
      if (state.busy === 0) return null;
      hitKeyLists ??= new WeakMap();
      return hitKeyLists;
    },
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
    // where the stack cannot be read that far. Only at a function's entry. While the calls entered in this
    // request (see `callsEntered`) are fewer than `atLeast`, no more can be running, and that number, an
    // upper bound, answers without reading the stack.
    callDepth(atLeast, budget) {
      if (callEntries < atLeast) return callEntries;
      return stackDepth(enter, atLeast, budget);
    },
    // Whether the function that called the probed one is named in `names`, in the same package, read
    // from the stack. Inconclusive where the stack cannot be read. Only at a function's entry.
    calledFrom(names, budget) {
      return callerIn(enter, names, budget);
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
    // A value a state leaf kept, read by a leaf's `on`: `undefined` where nothing is kept under `name`;
    // `UNRESOLVED` outside a request, or for `$instance` without an object. `$request.method` and
    // `$request.host` are the request's own.
    kept(kind, name, self) {
      if (kind === 'request' && (name === 'method' || name === 'host')) return checkContext.variable(kind, name, self);
      if (kind === 'request') {
        const frame = currentFrame();
        if (frame === null || !frames.has(frame)) return UNRESOLVED;
      } else if (self === null || (typeof self !== 'object' && typeof self !== 'function')) {
        return UNRESOLVED;
      }
      const store = checkContext.store(kind, self, false);
      return store !== null && store !== undefined && store.has(name) ? store.get(name) : undefined;
    },
    // What `mark` leaves kept under `key`: the kept set, null where nothing is kept yet by a rule that marks
    // under `key` and is attached to a probe, and `UNRESOLVED` where nothing can be said (no request, no
    // object, or no rule that would have marked).
    marks(scope, self, key) {
      if (scope === 'request') {
        const frame = currentFrame();
        if (frame === null || !frames.has(frame)) return UNRESOLVED;
      } else if (self === null || (typeof self !== 'object' && typeof self !== 'function')) {
        return UNRESOLVED;
      }
      const store = checkContext.store(scope, self, false);
      const kept = store === null ? undefined : store.get(key);
      if (kept !== undefined) return kept;
      if (state.liveMarks === null) {
        state.liveMarks = new Set();
        for (const c of state.rules) if (c.probes.size > 0) for (const k of c.marks) state.liveMarks.add(k);
      }
      return state.liveMarks.has(key) ? null : UNRESOLVED;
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
   * Without a way to tell those apart, a throw is allowed while `runInRequest` is still on the stack; where
   * an uncaught error ends one request, not the process (Workers, Vercel Edge); and while a wrapper that
   * awaits the handler holds the request open (`fetch(handler)`, whatever the runtime: Deno.serve, Bun.serve,
   * Node), whatever other requests are open. There a rejection in the handler's chain becomes the wrapper's response, and a throw that
   * escapes it (a timer, a promise nobody awaits) is contained by the listeners `guardBlock` installs, so
   * it stops that call and never the process. Once the wrapper has answered, the request is closed and
   * anything still running reports only.
   */
  const isContinuationResource = (resource) => resource !== null
    && ((state.continuation !== null && resource === state.continuation) || (state.drainResource !== null && resource === state.drainResource));
  const throwReaches = (frame) => {
    if (frame === null || frame.open !== true) return false;
    // Still inside `runInRequest` itself: the throw goes straight back to its caller.
    if (frame.sync) return true;
    if (state.tracking === null || frame.entry === null) return !state.fatalUncaught || heldByWrapper(frame);
    let resource;
    try {
      resource = state.tracking();
    } catch {
      return false;
    }
    if (resource === frame.entry) return true;
    // A scope a library entered with `runInAsyncScope` (Nest's router runs each route handler in one): a
    // throw goes straight back to the code that entered it. Where that is the request's chain, it answers
    // the throw like a continuation's; where it is a callback fired later, the throw is an uncaught
    // exception, which the listeners `guardBlock` installs contain while none of the application's own listen.
    if (frame.awaited === true && typeof state.asyncResource === 'function' && resource instanceof state.asyncResource) {
      return uncaughtContainable() && (frame.contained !== true || rejectionsContainable());
    }
    // A throw in a promise continuation rejects that promise; the rejection guard answers it if nothing awaits it.
    if (frame.awaited !== true || !(resource instanceof Promise || isContinuationResource(resource))) return false;
    // A request whose router does not await its handlers (Express 4's, through a guard's middleware in the
    // server seam's request) relies on that guard alone. `--unhandled-rejections=strict` raises the rejection as
    // an uncaught exception, past that guard: there it only reports where the application listens for those.
    return frame.contained !== true || rejectionsContainable();
  };
  // The request is held by a wrapper that awaits the handler and answers with what it returns (no Node
  // response that the handler may answer on its own), and an error that escapes the handler's chain can be
  // contained: the runtime takes the listeners, and none of the application's own may end the process.
  // Other requests being open does not change it: the call is stopped wherever it runs, and `ownCall`
  // decides whether this request is told to answer for it.
  const heldByWrapper = (frame) => {
    if (frame.awaited !== true || frame.response !== null || frame.contained === true) return false;
    try {
      const proc = nodeProcess();
      if (typeof proc.prependListener !== 'function' || typeof proc.listeners !== 'function') return false;
      return proc.listeners('uncaughtException').every((listener) => listener === onUncaught) && rejectionsUnwatched();
    } catch {
      return false;
    }
  };
  // Whether a block here is this request's own to answer. Where callbacks cannot be told apart, a timer
  // takes the context of the request that created it, so one shared across requests (a batcher, a pool)
  // can run another request's input in this one's context. While another wrapper's request is open, the
  // throw still stops the call and reaches whatever awaits it (the request whose input it was, through the
  // batcher's promise), but this request is not told to answer 403. A request open longer than
  // WRAPPER_COUNTED_MS no longer counts as another, so one held open changes nothing for the rest.
  const ownCall = (frame) => {
    if (frame.sync || state.tracking !== null || frame.response !== null) return true;
    const now = wallClock();
    for (const other of state.wrappers) if (other !== frame && now - other.openedAt < WRAPPER_COUNTED_MS) return false;
    return true;
  };
  const uncaughtContainable = () => {
    try {
      return !state.fatalUncaught || nodeProcess().listeners('uncaughtException').every((listener) => listener === onUncaught);
    } catch {
      return false;
    }
  };
  const rejectionsContainable = () => rejectionsUnwatched() || takesRejections();
  /** No listener of the application's sees a rejection. */
  const rejectionsUnwatched = () => {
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
  // On Node, a block's rejection nobody handled is taken where Node announces it (`process.emit`), and goes no
  // further: no listener of the application's ends the process for it (Sentry's or a process manager's
  // stays unaware), and Node counts it as handled. A handler may reject long after the block (`finally {
  // await release() }`), so this stays, from the first call a rule would block. Every other event, and
  // every other rejection, passes as it came.
  //
  // `emit` becomes an accessor, because others replace it too and put their copy back (signal-exit, around each
  // child process execa starts): what they assign goes beneath this, at any time and in any order, and what
  // they read is this over what was there, so nothing piles up. Defined anew or deleted, it is put in place again.
  const takesRejections = () => {
    if (!isNode() || state.rejectionMode === 'strict') return false;
    try {
      const proc = nodeProcess();
      const layer = state.emitLayer ??= emitLayer();
      if (Object.getOwnPropertyDescriptor(proc, 'emit')?.get === layer.get) return true;
      layer.set(proc.emit);
      return Reflect.defineProperty(proc, 'emit', { get: layer.get, set: layer.set, enumerable: false, configurable: true });
    } catch {
      // The listener below does it, where it is the only one.
      return false;
    }
  };
  const emitLayer = () => {
    /** The functions handed out: one put back is in place as it is. */
    const own = new WeakSet();
    let current;
    return {
      get: () => current,
      set(emit) {
        if (typeof emit !== 'function' || own.has(emit)) {
          current = emit;
          return;
        }
        current = function (...args) {
          if (args[0] === 'unhandledRejection' && isBlocked(args[1])) {
            answerBlocked(blockedResponses.get(args[1]));
            return true;
          }
          return Reflect.apply(emit, this, args);
        };
        own.add(current);
      },
    };
  };
  const guardBlock = (error, frame) => {
    if (!state.fatalUncaught) return;
    try {
      // A block in a request is known as one when contained, also where the wrapper, not a Node response, answers it.
      if (frame?.response) blockedResponses.set(error, frame.response);
      else if (frame?.open === true) blockedResponses.set(error, null);
      watching.holds++;
      const taken = takesRejections();
      if (!watching.listening) {
        // First, so the block's request is answered before the application's own listeners run.
        if (!taken) nodeProcess().prependListener('unhandledRejection', onRejection);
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
   * call should take, `{ compiled, result }`, or null. `free` is false once another patch rule changed
   * this call. In block mode, a patch that matched but stopped at one of its limits (too many keys to
   * copy, text too long, its budget), or a check that stopped at a bound, blocks the call where a block may
   * throw, as a block rule would: the call must not run unchanged on input past a bound. A patch that
   * cannot be applied for another reason (a value of another type, a write the object refuses) is
   * reported, and the call runs unchanged.
   */
  const patchCall = (compiled, q, args, self, ret, site, free, inconclusive, limit, frame) => {
    const request = frame?.request ?? null;
    const enforcing = canBlock(compiled, state.forceMonitor);
    let result = null;
    let error = null;
    let failedAtLimit = false;
    if (!inconclusive && !free) error = 'another patch rule already changed this call';
    else if (!inconclusive) {
      try {
        result = compiled.patch.run({ args, self, ret, site, budget: { left: CHECK_LIMITS.budget } });
      } catch (e) {
        error = e instanceof PatchFailure ? e.message : 'the patch could not be worked out';
        failedAtLimit = e instanceof PatchFailure && e.limited === true;
      }
    }
    const patched = enforcing && result !== null;
    const unpatched = inconclusive
      ? compiled.blockInconclusive || (limit && compiled.blockLimited)
      : failedAtLimit && compiled.blockLimited;
    const stops = enforcing && !patched && unpatched;
    const outsideRequest = stops && blockStaysOutside(compiled, frame);
    const blocked = stops && !outsideRequest;
    if (outsideRequest) state.stats.notBlockedOutsideRequest++;
    if (patched) state.stats.patched++;
    else if (error !== null && free) state.stats.patchFailed++;
    if (reportable(compiled, patched || blocked ? `${q}!` : q)) {
      try {
        state.report({
          type: 'probe',
          ruleId: compiled.id,
          ...(compiled.ruleClass !== null ? { ruleClass: compiled.ruleClass } : {}),
          ...(compiled.advisory !== null ? { advisory: compiled.advisory } : {}),
          probe: idOf(q),
          phase: compiled.phase,
          action: 'patch',
          mode: compiled.mode,
          blocked,
          patched,
          ...(result !== null ? { changes: result.changes } : {}),
          ...(error !== null ? { patchError: error } : {}),
          ...(inconclusive ? { inconclusive: true } : {}),
          ...(outsideRequest ? { outsideRequest: true } : {}),
          ...(request ? { request } : {}),
        }, compiled.owner);
      } catch {
        // Reporting never changes what the call does.
      }
    }
    if (blocked) throwBlocked(compiled, q, frame);
    return patched ? { compiled, result } : null;
  };

  /**
   * Whether a block of this rule stays a report for this call. A throw outside a request reaches no
   * handler that turns it into a response — in an event listener or a timer it ends the process — so a
   * block only happens inside a request the protection is handling. A rule with `scope: "caller"` says
   * that its target's callers catch what it throws, inside a request; where no request runs at all
   * (startup, a timer, a job) it reports only, unless the rule says `outsideRequest: "block"`. Where a
   * throw turns out not to be caught, it is contained rather than ending the process (see `guardBlock`).
   */
  const blockStaysOutside = (compiled, frame) => {
    const inRequest = frame !== null && frames.has(frame);
    const callerMayThrow = compiled.scope === 'caller' && (inRequest || compiled.blockOutsideRequest);
    return !state.blockOutsideRequests && !compiled.blockOutsideRequest && !callerMayThrow && !throwReaches(frame);
  };

  /** Stops the call: counts and throws the block, and tells a server that answers errors itself. */
  const throwBlocked = (compiled, q, frame) => {
    state.stats.blocked++;
    const error = new Blocked(compiled.id, idOf(q));
    guardBlock(error, frame);
    // A server that catches errors itself (Next.js renders its own 500) is told, so it answers 403: where
    // the call is known to be the request's own (see `ownCall`); otherwise the throw alone stops it.
    if (frame !== null && frame.open === true && typeof frame.onBlock === 'function' && ownCall(frame)) {
      try {
        frame.onBlock(error);
      } catch {
        // Answering is best effort; the throw still stops the call.
      }
    }
    throw error;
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

  /**
   * A rule's check did not run for this call (paused, over its share, failed, or a probe hit while another
   * was checked): a value its `mark` leaves would have kept is not kept, so a `marked` miss is unknown.
   */
  const skipMarks = (compiled, args, self, ret) => {
    if (compiled.skipMarks === null) return;
    try {
      compiled.skipMarks(args, self, ret, checkContext);
    } catch {
      // Keeping state never changes what the call does.
    }
  };

  /**
   * A rule's check on this call. `shared`, where several rules on one probe are checked, holds the verdicts
   * of tests already run on this call: a test that keeps no state gives the same answer, so it runs once.
   */
  const runTest = (compiled, args, self, ret, shared, budget) => {
    if (shared === null || !compiled.shareable) return compiled.test(args, self, ret, budget);
    const seen = shared.get(compiled.test);
    if (seen !== undefined) {
      // The budget the shared run left says whether it stopped at a bound.
      if (seen.limited) budget.limited = true;
      return seen.verdict;
    }
    const verdict = compiled.test(args, self, ret, budget);
    shared.set(compiled.test, { verdict, limited: budget.limited === true });
    return verdict;
  };

  /** The objects a compiled check has passed in a request. */
  const passedIn = (frame, test) => {
    frame.passed ??= new WeakMap();
    let objects = frame.passed.get(test);
    if (objects === undefined) frame.passed.set(test, (objects = new WeakSet()));
    return objects;
  };

  const evaluate = (compiled, q, args, self, ret, site = null, free = true, shared = null) => {
    // A rule that enforces (a block or a patch, in block mode) is never paused or capped: that would let
    // costly input switch it off.
    const enforces = canBlock(compiled, state.forceMonitor);
    // Only what can be capped is measured: the clock costs more than a cheap check.
    const timed = !enforces && compiled.costVaries;
    const started = timed ? clock() : 0;
    if (timed && compiled.pausedUntil > started) {
      state.stats.paused++;
      skipMarks(compiled, args, self, ret);
      return;
    }
    const frame = currentFrame();
    if (frame === null && state.context !== null && canBlock(compiled, state.forceMonitor)) noteBareRequest();
    // In a request, an object a check that reads it alone has passed passes again: a recursive function
    // handed the same object on every nested call has it walked once, not once per call.
    const root = compiled.readsArg !== null && args != null && frame !== null && frames.has(frame) ? args[compiled.readsArg] ?? null : null;
    const passed = root !== null && typeof root === 'object' ? passedIn(frame, compiled.test) : null;
    // Passed before: only the parts that read the prototypes run again, where there are any.
    const again = passed?.has(root) === true;
    if (again && compiled.recheck === null) return;
    const spentHere = timed && frame !== null && frames.has(frame) ? frame.cpu?.get(compiled.id) ?? 0 : 0;
    let verdict;
    let budget = null;
    if (spentHere > RULE_CPU_PER_REQUEST_MS) {
      // This request has had its share of this rule's checks: the rest of its calls are not checked. Not
      // for a rule that enforces, which costly calls earlier in a request must not switch off; each of its
      // checks still has its own step budget.
      skipMarks(compiled, args, self, ret);
      verdict = undefined;
    } else {
      try {
        budget = { left: CHECK_LIMITS.budget, context: checkContext };
        verdict = again ? compiled.recheck(args, self, ret, budget) : runTest(compiled, args, self, ret, shared, budget);
      } catch (error) {
        skipMarks(compiled, args, self, ret);
        reportError(compiled, error);
        // A check that throws is inconclusive, not a pass. A RangeError (the stack or a length ran out)
        // comes from input past a bound, so a block rule blocks on it; any other error is only reported.
        verdict = undefined;
        if (error instanceof RangeError && budget !== null) budget.limited = true;
      } finally {
        if (timed) chargeCpu(compiled, frame, clock() - started, started);
      }
    }
    if (verdict === false) {
      if (passed !== null && !again && budget !== null && budget.limited !== true) passed.add(root);
      return;
    }
    const inconclusive = verdict !== true;
    // Inconclusive because the input is past a bound, not because a value could not be read.
    const limit = inconclusive && stoppedAtLimit(budget);
    const request = frame?.request ?? null;
    // A configuration rule's match is a finding about how the application is set up, not a call to stop.
    const configuration = !inconclusive && compiled.action === 'configuration';
    if (inconclusive) state.stats.inconclusive++;
    else if (configuration) state.stats.unsafeConfiguration++;
    else state.stats.violations++;
    if (compiled.patch !== null) return patchCall(compiled, q, args, self, ret, site, free, inconclusive, limit, frame);
    const decides = !inconclusive || compiled.blockInconclusive || (limit && compiled.blockLimited);
    const enforcing = decides && canBlock(compiled, state.forceMonitor);
    const outsideRequest = enforcing && blockStaysOutside(compiled, frame);
    const blocked = enforcing && !outsideRequest;
    if (outsideRequest) state.stats.notBlockedOutsideRequest++;
    // A rule whose events only feed a throttled report skips building the event inside its window.
    if (reportable(compiled, blocked ? `${q}!` : q)) try {
      state.report({
        type: 'probe',
        ruleId: compiled.id,
        ...(compiled.ruleClass !== null ? { ruleClass: compiled.ruleClass } : {}),
        ...(compiled.advisory !== null ? { advisory: compiled.advisory } : {}),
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
    if (blocked) throwBlocked(compiled, q, frame);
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
   * The calls of probe `q` entered in the current request so far, this one included: never fewer than are
   * running in any of its chains of calls, since a call is counted when it starts and never uncounted. The
   * first call in a request reads the stack instead (up to `most`), for calls that started before the rule
   * applied; a stack that cannot be read, or holds `most` or more, leaves the count unknown (Infinity) for
   * the rest of the request. Outside a request, unknown.
   */
  const callsEntered = (q, most) => {
    const frame = currentFrame();
    if (frame === null || !frames.has(frame)) return Infinity;
    const counts = (frame.calls ??= new Map());
    let n = counts.get(q);
    if (n === undefined) {
      const running = stackDepth(enter, most, null);
      n = typeof running === 'number' && running < most ? running : Infinity;
    } else {
      n += 1;
    }
    counts.set(q, n);
    return n;
  };

  /**
   * At a function's entry: the rules' checks in order. A block throws; the first patch that applies
   * decides what the probe takes: `{ r: 1, v }` to return `v` without running the body, `{ r: 0, a }` for
   * new parameter values, or nothing. `live` is the function's own `arguments`, written too.
   */
  function enter(q, args, self, site, live) {
    const list = state.entry.get(q);
    if (list === undefined) return undefined;
    callEntries = list.callsCounted > 0 ? callsEntered(q, list.callsCounted) : Infinity;
    if (state.busy > 0) {
      for (const compiled of list) skipMarks(compiled, args, self, undefined);
      return undefined;
    }
    state.stats.hits++;
    state.busy++;
    let patch = null;
    const shared = list.shares === true ? new Map() : null;
    try {
      for (let i = 0; i < list.length; i++) {
        const r = evaluate(list[i], q, args, self, undefined, site, patch === null, shared);
        if (r) patch = r;
      }
    } finally {
      state.busy--;
      hitKeyLists = null;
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
    // `call`: the function returns what the argument it names returns, called once with no arguments and
    // outside the check, so the probes it reaches run; what it throws, the function throws.
    if (result.exit !== null) return { r: 1, v: result.exit.call !== undefined ? Reflect.apply(result.exit.call, undefined, []) : result.exit.value };
    if (result.args !== null) return { r: 0, a: siteArguments(site, result.args) };
    return undefined;
  }

  function leave(q, value, self) {
    const list = state.exit.get(q);
    if (list === undefined) return value;
    callEntries = Infinity;
    if (state.busy > 0) {
      for (const compiled of list) skipMarks(compiled, undefined, self, value);
      return value;
    }
    state.stats.hits++;
    state.busy++;
    let patch = null;
    const shared = list.shares === true ? new Map() : null;
    try {
      for (let i = 0; i < list.length; i++) {
        const r = evaluate(list[i], q, undefined, self, value, null, patch === null, shared);
        if (r) patch = r;
      }
    } finally {
      state.busy--;
      hitKeyLists = null;
    }
    if (patch === null || !commitPatch(patch)) return value;
    return patch.result.ret !== null ? patch.result.ret.value : value;
  }

  /** The loaded modules of a rule's package that it reaches: in its range, and the file it names, where it names one. */
  const inRangeModules = (compiled, byPackage) => {
    const t = compiled.target;
    return (byPackage.get(t.package) ?? []).filter((mod) => (t.versions === undefined || (mod.parsedVersion && satisfies(mod.parsedVersion, t.versions)))
      && (t.file === undefined || probeFileMatches(t.file, mod.file)));
  };

  /**
   * Whether the function a rule names is one the build left without a probe in a loaded module of `mods`
   * (as the probe map lists it: too small to reach anything by itself, or a form a probe cannot be put in).
   * Known only from a probe map: names carried inline come without the list.
   */
  const skippedTarget = (compiled, mods) => {
    const name = probeTargetKey(compiled.target)?.function;
    return typeof name === 'string' && mods.some((mod) => state.mapped.get(mod.key)?.skipped?.has(name) === true);
  };

  /**
   * Whether a loaded copy of an active rule's package in its range (holding the file it names, where it
   * names one) has its probes named and none of them taken by the rule. Such a copy runs without the
   * rule: the function is renamed or moved there, sits in a file of it not loaded yet, or was left without
   * a probe.
   */
  const copyWithout = (compiled, byPackage) => {
    const bound = new Set();
    for (const q of compiled.probes) {
      const mod = state.modules.get(q.slice(FLAG_PREFIX.length, FLAG_PREFIX.length + keyLength(q)));
      if (mod) bound.add(mod.version);
    }
    return inRangeModules(compiled, byPackage).some((mod) => !bound.has(mod.version) && mod.names && !state.conflicts.has(mod.key));
  };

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
    // `advisories`: the rules that name an advisory, by advisory, in rule order, whatever state they are in.
    const out = { active: [], pending: [], uninstrumented: [], unaffected: [], missing: [], rejected, unsupported: [], restart: [], advisories: Object.create(null) };
    // The loaded modules by package, made once: each inactive rule looks up its own package's.
    let byPackage = null;
    // Active rules that some loaded copies in range run without, with why.
    out.partial = [];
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
      if (c.advisory !== null) {
        if (Object.hasOwn(out.advisories, c.advisory)) out.advisories[c.advisory].push(c.id);
        else out.advisories[c.advisory] = [c.id];
      }
      if (c.probes.size > 0) {
        out.active.push({ id: c.id, probes: [...c.probes].map(idOf) });
        // Active on some copies only: another loaded copy in range could not take the rule (block-only
        // probes, an older build, no names), has no function the rule matches, or more functions matched
        // than a rule may probe.
        const partly = c.capped ? `more than ${PROBE_RULE_LIMITS.maxTargetsPerRule} functions match, and only that many are probed`
          : c.unsupported ?? c.unnamed ?? (copyWithout(c, modulesByPackage()) ? PARTIAL_REASON : null);
        if (partly) out.partial.push({ id: c.id, reason: partly });
        // A patch or configuration rule first applied after its package loaded: what the package built
        // before (a verifier, a pool, a parsed setting) keeps its state until the process restarts.
        const first = state.firstApplied.get(c.applied);
        if ((c.action === 'patch' || c.action === 'configuration') && first !== undefined
          && (modulesByPackage().get(c.target.package) ?? []).some((mod) => mod.sequence < first)) {
          out.restart.push(c.id);
        }
      }
      else if (c.unsupported) out.unsupported.push(c.rebuild ? { id: c.id, reason: c.unsupported, rebuild: true } : { id: c.id, reason: c.unsupported });
      else if (c.unnamed) out.unsupported.push({ id: c.id, reason: c.unnamed });
      else {
        // A function the build left without a probe in a loaded file the rule reaches stays without one.
        if (skippedTarget(c, inRangeModules(c, modulesByPackage()))) out.unsupported.push({ id: c.id, reason: SKIPPED_REASON });
        else out[whyInactive(c, modulesByPackage())].push(c.id);
      }
    }
    return out;
  }

  // A rule's first application lasts while some owner holds it without a break: a rule no owner holds any
  // more is applied anew when it comes back, as what the package built while it was off never had it. An
  // owner handing its rules to another (a guard taking over its startup rules) applies them before the
  // first lets go, so the hand-over keeps it.
  function endWithdrawn() {
    const applied = new Set();
    for (const { rules: list } of state.owners.values()) for (const c of list) applied.add(c.applied);
    for (const key of state.firstApplied.keys()) if (!applied.has(key)) state.firstApplied.delete(key);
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
    const attached = new Set();
    state.attaching = attached;
    try {
      for (const compiled of state.rules) {
        if (compiled.target.package !== mod.name) continue;
        resolve(compiled, [mod]);
      }
    } finally {
      state.attaching = null;
    }
    if (attached.size > 0) commitAttached(attached);
  });
  /**
   * Replace the probe rules of one owner (a protection; `default` for direct calls) and re-resolve. Rules
   * of every owner apply together. `forceMonitor` holds this owner's rules to reporting. `heldAtStart` says
   * the process started with these rules held, as a guard's stored rules applied as it loads: none of them
   * is reported as needing a restart, in this form (see `summary`).
   */
  define('activate', function activate(rules, options = {}) {
    const owner = options.owner ?? 'default';
    const { accepted, rejected } = validateProbeRules(rules);
    state.errorsReported.clear();
    syncModules();
    if (disabledByEnvironment()) {
      state.owners.delete(owner);
      endWithdrawn();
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
      c.forceMonitor = options.forceMonitor === true;
      // Its first application is keyed by its id, and by whether it may change calls: a patch rule held to
      // reporting so far (a guard's shipped rules as it loads) is applied anew once it patches.
      c.applied = canBlock(c) ? `${c.id}\u0000block` : c.id;
      // `heldAtStart`: the process started with these rules held (a guard applying the rules in its store
      // as it loads), so they count as applied from the start, before any package loaded.
      if (options.heldAtStart === true) state.firstApplied.set(c.applied, 0);
      else if (!state.firstApplied.has(c.applied) && state.firstApplied.size < 4096) state.firstApplied.set(c.applied, ++state.sequence);
      c.reportEveryMs = Number.isFinite(options.reportEveryMs) && options.reportEveryMs > 0 ? options.reportEveryMs : 0;
      c.now = typeof options.now === 'function' ? options.now : wallClock;
      c.reported = new Map();
      compiled.push(c);
    }
    if (compiled.length === 0) state.owners.delete(owner);
    else state.owners.set(owner, { rules: compiled, rejected });
    endWithdrawn();
    // Checks no rule uses any more are dropped, so the cache stays the size of the rule set.
    const inUse = new Set();
    for (const { rules: list } of state.owners.values()) for (const c of list) inUse.add(c.test);
    for (const [signature, checked] of state.compiledChecks) if (!inUse.has(checked.test)) state.compiledChecks.delete(signature);
    rebuild();
    if (!state.context && !state.blockOutsideRequests && !state.warnedNoContext && compiled.some((c) => canBlock(c))) {
      state.warnedNoContext = true;
      safeError(new Error('This runtime has no AsyncLocalStorage, so probe rules only report where they would block.'));
    }
    return summary(owner, rejected);
  });
  // Where an owner's rules stand now: modules that loaded since they were applied count.
  define('activation', function activation(owner = 'default') {
    syncModules();
    return summary(owner, state.owners.get(owner)?.rejected ?? []);
  });
  // The rule-state header a guard's rule fetch carries, and the line a probe event is logged as: written
  // here, so a guard whose probes never load carries neither (see `state.js`).
  define('activationHeader', activationHeader);
  define('describeEvent', describeProbeEvent);
  // The instrumented packages loaded in this process, as `name@version`, sorted.
  define('coverage', function coverage() {
    syncModules();
    const packages = new Set();
    let legacy = 0;
    let blockOnly = 0;
    let sourceRead = 0;
    for (const mod of state.modules.values()) {
      packages.add(mod.version ? `${mod.name}@${mod.version}` : mod.name);
      if (mod.blockOnly) blockOnly++;
      else if (!mod.patchSites) legacy++;
      if (mod.sourceRead) sourceRead++;
    }
    return { modules: state.modules.size, packages: [...packages].sort(), legacy, blockOnly, sourceRead, site: [...state.site.sources] };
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
  // Without a rule that may block, `fn` runs as it is: no request context, no listeners. Except with `early`:
  // a guard may start inside this request, and its rules then find the request open.
  define('runInRequest', function runInRequest(request, fn, ...args) {
    if (!state.context) return fn(...args);
    if ((state.enforcing === 0 || state.forceMonitor) && state.requestState === 0) {
      if (request?.early !== true) {
        // Before Node 24 a context once used slows every await (see `rebuild`).
        if (state.earlyRequests) state.context.disable?.();
        state.earlyRequests = false;
        return fn(...args);
      }
      state.earlyRequests = true;
    }
    const { response, awaited, contained, signal } = request ?? {};
    // The same response already has an open request around this call (the server seam's, with a guard's
    // middleware inside it): `fn` runs in that one, so what it knows — that a rejection in the request's
    // promise chain is answered — still holds in what `fn` starts. A narrower request opened here would
    // take its place for everything `fn` starts, and turn those blocks into reports. The caller's own
    // `onBlock` answers the same response as the outer request's, so the outer one stands.
    const outer = response ? currentFrame() : null;
    if (outer !== null && frames.has(outer) && outer.open === true && outer.response === response) {
      // A caller whose router does not await its handlers (Express 4, `node()`) leaves a rejection in the
      // request's promise chain to the runtime's guard alone, which is safe only while nothing else listens.
      if (awaited !== true || contained === true) outer.contained = true;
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
    const frame = newFrame(request, entry);
    // A wrapper's request (no Node response, the caller awaits `fn`) closes only when `fn` returns or
    // settles, on every path, so the count of those open stays exact.
    const wrapper = frame.awaited && frame.response === null;
    if (wrapper) {
      frame.openedAt = wallClock();
      state.wrappers.add(frame);
    }
    const close = () => {
      if (frame.open !== true) return;
      frame.open = false;
      if (wrapper) state.wrappers.delete(frame);
    };
    // A request whose client went away no longer counts beside the others (`ownCall`), though its handler
    // may never settle (a body read that waits for bytes that will not come). It stays open: what its
    // handler still runs is still blocked.
    if (wrapper && signal && typeof signal.addEventListener === 'function') {
      const leave = () => state.wrappers.delete(frame);
      try {
        if (signal.aborted === true) leave();
        else signal.addEventListener('abort', leave, { once: true });
      } catch {
        // A signal that takes no listener: the request ends with `fn`.
      }
    }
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
  /** The probe request of a Next.js entry's request `req`, for events of its body; null without one. */
  define('entryFrame', entryFrame);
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
      requestContext: state.context !== null && !state.bareRequests,
      modules: state.modules.size,
      probes,
      conflicts: state.conflicts.size,
      rules: state.rules.map((c) => ({ id: c.id, ...(c.ruleClass !== null ? { class: c.ruleClass } : {}), ...(c.advisory !== null ? { advisory: c.advisory } : {}), action: c.action, mode: c.mode, phase: c.phase, probes: c.probes.size })),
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

function offerRuntime() {
  try {
    if (!Object.hasOwn(globalThis, PROVIDED_RUNTIME)) {
      Object.defineProperty(globalThis, PROVIDED_RUNTIME, { value: Object.freeze({ installProbeRuntime, validateProbeRules }), configurable: true });
    }
    return true;
  } catch {
    // A global scope that takes no new property: each guard loads the runtime itself.
    return false;
  }
}

/**
 * This runtime, offered to every guard in this global scope that reads the same probe contract (see
 * `load.js`): one that has not loaded the runtime itself uses this one, synchronously, rather than load its
 * own. Marked pure so that a bundle taking one function from this module does not keep all of it for this.
 */
export const PROBE_RUNTIME_OFFERED = /* @__PURE__ */ offerRuntime();
