// Patch rules: a declarative change to a call, made where a rule would otherwise block it.
//
// Many upstream fixes do not reject input: they normalise it (lower-case a path, trim a key, strip CR and
// LF), drop a key, fall back to a safe value or skip the work. A probe rule with `action: "patch"` does the
// same to the call it matches, from a closed set of operations:
//
//   delete          remove own keys of an object (`keys`, and the comma list in another field, `keys_from`),
//                   or entries of a fetch `Headers`
//   append          add an entry to a fetch `Headers`
//   set             write a JSON literal, another value of the call (`from`), or a generated value
//   rename          move an own key to another name
//   copy            replace an object with a shallow copy of it
//   merge           replace an object with a new one: its own keys and another object's, one side winning
//   filter          replace an array with one without the elements a check on each (`where`) holds for
//   rewrite         a string through fixed steps: lower, upper, trim, percent_decode, percent_encode,
//                   strip(pattern), collapse(char), cut_at(char), truncate(length), replace(pattern, with)
//   clamp           a number into min/max or through a bit mask; a string or array to a length
//   coerce          a value to another type where the conversion is exact: string, number, boolean, bytes
//   return          skip the body and return a value (at entry; never in a generator or a constructor)
//   callback_error  skip the body and call the function's own callback with an error
//
// At most four operations a rule, applied in order; `return` and `callback_error` come last. Operations on
// `return` (the return value) need return probes and a check on the return value.
//
// What a patch never does: evaluate rule text as code (the steps are this file's functions, a pattern is
// in the linear-time subset of `linear-regex.js` and a replacement is a literal with `$1`-`$9`); run an
// application's getter or setter, or a proxy's trap (it reads and writes own data properties, and a value
// behind an accessor, or a proxy, fails the patch); or change an object the caller owns unless the operation says `in_place: true`. By
// default it copies on write: the argument it changes is replaced by a shallow copy along the path, given
// to the function as the new parameter value. Only plain objects and arrays are copied; anything else
// (a class instance, a Map) can only be changed in place. `this` is only ever changed in place.
//
// Every operation is checked before anything is written: a type that does not match, a frozen object, a
// parameter the site cannot reassign, a spent budget, each fails the whole patch, which is then reported
// and the call runs unchanged; one at a limit on the input (too many keys to copy, text too long, the
// budget) is marked `limited`, and the runtime blocks on it in block mode, as on a check stopped at a
// bound. In monitor mode the patch is worked out the same way and reported with the
// values before and after (summarised, with secrets hidden), and nothing changes.
//
// Nothing here needs a Node built-in: patches run on edge runtimes as they do on Node.
import { chainReaches, compileItemCheck, isProxyValue, itemCheckProblem, parseCheckTarget, readPath, readProperty, UNREADABLE_VALUE } from './checks.js';
import { probePatternProblem, probeRegExp } from './linear-regex.js';
import { PROBE_CONTRACT } from './probe-contract.js';

export const PATCH_OPS = PROBE_CONTRACT.patch_ops;
export const REWRITE_STEPS = PROBE_CONTRACT.rewrite_steps;
export const PATCH_LIMITS = PROBE_CONTRACT.patch_limits;

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// The platform methods the Headers, copy, merge and filter operations call, taken when this module loads,
// so one an application replaced later is never the one called.
const apply = Reflect.apply;
const construct = Reflect.construct;
const objectKeys = Object.keys;
const ownDescriptor = Object.getOwnPropertyDescriptor;
const defineOwn = Object.defineProperty;
const protoOf = Object.getPrototypeOf;
const createObject = Object.create;
const isArray = Array.isArray;
const ownHas = Object.prototype.hasOwnProperty;
/** Whether a property descriptor is of data, read as its own field. */
const isData = (d) => apply(ownHas, d, ['value']);
/** An own, enumerable, writable data property `key` of `o` holding `value`, whatever its prototypes hold. */
const defineData = (o, key, value) => defineOwn(o, key, { __proto__: null, value, writable: true, enumerable: true, configurable: true });
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const COERCE_TYPES = ['string', 'number', 'boolean', 'bytes'];
const SET_TYPES = ['string', 'number', 'boolean', 'null', 'undefined', 'object', 'array', 'bytes'];
const GENERATORS = ['undefined', 'random_hex', 'random_words', 'random_bytes'];
// The most words or bytes a generator makes.
const MAX_RANDOM_LENGTH = 4096;
const LAST_OPS = new Set(['return', 'callback_error']);
// A header name: an HTTP token.
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
// A header value the platform keeps as it is: a byte string of tab, printable ASCII and 0x80-0xFF (the
// platform refuses any other character), no space at either end.
const HEADER_VALUE = /^(?:[\x21-\x7e\x80-\x9f\xa1-\xff](?:[\t\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\x9f\xa1-\xff])?)?$/;

// A fetch `Headers` is changed through its own methods, taken when this module loads, so a method an
// application replaced later is never the one called.
const HEADERS_METHODS = (() => {
  const proto = globalThis.Headers?.prototype;
  const own = (name) => {
    const d = proto ? Object.getOwnPropertyDescriptor(proto, name) : undefined;
    return d && typeof d.value === 'function' ? d.value : null;
  };
  const ctor = globalThis.Headers;
  const methods = { proto, has: own('has'), delete: own('delete'), append: own('append'), make: () => construct(ctor, []) };
  return methods.has && methods.delete && methods.append ? methods : null;
})();

/**
 * Whether `v` is a platform `Headers`. The platform's own `has` decides, but its brand check walks the
 * prototype chain, which would ask a proxy on it: so a proxy is none, and the chain is walked first, a
 * step at a time, and must reach `Headers.prototype` with no proxy on the way. An ordinary object stops
 * there, without a thrown error.
 */
function isHeaders(v) {
  if (HEADERS_METHODS === null || v === null || typeof v !== 'object' || isProxyValue(v)) return false;
  if (chainReaches(v, HEADERS_METHODS.proto) !== true) return false;
  try {
    apply(HEADERS_METHODS.has, v, ['a']);
    return true;
  } catch {
    return false;
  }
}

const FIELDS = {
  delete: ['op', 'at', 'keys', 'keys_from', 'in_place'],
  append: ['op', 'at', 'name', 'value', 'from', 'in_place'],
  set: ['op', 'at', 'value', 'from', 'generator', 'length', 'if_absent', 'type', 'in_place'],
  rename: ['op', 'at', 'from', 'to', 'in_place'],
  copy: ['op', 'at', 'in_place'],
  merge: ['op', 'at', 'from', 'keep', 'in_place'],
  filter: ['op', 'at', 'where', 'in_place'],
  rewrite: ['op', 'at', 'steps', 'in_place'],
  clamp: ['op', 'at', 'min', 'max', 'mask', 'max_length', 'in_place'],
  coerce: ['op', 'at', 'to', 'in_place'],
  return: ['op', 'value', 'from', 'generator', 'length', 'call'],
  callback_error: ['op', 'callback', 'code', 'message'],
};

const STEP_FIELDS = {
  lower: [], upper: [], trim: [], percent_decode: [], percent_encode: [],
  strip: ['pattern'], collapse: ['char'], cut_at: ['char'], truncate: ['length'], replace: ['pattern', 'with'],
};

// ---- validation ----

/**
 * A patch path: a check target without `*` or `**` (a patch reads and writes one value, and would take
 * either as a key), `args` or a key no object should be given.
 */
function pathProblem(at, name) {
  const target = parseCheckTarget(at);
  if (typeof target === 'string') return `${name}: ${target}`;
  if (target.source === 'args') return `${name} must name arg:<n>, this or return, not args`;
  if (target.path.some((s) => s === '*' || s === '**')) return `${name} cannot fan out with * or **`;
  if (target.path.some((s) => FORBIDDEN_KEYS.has(s))) return `${name} names a key a patch never touches`;
  return null;
}

function sourceProblem(op) {
  const sources = ['value', 'from', 'generator'].filter((k) => hasOwn(op, k));
  if (op.op === 'set' && sources.length !== 1) return 'set needs exactly one of value, from or generator';
  if (sources.length > 1) return `${op.op} takes at most one of value, from or generator`;
  if (hasOwn(op, 'value')) {
    let text;
    try {
      text = JSON.stringify(op.value);
    } catch {
      text = undefined;
    }
    if (text === undefined || text.length > PATCH_LIMITS.maxValueLength) return `value must be JSON of at most ${PATCH_LIMITS.maxValueLength} characters`;
  }
  if (hasOwn(op, 'from')) {
    const problem = pathProblem(op.from, 'from');
    if (problem) return problem;
  }
  if (hasOwn(op, 'generator') && !GENERATORS.includes(op.generator)) return `generator must be one of ${GENERATORS.join(', ')}`;
  if (op.generator === 'random_hex') {
    if (!Number.isInteger(op.length) || op.length < 1 || op.length > 64) return 'random_hex needs a length from 1 to 64';
  } else if (op.generator === 'random_words' || op.generator === 'random_bytes') {
    if (hasOwn(op, 'length') && (!Number.isInteger(op.length) || op.length < 1 || op.length > MAX_RANDOM_LENGTH)) {
      return `${op.generator} takes a length from 1 to ${MAX_RANDOM_LENGTH}, or none to match the value it replaces`;
    }
    if (op.op === 'return' && !hasOwn(op, 'length')) return `${op.generator} as a return value needs a length`;
  } else if (hasOwn(op, 'length')) return 'length is only for random_hex, random_words and random_bytes';
  return null;
}

function keyProblem(key, name) {
  if (typeof key !== 'string' || key === '' || key.length > 128) return `${name} must be a key of 1 to 128 characters`;
  if (FORBIDDEN_KEYS.has(key)) return `${name} names a key a patch never touches`;
  return null;
}

function stepProblem(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return 'a rewrite step must be an object';
  if (!REWRITE_STEPS.includes(step.fn)) return `rewrite step "${String(step.fn).slice(0, 32)}" is not one of ${REWRITE_STEPS.join(', ')}`;
  for (const key of Object.keys(step)) {
    if (key !== 'fn' && !STEP_FIELDS[step.fn].includes(key)) return `unknown field "${key.slice(0, 32)}" in rewrite step ${step.fn}`;
  }
  if (step.fn === 'strip' || step.fn === 'replace') {
    const why = probePatternProblem(step.pattern);
    if (why !== null) return `${step.fn} pattern ${why}`;
  }
  // Read as the runtime reads it, left to right: `$1`-`$9` and `$$` are tokens, and any other `$` is refused.
  if (step.fn === 'replace' && (typeof step.with !== 'string' || step.with.length > 256 || step.with.replace(/\$[1-9$]/g, '').includes('$'))) {
    return 'replace needs a literal of at most 256 characters, using only $1-$9 and $$';
  }
  if ((step.fn === 'collapse' || step.fn === 'cut_at') && (typeof step.char !== 'string' || step.char.length !== 1)) {
    return `${step.fn} needs a single character`;
  }
  if (step.fn === 'truncate' && !(Number.isInteger(step.length) && step.length >= 0 && step.length <= PATCH_LIMITS.maxTextLength)) {
    return 'truncate needs a length';
  }
  return null;
}

function opProblem(op, phase) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return 'a patch operation must be an object';
  if (!PATCH_OPS.includes(op.op)) return `patch op "${String(op.op).slice(0, 32)}" is not one of ${PATCH_OPS.join(', ')}`;
  for (const key of Object.keys(op)) {
    if (!FIELDS[op.op].includes(key)) return `unknown field "${key.slice(0, 32)}" in ${op.op}`;
  }
  if (hasOwn(op, 'in_place') && typeof op.in_place !== 'boolean') return 'in_place must be true or false';
  if (FIELDS[op.op].includes('at')) {
    const problem = pathProblem(op.at, 'at');
    if (problem) return problem;
    const target = parseCheckTarget(op.at);
    if (target.source === 'this' && op.in_place !== true) return 'a patch changes this only in place: set in_place: true';
    // `this` itself is never given a new value: only delete and rename work on it, inside the object.
    if (target.source === 'this' && target.path.length === 0 && !['delete', 'rename'].includes(op.op)) {
      return `${op.op} cannot replace this: name a property of it`;
    }
    if (target.path.length === 0 && ['delete', 'rename'].includes(op.op) && target.source === 'this' && op.in_place !== true) {
      return `${op.op} on this needs in_place: true`;
    }
  }
  switch (op.op) {
    case 'delete': {
      if (!hasOwn(op, 'keys') && !hasOwn(op, 'keys_from')) return 'delete needs keys, keys_from or both';
      if (hasOwn(op, 'keys')) {
        if (!Array.isArray(op.keys) || op.keys.length === 0 || op.keys.length > PATCH_LIMITS.maxDeleteKeys) return `keys must list 1 to ${PATCH_LIMITS.maxDeleteKeys} keys`;
        for (const key of op.keys) {
          const problem = keyProblem(key, 'keys');
          if (problem) return problem;
        }
      }
      if (hasOwn(op, 'keys_from')) return pathProblem(op.keys_from, 'keys_from');
      return null;
    }
    case 'append':
      if (op.in_place !== true) return 'append changes a Headers in place: set in_place: true';
      if (typeof op.name !== 'string' || !HEADER_NAME.test(op.name)) return 'name must be a header name (an HTTP token of at most 128 characters)';
      if (hasOwn(op, 'value') === hasOwn(op, 'from')) return 'append needs exactly one of value or from';
      if (hasOwn(op, 'value') && (typeof op.value !== 'string' || op.value.length > PATCH_LIMITS.maxValueLength || !HEADER_VALUE.test(op.value))) {
        return `value must be a header value of at most ${PATCH_LIMITS.maxValueLength} characters`;
      }
      return hasOwn(op, 'from') ? pathProblem(op.from, 'from') : null;
    case 'set':
      if (hasOwn(op, 'if_absent') && typeof op.if_absent !== 'boolean') return 'if_absent must be true or false';
      if (hasOwn(op, 'type') && !SET_TYPES.includes(op.type)) return `type must be one of ${SET_TYPES.join(', ')}`;
      return sourceProblem(op);
    case 'copy':
      return null;
    case 'filter': {
      if (op.where === null || typeof op.where !== 'object' || Array.isArray(op.where)) return 'filter needs where, a check on each element (item)';
      const problem = itemCheckProblem(op.where, phase);
      return problem ? `where: ${problem}` : null;
    }
    case 'merge':
      if (hasOwn(op, 'keep') && op.keep !== 'at' && op.keep !== 'from') return 'keep must be at or from';
      return pathProblem(op.from, 'from');
    case 'rename':
      return keyProblem(op.from, 'from') ?? keyProblem(op.to, 'to') ?? (op.from === op.to ? 'rename needs two different keys' : null);
    case 'rewrite': {
      if (!Array.isArray(op.steps) || op.steps.length === 0 || op.steps.length > PATCH_LIMITS.maxSteps) return `steps must list 1 to ${PATCH_LIMITS.maxSteps} steps`;
      for (const step of op.steps) {
        const problem = stepProblem(step);
        if (problem) return problem;
      }
      return null;
    }
    case 'clamp': {
      const given = ['min', 'max', 'mask', 'max_length'].filter((k) => hasOwn(op, k));
      if (given.length === 0) return 'clamp needs min, max, mask or max_length';
      for (const k of ['min', 'max']) if (hasOwn(op, k) && !Number.isFinite(op[k])) return `${k} must be a number`;
      if (hasOwn(op, 'min') && hasOwn(op, 'max') && op.min > op.max) return 'min is above max';
      if (hasOwn(op, 'mask') && !(Number.isInteger(op.mask) && op.mask >= 0 && op.mask <= 0x7fffffff)) return 'mask must be a non-negative 31-bit integer';
      if (hasOwn(op, 'max_length') && !(Number.isInteger(op.max_length) && op.max_length >= 0)) return 'max_length must be a non-negative integer';
      if (hasOwn(op, 'max_length') && given.length > 1) return 'max_length is for strings and arrays, and cannot be combined with min, max or mask';
      return null;
    }
    case 'coerce':
      return COERCE_TYPES.includes(op.to) ? null : `to must be one of ${COERCE_TYPES.join(', ')}`;
    case 'return':
      if (hasOwn(op, 'call')) {
        // What the fixed version returns: the continuation it was handed (`return next()`).
        if (typeof op.call !== 'string' || !/^arg:\d{1,2}$/.test(op.call)) return 'call must name an argument, arg:<n>';
        if (['value', 'from', 'generator', 'length'].some((k) => hasOwn(op, k))) return 'return takes call or one of value, from or generator';
        return null;
      }
      return sourceProblem(op);
    case 'callback_error': {
      if (typeof op.callback !== 'string' || !/^arg:\d{1,2}$/.test(op.callback)) return 'callback must name an argument, arg:<n>';
      if (typeof op.message !== 'string' || op.message.length > 256) return 'callback_error needs a message of at most 256 characters';
      if (hasOwn(op, 'code') && (typeof op.code !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(op.code))) return 'code must be a short identifier';
      return null;
    }
  }
  return null;
}

/**
 * Why a rule's patch cannot be used, or null. `phase` is the check's: `exit` when it reads the return
 * value, when every operation must work on the return value too.
 */
export function patchProblem(patch, phase) {
  if (!Array.isArray(patch) || patch.length === 0 || patch.length > PATCH_LIMITS.maxOps) return `patch must list 1 to ${PATCH_LIMITS.maxOps} operations`;
  for (let i = 0; i < patch.length; i++) {
    const problem = opProblem(patch[i], phase);
    if (problem) return `patch[${i}]: ${problem}`;
    const op = patch[i];
    if (LAST_OPS.has(op.op) && i !== patch.length - 1) return `patch[${i}]: ${op.op} must be the last operation`;
    const writesReturn = typeof op.at === 'string' && op.at.startsWith('return');
    // A rename's `from` is a key, not a path.
    const readsReturn = op.op !== 'rename' && typeof op.from === 'string' && op.from.startsWith('return');
    if (phase.exit) {
      if (LAST_OPS.has(op.op)) return `patch[${i}]: ${op.op} is only for a check on the arguments, before the body runs`;
      if (!writesReturn || (op.op === 'delete' && typeof op.keys_from === 'string' && !op.keys_from.startsWith('return'))) {
        return `patch[${i}]: with a check on the return value, a patch changes the return value only`;
      }
    } else if (writesReturn || readsReturn || (typeof op.keys_from === 'string' && op.keys_from.startsWith('return'))) {
      return `patch[${i}]: changing the return value needs a check on the return value`;
    }
  }
  // A copy is made from the caller's object as it stands, so an in-place write to the same value would
  // reach the caller and never the function: one value is changed one way.
  const ways = new Map();
  for (let i = 0; i < patch.length; i++) {
    if (typeof patch[i].at !== 'string') continue;
    const t = parseCheckTarget(patch[i].at);
    const root = t.source === 'arg' ? `arg:${t.index}` : t.source;
    const way = patch[i].in_place === true;
    if (ways.has(root) && ways.get(root) !== way) return `patch[${i}]: ${root} is changed both in place and on a copy; use in_place on every operation on it, or on none`;
    ways.set(root, way);
  }
  return null;
}

// ---- running ----

/** A `g` copy of an accepted pattern, for every match; null when the pattern is not accepted. */
function globalPattern(pattern) {
  const re = probeRegExp(pattern);
  if (re === null) return null;
  return re.global ? re : new RegExp(re.source, `${re.flags}g`);
}

class PatchFailure extends Error {}

/** The first `n` elements of an array, read as own data: an index with a getter fails, and is not run. */
function copyElements(array, n, spend) {
  const copy = new Array(n);
  for (let i = 0; i < n; i++) {
    spend();
    const d = Object.getOwnPropertyDescriptor(array, i);
    if (d === undefined) continue;
    if (!hasOwn(d, 'value')) fail('the array has an accessor, so it can only be changed in place');
    copy[i] = d.value;
  }
  return copy;
}
const fail = (reason) => {
  throw new PatchFailure(reason);
};

/** A failure at one of the patch's limits on its input: the runtime treats it as a check stopped at a bound. */
const failAtLimit = (reason) => {
  const failure = new PatchFailure(reason);
  failure.limited = true;
  throw failure;
};

/** What a site's descriptor (see the transform) says about parameter `i`. */
function assignable(descriptor, i) {
  if (typeof descriptor !== 'string') return false;
  for (let k = 1; k < descriptor.length; k++) {
    const c = descriptor[k];
    if (c === '+') return i >= k - 1;
    if (c === '*') return i >= k - 1;
    if (k - 1 === i) return c === '1';
  }
  return false;
}

const typeName = (v) => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (ArrayBuffer.isView(v)) return 'bytes';
  return typeof v;
};

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Secure random 32-bit words (signed, as word arrays hold them) or bytes. Without a length, as many as the
 * value replaced has; bytes replacing a Buffer are a Buffer.
 */
function randomValues(generator, length, current) {
  const words = generator === 'random_words';
  let n = length;
  if (n === undefined) {
    if (words ? !Array.isArray(current) : !ArrayBuffer.isView(current)) return { error: `${generator} without a length replaces ${words ? 'an array' : 'binary data'}` };
    n = words ? current.length : current.byteLength;
    if (n > MAX_RANDOM_LENGTH) return { error: `${generator} makes at most ${MAX_RANDOM_LENGTH}` };
  }
  if (words) {
    const out = new Int32Array(n);
    globalThis.crypto.getRandomValues(out);
    return { value: Array.from(out) };
  }
  const bytes = new Uint8Array(n);
  globalThis.crypto.getRandomValues(bytes);
  const B = globalThis.Buffer;
  return { value: B && current instanceof B ? B.from(bytes.buffer, 0, n) : bytes };
}

function randomHex(length) {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  globalThis.crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out.slice(0, length);
}

// ---- summaries for reports ----

const SENSITIVE = /pass|secret|token|auth|cookie|session|signature|credential|private|key/i;
// Text that carries a secret whatever it is called: a named credential (`access_token=`, `password:`),
// a bearer credential, or a JSON Web Token.
const SECRET_TEXT = /(?:pass|secret|token|auth|session|signature|credential|api[_-]?key)[\w-]{0,16}["']?\s*[=:]|\bbearer\s|\beyJ[\w-]{8,}\./i;

/**
 * A short description of a value for a report: its type and size, never its text or digits, which may be
 * a secret whatever it is called; a value whose name, source or text says it is one is marked as such.
 * Booleans, null and undefined are shown as they are.
 */
export function summarise(value, name = '', from = '') {
  const hidden = SENSITIVE.test(name) || SENSITIVE.test(from) || (typeof value === 'string' && SECRET_TEXT.test(value.slice(0, 4096)));
  const t = typeName(value);
  let text;
  if (t === 'string') text = hidden ? `[hidden string, ${value.length} characters]` : `string(${value.length})`;
  else if (t === 'number' || t === 'bigint') text = hidden ? `[hidden ${t}]` : t;
  else if (t === 'boolean' || t === 'undefined' || t === 'null') text = String(value);
  else if (t === 'array') text = `array(${value.length})`;
  else if (t === 'bytes') text = `bytes(${value.byteLength})`;
  else if (t === 'function') text = 'function';
  else if (t === 'object') {
    let keys = [];
    try {
      for (const k in value) {
        if (!hasOwn(value, k)) continue;
        keys.push(k.length > 32 ? `${k.slice(0, 32)}…` : k);
        if (keys.length > 8) break;
      }
    } catch {
      keys = ['?'];
    }
    text = `object{${keys.slice(0, 8).join(',')}${keys.length > 8 ? ',…' : ''}}`;
  } else text = t;
  return text.length > PATCH_LIMITS.maxSummary ? `${text.slice(0, PATCH_LIMITS.maxSummary - 1)}…` : text;
}

// ---- rewrite steps ----

function rewriteStep(text, step) {
  switch (step.fn) {
    case 'lower':
      return text.toLowerCase();
    case 'upper':
      return text.toUpperCase();
    case 'trim':
      return text.trim();
    case 'percent_decode':
      try {
        return decodeURIComponent(text);
      } catch {
        return fail('the text is not valid percent-encoding');
      }
    case 'percent_encode':
      try {
        return encodeURIComponent(text);
      } catch {
        return fail('the text has a lone surrogate');
      }
    case 'collapse': {
      const c = step.char;
      let out = '';
      for (let i = 0; i < text.length; i++) if (!(text[i] === c && out.endsWith(c))) out += text[i];
      return out;
    }
    case 'cut_at': {
      const at = text.indexOf(step.char);
      return at === -1 ? text : text.slice(0, at);
    }
    case 'truncate':
      return text.length > step.length ? text.slice(0, step.length) : text;
    case 'strip':
    case 'replace': {
      const re = globalPattern(step.pattern);
      // Validated when the rule was read; a pattern refused here fails the patch rather than run as text.
      if (re === null) return fail('the pattern is not accepted');
      let count = 0;
      const out = text.replace(re, (...m) => {
        if (++count > PATCH_LIMITS.maxReplaceMatches) failAtLimit(`more than ${PATCH_LIMITS.maxReplaceMatches} matches`);
        if (step.fn === 'strip') return '';
        return step.with.replace(/\$([1-9$])/g, (_, d) => (d === '$' ? '$' : typeof m[Number(d)] === 'string' ? m[Number(d)] : ''));
      });
      return out;
    }
  }
  return fail('unknown step');
}

// ---- compile ----

/**
 * Compile a validated patch into `{ run(call) }`. `run` works the whole patch out on copies and returns
 * `{ changes, args, value, exit, callback, commit }`, or throws `PatchFailure` with the reason; nothing
 * the caller can see changes until the caller commits. `call` is `{ args, self, ret, site, budget }`.
 */
export function compilePatch(patch) {
  const ops = patch.map((op) => {
    const compiled = { ...op };
    if (typeof op.at === 'string') compiled.target = parseCheckTarget(op.at);
    if (typeof op.from === 'string' && op.op !== 'rename') compiled.source = parseCheckTarget(op.from);
    if (typeof op.keys_from === 'string') compiled.keysFrom = parseCheckTarget(op.keys_from);
    if (hasOwn(op, 'value')) compiled.json = JSON.stringify(op.value);
    if (op.op === 'filter') compiled.keep = compileItemCheck(op.where);
    if (op.op === 'callback_error') compiled.callbackIndex = Number(op.callback.slice(4));
    if (op.op === 'return' && typeof op.call === 'string') compiled.callIndex = Number(op.call.slice(4));
    return compiled;
  });
  return { run: (call) => runPatch(ops, call) };
}

function runPatch(ops, call) {
  const { args, self, site, budget } = call;
  const state = {
    args: null,
    ret: call.ret,
    retChanged: false,
    copies: new Map(),
    writes: [],
    // The Headers changes among them, tried on a Headers of the patch's own before any write is made.
    headerCalls: [],
    // In-place writes made so far, by object and key, so a later operation reads what an earlier one wrote.
    pending: new Map(),
    changes: [],
    exit: null,
    callback: null,
  };
  const spendOne = () => {
    if (--budget.left < 0) failAtLimit('the patch went over its budget');
  };
  // Entries this patch removes from or adds to each Headers, by lower-case name, so a later operation
  // sees them; and the Headers already found writable.
  const headerEdits = new Map();
  const editsOf = (h) => {
    let edits = headerEdits.get(h);
    if (edits === undefined) {
      // A Headers the platform keeps immutable (a fetched response's) throws on any change, the guard
      // before the name: removing a name it does not hold finds out without changing it.
      const probe = 'x-patch-writable-check';
      let writable = false;
      try {
        writable = !apply(HEADERS_METHODS.has, h, [probe]);
        if (writable) apply(HEADERS_METHODS.delete, h, [probe]);
      } catch {
        writable = false;
      }
      if (!writable) fail('the Headers cannot be changed');
      headerEdits.set(h, (edits = new Map()));
    }
    return edits;
  };
  const headerHas = (h, name) => {
    const edit = headerEdits.get(h)?.get(name);
    if (edit !== undefined) return edit !== DELETED;
    try {
      return apply(HEADERS_METHODS.has, h, [name]) === true;
    } catch {
      return fail(`${name} is not a header name`);
    }
  };
  /** A change to a Headers, made through the platform's own method at commit. */
  const headerWrite = (h, method, name, value) => {
    const edits = editsOf(h);
    edits.set(name, method === 'delete' ? DELETED : true);
    const callArgs = method === 'delete' ? [name] : [name, value];
    state.headerCalls.push({ method, callArgs });
    state.writes.push(() => {
      // Tried first at commit (see `rehearse`): a platform that still refuses fails the patch, reported.
      try {
        apply(HEADERS_METHODS[method], h, callArgs);
      } catch {
        fail(`the platform refused to ${method} ${name}`);
      }
    });
  };
  const rootOf = (target) => {
    if (target.source === 'arg') {
      const list = state.args ?? args;
      return list == null || target.index >= list.length ? undefined : list[target.index];
    }
    return target.source === 'this' ? self : state.ret;
  };
  const setRoot = (target, value) => {
    if (target.source === 'arg') {
      if (!assignable(site, target.index)) fail(`parameter ${target.index} cannot be given a new value at this probe (a destructured parameter, or a build without patch sites)`);
      // Past its parameters, a site that passes `arguments` takes new values into that object, and only
      // for arguments the call has.
      if (site.endsWith('*') && target.index >= site.length - 2 && (args == null || target.index >= args.length)) {
        fail(`the call has no argument ${target.index} to give a new value`);
      }
      if (state.args === null) {
        if (args == null || args.length > PATCH_LIMITS.maxCopyLength) failAtLimit('too many arguments to copy');
        state.args = Array.prototype.slice.call(args);
      }
      while (state.args.length <= target.index) state.args.push(undefined);
      state.args[target.index] = value;
    } else if (target.source === 'return') {
      state.ret = value;
      state.retChanged = true;
    } else fail('this cannot be replaced');
  };
  const copyOf = (value) => {
    const known = state.copies.get(value);
    if (known) return known;
    // A proxy is never read or changed: its traps could copy, keep or drop a write otherwise than they say.
    if (isProxyValue(value)) fail('a proxy is never copied or changed');
    let copy;
    if (Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype) {
      if (value.length > PATCH_LIMITS.maxCopyLength) failAtLimit('the array is too long to copy');
      copy = copyElements(value, value.length, spendOne);
    } else if (isPlainObject(value)) {
      const keys = Reflect.ownKeys(value);
      if (keys.length > PATCH_LIMITS.maxCopyKeys) failAtLimit('the object has too many keys to copy');
      copy = Object.create(Object.getPrototypeOf(value));
      for (const key of keys) {
        spendOne();
        const d = Object.getOwnPropertyDescriptor(value, key);
        if (!d || !hasOwn(d, 'value')) fail('the object has an accessor, so it can only be changed in place');
        Object.defineProperty(copy, key, { value: d.value, writable: true, enumerable: d.enumerable, configurable: true });
      }
    } else {
      fail(`a ${typeName(value)} that is not a plain object or array can only be changed in place (in_place: true)`);
    }
    state.copies.set(value, copy);
    state.copies.set(copy, copy);
    return copy;
  };
  const isCopy = (o) => state.copies.get(o) === o;
  const DELETED = state;
  /** A property as the operations so far left it: a copy's own data, or the caller's object with pending writes. */
  const current = (o, key) => {
    if (isCopy(o)) return ownData(o, key);
    const written = state.pending.get(o);
    if (written !== undefined && written.has(key)) {
      const v = written.get(key);
      return v === DELETED ? undefined : v;
    }
    return readProperty(o, key, budget);
  };
  const has = (o, key) => {
    if (isCopy(o)) return hasOwn(o, key);
    const written = state.pending.get(o);
    if (written !== undefined && written.has(key)) return written.get(key) !== DELETED;
    return hasOwn(o, key);
  };
  const remember = (o, key, value) => {
    let written = state.pending.get(o);
    if (written === undefined) state.pending.set(o, (written = new Map()));
    written.set(key, value);
  };
  /** The object at `path` (all of it), copied along the way unless in place; the root rewired to the copy. */
  const objectAt = (target, path, inPlace) => {
    let value = rootOf(target);
    if (value === null || typeof value !== 'object') {
      if (path.length === 0) fail(`${target.source === 'arg' ? `argument ${target.index}` : target.source} is not an object`);
    }
    if (isProxyValue(value)) fail(`${target.source === 'arg' ? `argument ${target.index}` : target.source} is a proxy, which is never changed`);
    if (!inPlace) {
      if (value === null || typeof value !== 'object') fail('not an object');
      const copy = copyOf(value);
      if (copy !== value) setRoot(target, copy);
      value = copy;
    }
    for (const segment of path) {
      spendOne();
      const child = current(value, segment);
      if (child === UNREADABLE_VALUE) fail(`${segment} is behind an accessor`);
      if (child === null || typeof child !== 'object') fail(`${segment} is not an object`);
      if (isProxyValue(child)) fail(`${segment} is a proxy, which is never changed`);
      if (inPlace) value = child;
      else {
        const copy = copyOf(child);
        if (copy !== child) writeNow(value, segment, copy);
        value = copy;
      }
    }
    return value;
  };
  const ownData = (o, key) => {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d === undefined) return undefined;
    return hasOwn(d, 'value') ? d.value : UNREADABLE_VALUE;
  };
  const writeNow = (o, key, value) => {
    Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
  };
  /** A write into an object: now on a copy, at commit on an object the caller holds, once checked. */
  const write = (o, key, value) => {
    if (isCopy(o)) return writeNow(o, key, value);
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d !== undefined && !(hasOwn(d, 'value') && d.writable)) fail(`${String(key)} is not a writable data property`);
    if (d === undefined && !Object.isExtensible(o)) fail('the object takes no new keys');
    remember(o, key, value);
    state.writes.push(() => {
      if (d === undefined) Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
      else Object.defineProperty(o, key, { value });
    });
  };
  const remove = (o, key) => {
    if (isCopy(o)) {
      delete o[key];
      return;
    }
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d !== undefined && !d.configurable) fail(`${String(key)} cannot be removed`);
    remember(o, key, DELETED);
    state.writes.push(() => {
      delete o[key];
    });
  };
  /** The slot an operation writes: its current value, and how to write it. */
  const slotAt = (op) => {
    const { target } = op;
    if (target.path.length === 0) {
      return { name: op.at, current: rootOf(target), present: true, set: (v) => setRoot(target, v) };
    }
    const parent = objectAt(target, target.path.slice(0, -1), op.in_place === true);
    const key = target.path[target.path.length - 1];
    const value = current(parent, key);
    if (value === UNREADABLE_VALUE) fail(`${key} is behind an accessor`);
    return { name: key, current: value, present: has(parent, key), set: (v) => write(parent, key, v) };
  };
  /** The value at a target as the operations so far left it. */
  const valueAt = (target, name) => {
    let v = rootOf(target);
    for (const segment of target.path) {
      spendOne();
      v = v !== null && typeof v === 'object' ? current(v, segment) : readPath(v, [segment], budget);
      if (v === UNREADABLE_VALUE) fail(`${name} is behind an accessor`);
    }
    return v;
  };
  const valueOf = (op, current) => {
    if (op.json !== undefined) return JSON.parse(op.json);
    if (op.source !== undefined) return valueAt(op.source, op.from);
    if (op.generator === 'random_hex') return randomHex(op.length);
    if (op.generator === 'random_words' || op.generator === 'random_bytes') {
      const made = randomValues(op.generator, op.length, current);
      if (made.error) fail(made.error);
      return made.value;
    }
    return undefined;
  };
  const changed = (op, name, before, after) => {
    state.changes.push({ op: op.op, at: op.at ?? op.callback ?? 'call', before: summarise(before, name), after: summarise(after, name, op.from) });
  };

  for (const op of ops) {
    spendOne();
    switch (op.op) {
      case 'delete': {
        // The list of names is read before anything is removed: it is often in a key the operation removes.
        const list = op.keysFrom === undefined ? undefined : valueAt(op.keysFrom, op.keys_from);
        const o = objectAt(op.target, op.target.path, op.in_place === true);
        const removed = [];
        if (isHeaders(o)) {
          // A Headers names its entries without case: the names in `keys` and in the list, each a header name.
          const names = (op.keys ?? []).map((k) => k.toLowerCase());
          if (op.keysFrom !== undefined) {
            if (typeof list === 'string') {
              if (list.length > PATCH_LIMITS.maxTextLength) fail(`${op.keys_from} is too long`);
              const listed = list.split(',').map((t) => t.trim().toLowerCase()).filter((t) => HEADER_NAME.test(t));
              if (listed.length > PATCH_LIMITS.maxDeleteKeys) fail(`${op.keys_from} names more than ${PATCH_LIMITS.maxDeleteKeys} keys`);
              names.push(...listed);
            } else if (list !== undefined && list !== null) fail(`${op.keys_from} is not a string`);
          }
          for (const name of new Set(names)) {
            spendOne();
            if (!HEADER_NAME.test(name) || !headerHas(o, name)) continue;
            headerWrite(o, 'delete', name);
            removed.push(name);
          }
          if (removed.length > 0) state.changes.push({ op: 'delete', at: op.at, before: summarise(removed.join(',')), after: '(removed)' });
          break;
        }
        for (const key of op.keys ?? []) {
          spendOne();
          if (has(o, key)) {
            remove(o, key);
            removed.push(key);
          }
        }
        if (op.keysFrom !== undefined) {
          if (typeof list === 'string') {
            const names = list.split(',').map((t) => t.trim().toLowerCase()).filter((t) => t !== '' && !FORBIDDEN_KEYS.has(t));
            if (names.length > PATCH_LIMITS.maxDeleteKeys) failAtLimit(`${op.keys_from} names more than ${PATCH_LIMITS.maxDeleteKeys} keys`);
            const wanted = new Set(names);
            let seen = 0;
            for (const key in o) {
              if (!hasOwn(o, key)) continue;
              if (++seen > PATCH_LIMITS.maxCopyKeys) failAtLimit('the object has too many keys');
              spendOne();
              if (wanted.has(key.toLowerCase()) && has(o, key)) {
                remove(o, key);
                removed.push(key);
              }
            }
          } else if (list !== undefined && list !== null) fail(`${op.keys_from} is not a string`);
        }
        if (removed.length > 0) state.changes.push({ op: 'delete', at: op.at, before: summarise(removed.join(',')), after: '(removed)' });
        break;
      }
      case 'append': {
        const o = objectAt(op.target, op.target.path, true);
        if (!isHeaders(o)) fail(`${op.at} is not a Headers`);
        const value = op.json !== undefined ? JSON.parse(op.json) : valueAt(op.source, op.from);
        if (typeof value !== 'string' || value.length > PATCH_LIMITS.maxValueLength || !HEADER_VALUE.test(value)) fail('the value is not a header value');
        const name = op.name.toLowerCase();
        headerWrite(o, 'append', name, value);
        state.changes.push({ op: 'append', at: op.at, before: summarise(name), after: summarise(value, name, op.from) });
        break;
      }
      case 'set': {
        const slot = slotAt(op);
        if (op.if_absent === true && slot.present && slot.current !== undefined) break;
        const value = valueOf(op, slot.current);
        const want = op.type ?? (slot.current === undefined ? null : typeName(slot.current));
        if (want !== null && typeName(value) !== want) fail(`the new value is a ${typeName(value)}, not a ${want}`);
        slot.set(value);
        changed(op, slot.name, slot.current, value);
        break;
      }
      case 'copy':
      case 'merge': {
        // Reads the other object first: it may be one this operation replaces.
        const other = op.op === 'merge' ? valueAt(op.source, op.from) : undefined;
        const slot = slotAt(op);
        const mine = slot.current;
        if (op.op === 'copy' && (mine === undefined || mine === null)) break;
        if (op.op === 'merge' && (other === undefined || other === null)) break;
        // The new object has the prototype kind of the one it replaces (of `from` where `at` holds none):
        // an object without a prototype stays one, so a key it lacks is not then found on Object.prototype.
        const kind = mine !== undefined && mine !== null ? mine : other;
        const bare = typeof kind === 'object' && !isProxyValue(kind) && protoOf(kind) === null;
        const merged = bare ? createObject(null) : {};
        let keys = 0;
        // Own enumerable string keys, as an object spread takes them, the winning side last.
        const take = (o, name) => {
          if (o === undefined || o === null) return;
          // A proxy's traps are the application's code: it is never asked for its keys.
          if (isProxyValue(o) || !isPlainObject(o)) fail(`${name} is a ${typeName(o)}, not a plain object`);
          const own = objectKeys(o);
          if ((keys += own.length) > PATCH_LIMITS.maxCopyKeys) fail(`more than ${PATCH_LIMITS.maxCopyKeys} keys to merge`);
          for (let k = 0; k < own.length; k++) {
            spendOne();
            const d = ownDescriptor(o, own[k]);
            if (!d || !isData(d)) fail(`${name} has an accessor`);
            defineData(merged, own[k], d.value);
          }
        };
        if (op.op === 'copy' || op.keep === 'from') {
          take(mine, op.at);
          take(other, op.from);
        } else {
          take(other, op.from);
          take(mine, op.at);
        }
        slot.set(merged);
        changed(op, slot.name, mine, merged);
        break;
      }
      case 'filter': {
        const slot = slotAt(op);
        const list = slot.current;
        if (list === undefined || list === null) break;
        if (isProxyValue(list) || !isArray(list) || protoOf(list) !== Array.prototype) fail(`${op.at} is a ${typeName(list)}, not an array`);
        if (list.length > PATCH_LIMITS.maxCopyLength) fail('the array is too long to filter');
        const kept = [];
        for (let i = 0; i < list.length; i++) {
          spendOne();
          const d = ownDescriptor(list, i);
          // A hole is skipped, as Array.prototype.filter skips it: the new array has none.
          if (d === undefined) continue;
          if (!isData(d)) fail('the array has an accessor');
          const item = d.value;
          // An element the check cannot decide is not dropped on a guess: the whole patch fails instead.
          const drop = op.keep(item, state.args ?? args, self, state.ret, budget);
          if (drop === undefined) fail(`the check on element ${i} could not finish`);
          if (drop !== true) defineData(kept, kept.length, item);
        }
        if (kept.length !== list.length) {
          slot.set(kept);
          changed(op, slot.name, list, kept);
        }
        break;
      }
      case 'rename': {
        const o = objectAt(op.target, op.target.path, op.in_place === true);
        if (!has(o, op.from)) break;
        if (has(o, op.to)) fail(`${op.to} is already there`);
        const value = current(o, op.from);
        if (value === UNREADABLE_VALUE) fail(`${op.from} is behind an accessor`);
        write(o, op.to, value);
        remove(o, op.from);
        state.changes.push({ op: 'rename', at: op.at, before: summarise(op.from), after: summarise(op.to) });
        break;
      }
      case 'rewrite': {
        const slot = slotAt(op);
        if (slot.current === undefined) break;
        if (typeof slot.current !== 'string') fail(`${op.at} is a ${typeName(slot.current)}, not a string`);
        if (slot.current.length > PATCH_LIMITS.maxTextLength) failAtLimit(`${op.at} is longer than ${PATCH_LIMITS.maxTextLength} characters`);
        let text = slot.current;
        for (const step of op.steps) {
          budget.left -= 1 + (text.length >> 6);
          if (budget.left < 0) failAtLimit('the patch went over its budget');
          text = rewriteStep(text, step);
          if (text.length > PATCH_LIMITS.maxTextLength) failAtLimit(`${op.at} would be longer than ${PATCH_LIMITS.maxTextLength} characters`);
        }
        if (text !== slot.current) {
          slot.set(text);
          changed(op, slot.name, slot.current, text);
        }
        break;
      }
      case 'clamp': {
        const slot = slotAt(op);
        const v = slot.current;
        if (v === undefined) break;
        let next = v;
        if (hasOwn(op, 'max_length')) {
          if (typeof v === 'string') next = v.length > op.max_length ? v.slice(0, op.max_length) : v;
          else if (Array.isArray(v)) next = v.length > op.max_length ? copyElements(v, op.max_length, spendOne) : v;
          else fail(`${op.at} is a ${typeName(v)}, not a string or array`);
        } else {
          if (typeof v !== 'number' || Number.isNaN(v)) fail(`${op.at} is a ${typeName(v)}, not a number`);
          if (hasOwn(op, 'mask')) {
            if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) fail(`${op.at} is not a non-negative integer, which a mask needs`);
            next = (next & op.mask) >>> 0;
          }
          if (hasOwn(op, 'min') && next < op.min) next = op.min;
          if (hasOwn(op, 'max') && next > op.max) next = op.max;
        }
        if (next !== v) {
          slot.set(next);
          changed(op, slot.name, v, next);
        }
        break;
      }
      case 'coerce': {
        const slot = slotAt(op);
        const v = slot.current;
        const next = coerce(v, op.to);
        if (next !== v) {
          slot.set(next);
          changed(op, slot.name, v, next);
        }
        break;
      }
      case 'return': {
        if (typeof site !== 'string' || site[0] !== 'R') fail('this call cannot return early (a generator, a constructor, a function called with new, or a build without patch sites)');
        if (op.callIndex !== undefined) {
          // The function the caller passed: an earlier operation's new value for that argument is not called.
          const fn = args == null ? undefined : args[op.callIndex];
          if (typeof fn !== 'function') fail(`${op.call} is not a function`);
          state.exit = { call: fn };
          state.changes.push({ op: 'return', at: 'call', before: '(body)', after: `${op.call}()` });
          break;
        }
        const value = valueOf(op);
        state.exit = { value };
        state.changes.push({ op: 'return', at: 'call', before: '(body)', after: summarise(value, '', op.from) });
        break;
      }
      case 'callback_error': {
        if (typeof site !== 'string' || site[0] !== 'R') fail('this call cannot return early (a generator, a constructor, a function called with new, or a build without patch sites)');
        // The callback the caller passed: an earlier operation's new value for that argument is not called.
        const fn = args == null ? undefined : args[op.callbackIndex];
        if (typeof fn !== 'function') fail(`${op.callback} is not a function`);
        const error = new Error(op.message);
        if (op.code !== undefined) error.code = op.code;
        state.exit = { value: undefined };
        state.callback = { fn, error };
        state.changes.push({ op: 'callback_error', at: op.callback, before: '(body)', after: `error ${op.code ?? ''}`.trim() });
        break;
      }
    }
  }
  return {
    changes: state.changes,
    args: state.args,
    ret: state.retChanged ? { value: state.ret } : null,
    exit: state.exit,
    callback: state.callback,
    commit() {
      if (state.headerCalls.length > 0) rehearse(state.headerCalls);
      for (const w of state.writes) w();
    },
  };
}

/**
 * Makes every Headers change of a patch on a new, empty Headers first, through the same platform methods:
 * a name or value the platform refuses fails the patch before any of its writes is made.
 */
function rehearse(calls) {
  let scratch;
  try {
    scratch = HEADERS_METHODS.make();
  } catch {
    fail('no Headers to try the changes on');
  }
  for (const { method, callArgs } of calls) {
    try {
      apply(HEADERS_METHODS[method], scratch, callArgs);
    } catch {
      fail(`the platform refuses to ${method} ${callArgs[0]}`);
    }
  }
}

/** Exact conversions only: anything else fails the patch rather than guess. */
function coerce(v, to) {
  const t = typeName(v);
  if (v === undefined) return v;
  if (to === 'string') {
    if (t === 'string') return v;
    if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
    return fail(`a ${t} has no exact string form`);
  }
  if (to === 'number') {
    if (t === 'number') return v;
    if (t === 'string' && /^-?(?:0|[1-9]\d{0,15})(?:\.\d{1,15})?$/.test(v)) return Number(v);
    if (t === 'boolean') return v ? 1 : 0;
    return fail(`a ${t} is not a decimal number`);
  }
  if (to === 'boolean') {
    if (t === 'boolean') return v;
    if (v === 'true' || v === '1' || v === 1) return true;
    if (v === 'false' || v === '0' || v === 0) return false;
    return fail(`a ${t} is not true or false`);
  }
  // bytes: an array of byte values becomes bytes; other values are left to the function.
  if (t === 'bytes') return v;
  if (t !== 'array') return fail(`a ${t} is not a list of bytes`);
  if (v.length > PATCH_LIMITS.maxCopyLength) return failAtLimit('the array is too long to convert');
  const out = typeof globalThis.Buffer === 'function' && typeof globalThis.Buffer.alloc === 'function' ? globalThis.Buffer.alloc(v.length) : new Uint8Array(v.length);
  for (let i = 0; i < v.length; i++) {
    const b = v[i];
    if (!(Number.isInteger(b) && b >= 0 && b <= 255)) return fail(`element ${i} is not a byte`);
    out[i] = b;
  }
  return out;
}

export { PatchFailure };
