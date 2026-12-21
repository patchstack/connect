// Declarative checks for probe rules.
//
// A check reads one value at a probe — an argument, `this`, or the return value, optionally followed by a
// property path — and says whether it is a violation, i.e. the kind of input the upstream fix for an
// advisory rejects. Checks are data compiled into closures over this file's code; nothing in a rule is ever
// evaluated as code. Scalar comparisons reuse the request engine's matchers, so `regex` here is the same
// ReDoS-screened pattern language as everywhere else.
//
//   check := leaf | { all: [check…] } | { any: [check…] } | { not: check }
//   leaf  := { on, type, value? } | { on, match: <engine match object> }
//   on    := "arg:<n>[.path]" | "args[.path]" | "this[.path]" | "return[.path]"
//
// A path segment `*` stands for every element of an array (or every own value of an object), and the leaf
// is a violation when any of them is.
//
// A check reads own data properties, as the request engine does: it never runs an application's getter or
// reads data through a prototype. Values of a few built-in types are read through the platform's own
// accessors instead (see `read`): a Node request's `headers`, `headersDistinct` and `trailers`; the fields
// of a fetch `Request`, `Response` and `URL`; a `Headers` or `URLSearchParams` entry by name. Any other
// accessor is unreadable, and a check that reaches one is inconclusive rather than reading it as absent.
// Every walk draws on one budget per evaluation. A check the budget, or the size cap on text, does not let
// it finish is neither a pass nor a violation but `undefined` ("inconclusive"): the combinators carry that
// through (`not` of inconclusive is inconclusive), the runtime reports it, and it never blocks.
import { matchValue, safeRegExp } from '../engine/engine.js';
import { MATCH_TYPES } from '../rules/contract.js';
import { PROBE_CONTRACT } from './probe-contract.js';

export const CHECK_TYPES = PROBE_CONTRACT.check_types;

const TYPEOF_VALUES = new Set(PROBE_CONTRACT.typeof_values);
const NUMERIC_TYPES = new Set(['maxLength', 'maxDepth', 'maxKeys']);
const VALUELESS_TYPES = new Set(['absent', 'present', 'falsy', 'truthy']);
// Whole-request match types have no meaning on a function argument.
const UNUSABLE_MATCH_TYPES = new Set(PROBE_CONTRACT.unusable_match_types);

/**
 * `budget`: elements and keys one evaluation may visit; `maxTextLength`: the longest string a pattern or a
 * path split reads. Past either the check is inconclusive.
 */
export const CHECK_LIMITS = PROBE_CONTRACT.check_limits;

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const TARGET = /^(?:arg:(\d{1,2})|args|this|return)(?:\.(.+))?$/;

/** Why a check cannot be used, or null. `phase` collects whether it reads arguments or the return value. */
export function checkProblem(check, phase = { entry: false, exit: false }, depth = 0, count = { leaves: 0 }) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) return 'check must be an object';
  if (depth > CHECK_LIMITS.maxNesting) return `check nests deeper than ${CHECK_LIMITS.maxNesting}`;
  const combinator = ['all', 'any', 'not'].filter((k) => hasOwn(check, k));
  if (combinator.length > 1) return 'check may use only one of all, any, not';
  if (combinator.length === 1) {
    const key = combinator[0];
    if (Object.keys(check).length !== 1) return `${key} may not be combined with other fields`;
    if (key === 'not') return checkProblem(check.not, phase, depth + 1, count);
    const list = check[key];
    if (!Array.isArray(list) || list.length === 0 || list.length > CHECK_LIMITS.maxLeaves) {
      return `${key} must be a non-empty list of at most ${CHECK_LIMITS.maxLeaves} checks`;
    }
    for (const item of list) {
      const problem = checkProblem(item, phase, depth + 1, count);
      if (problem) return problem;
    }
    return null;
  }
  if (++count.leaves > CHECK_LIMITS.maxLeaves) return `check has more than ${CHECK_LIMITS.maxLeaves} leaves`;
  for (const key of Object.keys(check)) {
    if (!['on', 'type', 'value', 'match'].includes(key)) return `unknown check field "${key}"`;
  }
  const target = parseTarget(check.on);
  if (typeof target === 'string') return target;
  if (target.source === 'return') phase.exit = true;
  else phase.entry = true;
  if (phase.entry && phase.exit) return 'a check cannot read both the arguments and the return value';
  if (hasOwn(check, 'match')) {
    if (hasOwn(check, 'type') || hasOwn(check, 'value')) return 'a leaf has either type/value or match, not both';
    return matchProblem(check.match);
  }
  return leafProblem(check.type, check.value);
}

function matchProblem(match) {
  if (!match || typeof match !== 'object' || Array.isArray(match)) return 'match must be an object';
  if (typeof match.type !== 'string' || !MATCH_TYPES.includes(match.type) || UNUSABLE_MATCH_TYPES.has(match.type)) {
    return `match type "${String(match.type).slice(0, 32)}" is not usable on a probe`;
  }
  if ((match.type === 'regex') && safeRegExp(match.value) === null) return 'match regex is not an accepted pattern';
  if (match.type === 'deep_key' && (typeof match.key !== 'string' || hasOwn(match, 'key_regex') || hasOwn(match, 'match'))) {
    return 'deep_key on a probe takes a single key; use deniedKeys for a list';
  }
  return null;
}

function leafProblem(type, value) {
  if (!CHECK_TYPES.includes(type)) return `check type "${String(type).slice(0, 32)}" is not supported`;
  if (NUMERIC_TYPES.has(type)) {
    return Number.isInteger(value) && value >= 0 ? null : `${type} needs a non-negative integer value`;
  }
  if (VALUELESS_TYPES.has(type)) return value === undefined ? null : `${type} takes no value`;
  if (type === 'regex') return safeRegExp(value) === null ? 'regex value is not an accepted pattern' : null;
  if (type === 'deniedKeys') {
    if (!Array.isArray(value) || value.length === 0 || value.length > CHECK_LIMITS.maxListItems) return 'deniedKeys needs a non-empty list';
    return value.every((k) => typeof k === 'string' && k !== '' && k.length <= CHECK_LIMITS.maxSegmentLength)
      ? null : 'deniedKeys entries must be non-empty strings';
  }
  if (type === 'typeof') {
    const list = Array.isArray(value) ? value : [value];
    return list.length > 0 && list.every((t) => TYPEOF_VALUES.has(t)) ? null : 'typeof needs one or more JavaScript type names';
  }
  if (type === 'equals') {
    const scalar = value === null || ['string', 'number', 'boolean'].includes(typeof value);
    return scalar && (typeof value !== 'string' || value.length <= CHECK_LIMITS.maxStringValue) ? null : 'equals needs a scalar value';
  }
  return null;
}

function parseTarget(on) {
  if (typeof on !== 'string' || on.length > 512) return 'on must name arg:<n>, args, this or return';
  const m = TARGET.exec(on);
  if (!m) return `on "${on.slice(0, 64)}" must name arg:<n>, args, this or return`;
  const source = m[1] !== undefined ? 'arg' : on.startsWith('args') ? 'args' : on.startsWith('this') ? 'this' : 'return';
  const path = m[2] === undefined ? [] : m[2].split('.');
  if (path.length > CHECK_LIMITS.maxPathSegments) return `path is longer than ${CHECK_LIMITS.maxPathSegments} segments`;
  if (path.some((s) => s === '' || s.length > CHECK_LIMITS.maxSegmentLength)) return 'path has an empty or oversized segment';
  return { source, index: m[1] === undefined ? 0 : Number(m[1]), path };
}

/**
 * Compile a validated check into `{ phase, test(args, self, ret, budget) }`. `test` answers true for a
 * violation, false for none, and undefined when it could not finish. Call `checkProblem` first; this
 * assumes a well-formed check.
 */
export function compileCheck(check) {
  const phase = { entry: false, exit: false };
  const test = compileNode(check, phase);
  return { phase: phase.exit ? 'return' : 'entry', test };
}

/** Three-valued: a violation anywhere decides `any`, a pass anywhere decides `all`; otherwise unknown stays unknown. */
function compileNode(check, phase) {
  if (hasOwn(check, 'all')) {
    const parts = check.all.map((c) => compileNode(c, phase));
    return (a, s, r, b) => {
      let unknown = false;
      for (const p of parts) {
        const v = p(a, s, r, b);
        if (v === false) return false;
        if (v !== true) unknown = true;
      }
      return unknown ? undefined : true;
    };
  }
  if (hasOwn(check, 'any')) {
    const parts = check.any.map((c) => compileNode(c, phase));
    return (a, s, r, b) => {
      let unknown = false;
      for (const p of parts) {
        const v = p(a, s, r, b);
        if (v === true) return true;
        if (v !== false) unknown = true;
      }
      return unknown ? undefined : false;
    };
  }
  if (hasOwn(check, 'not')) {
    const inner = compileNode(check.not, phase);
    return (a, s, r, b) => {
      const v = inner(a, s, r, b);
      return v === true ? false : v === false ? true : undefined;
    };
  }
  const target = parseTarget(check.on);
  if (target.source === 'return') phase.exit = true;
  else phase.entry = true;
  const leaf = hasOwn(check, 'match') ? engineLeaf(check.match) : nativeLeaf(check.type, check.value);
  const { source, index, path } = target;
  return (args, self, ret, budget) => {
    let root;
    // `args` is the hook's own array, or the function's `arguments` read before its body runs: indexes
    // are plain data on both, so they are read directly rather than through a property descriptor.
    if (source === 'arg') root = args == null || index >= args.length ? undefined : args[index];
    else if (source === 'args') root = args;
    else if (source === 'this') root = self;
    else root = ret;
    return anyAt(root, path, 0, leaf, budget);
  };
}

/** A check target (`arg:1.headers`) as `{ source, index, path }`, or why it cannot be one. */
export function parseCheckTarget(on) {
  return parseTarget(on);
}

/** What `readPath` returns for a value behind an accessor it may not run. */
export const UNREADABLE_VALUE = Symbol('unreadable');

/**
 * The value at a plain path (no `*`) from `root`, read as checks read: own data properties and the
 * built-in reads, never an application's getter (`UNREADABLE_VALUE`).
 */
export function readPath(root, path, budget) {
  let value = root;
  for (const segment of path) {
    if (!spend(budget)) return UNREADABLE_VALUE;
    value = read(value, segment, budget);
    if (value === UNREADABLE) return UNREADABLE_VALUE;
  }
  return value;
}

/** One property, as `readPath` reads it. */
export function readProperty(value, key, budget) {
  const v = read(value, key, budget);
  return v === UNREADABLE ? UNREADABLE_VALUE : v;
}

/** Takes one unit of budget; false once it is spent. */
function spend(budget) {
  return --budget.left >= 0;
}

/** Walk `path` from `value`; `*` fans out. True when the leaf flags any value reached. */
function anyAt(value, path, i, leaf, budget) {
  // A value behind an accessor this file cannot read is unknown, never absent or empty.
  if (value === UNREADABLE) return undefined;
  if (i === path.length) return leaf(value, budget);
  const segment = path[i];
  if (segment !== '*') return anyAt(read(value, segment, budget), path, i + 1, leaf, budget);
  if (value === null || typeof value !== 'object') return false;
  let unknown = false;
  const visit = (child) => {
    const v = anyAt(child, path, i + 1, leaf, budget);
    if (v !== true && v !== false) unknown = true;
    return v === true;
  };
  const entries = webListEntries(value);
  if (entries !== null) {
    for (const child of entries) {
      if (!spend(budget)) return undefined;
      if (visit(child)) return true;
    }
    return unknown ? undefined : false;
  }
  if (isArrayLike(value)) {
    const length = lengthOfList(value);
    for (let k = 0; k < length; k++) {
      if (!spend(budget)) return undefined;
      if (visit(read(value, k))) return true;
    }
    return unknown ? undefined : false;
  }
  const done = eachOwnKey(value, budget, (key) => visit(read(value, key)));
  if (done === true) return true;
  if (done === undefined) return undefined;
  return unknown ? undefined : false;
}

/**
 * Calls `fn` with each own enumerable string key, one unit of budget each, stopping when `fn` returns
 * true. True if it did, false once every key was seen, undefined if the budget ran out first. Never
 * builds the full key list of a large object.
 */
function eachOwnKey(value, budget, fn) {
  try {
    for (const key in value) {
      if (!hasOwn(value, key)) continue;
      if (!spend(budget)) return undefined;
      if (fn(key)) return true;
    }
  } catch {
    return undefined;
  }
  return false;
}

/** What `read` returns for a property behind an accessor it may not run: checks treat it as unknown. */
const UNREADABLE = Symbol('unreadable');
const NONE = Symbol('none');

/**
 * One property of a value: an own data property, or one of the built-in reads below. An application's
 * getter (own or inherited) is not run and reads as `UNREADABLE`; an inherited data property, or a read
 * that throws, reads as `undefined`. A string answers `length` and nothing else.
 */
function read(value, key, budget) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return key === 'length' ? value.length : undefined;
  if (typeof value !== 'object' && typeof value !== 'function') return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && hasOwn(descriptor, 'value')) return descriptor.value;
    if (typeof key === 'string') {
      const special = builtinRead(value, key, budget);
      if (special !== NONE) return special;
    }
    if (descriptor !== undefined) return UNREADABLE;
    return inheritedAccessor(value, key) ? UNREADABLE : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `key` is an accessor somewhere on the value's prototype chain, `Object.prototype` aside. */
function inheritedAccessor(value, key) {
  let proto = Object.getPrototypeOf(value);
  for (let depth = 0; proto !== null && proto !== Object.prototype && depth < 16; depth++) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
    if (descriptor !== undefined) return !hasOwn(descriptor, 'value');
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

function ownOf(proto, key, kind) {
  try {
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, key) : undefined;
    const fn = kind === 'get' ? descriptor?.get : descriptor?.value;
    return typeof fn === 'function' ? fn : null;
  } catch {
    return null;
  }
}

/**
 * Accessors of built-in types that a rule may read although they are not own data: the platform's own
 * getters, taken when this module loads, before application code can replace them. Each checks that it is
 * called on a real value of its type and throws otherwise, and none runs code of the value's.
 */
const BUILTIN_READS = Object.create(null);
function addGetters(ctor, keys) {
  const proto = typeof ctor === 'function' ? ctor.prototype : null;
  for (const key of keys) {
    const get = ownOf(proto, key, 'get');
    if (get !== null) (BUILTIN_READS[key] ??= []).push({ proto, get });
  }
}
const inChain = Object.prototype.isPrototypeOf;
addGetters(RegExp, ['source']);
addGetters(Map, ['size']);
addGetters(Set, ['size']);
addGetters(globalThis.Request, ['method', 'url', 'headers', 'destination', 'referrer', 'referrerPolicy', 'mode', 'credentials', 'cache', 'redirect', 'integrity', 'keepalive', 'bodyUsed', 'duplex']);
addGetters(globalThis.Response, ['type', 'url', 'redirected', 'status', 'ok', 'statusText', 'headers', 'bodyUsed']);
addGetters(globalThis.URL, ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'searchParams', 'hash']);
addGetters(globalThis.URLSearchParams, ['size']);

const HEADERS_PROTO = globalThis.Headers?.prototype ?? null;
const PARAMS_PROTO = globalThis.URLSearchParams?.prototype ?? null;
const HEADERS_GET = ownOf(globalThis.Headers?.prototype, 'get', 'value');
const HEADERS_FOR_EACH = ownOf(globalThis.Headers?.prototype, 'forEach', 'value');
const PARAMS_GET = ownOf(globalThis.URLSearchParams?.prototype, 'get', 'value');
const PARAMS_FOR_EACH = ownOf(globalThis.URLSearchParams?.prototype, 'forEach', 'value');

/** An ordinary object or array, which no built-in read applies to: spares the brand checks. */
function isPlain(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || proto === Array.prototype;
}

/** A built-in read of `value[key]`, or `NONE` when none applies. */
function builtinRead(value, key, budget) {
  if (isPlain(value)) return NONE;
  const getters = BUILTIN_READS[key];
  // Only where the type's prototype is in the value's chain: a getter called on anything else throws, and
  // a thrown error costs more than the check. The getter's own brand check still decides.
  if (getters !== undefined) {
    for (const { proto, get } of getters) {
      if (proto === null || !Reflect.apply(inChain, proto, [value])) continue;
      try {
        return Reflect.apply(get, value, []);
      } catch {
        // Not a value of that built-in type.
      }
    }
  }
  // An entry of a fetch `Headers` (by case-insensitive name) or of a `URLSearchParams` (its first value).
  for (const [proto, get] of [[HEADERS_PROTO, HEADERS_GET], [PARAMS_PROTO, PARAMS_GET]]) {
    if (get === null || proto === null || !Reflect.apply(inChain, proto, [value])) continue;
    try {
      const entry = Reflect.apply(get, value, [key]);
      return entry === null ? undefined : entry;
    } catch {
      // Not that type, or not a valid header name.
    }
  }
  if (key === 'headers' || key === 'headersDistinct' || key === 'trailers') return nodeHeaderRead(value, key, budget);
  return NONE;
}

/** The values of a `Headers` or `URLSearchParams`, for `*`; null for any other value. */
function webListEntries(value) {
  if (isPlain(value)) return null;
  for (const [proto, forEach] of [[HEADERS_PROTO, HEADERS_FOR_EACH], [PARAMS_PROTO, PARAMS_FOR_EACH]]) {
    if (forEach === null || proto === null || !Reflect.apply(inChain, proto, [value])) continue;
    const values = [];
    try {
      Reflect.apply(forEach, value, [(entry) => {
        if (values.length <= CHECK_LIMITS.budget) values.push(entry);
      }]);
      return values;
    } catch {
      // Not that type.
    }
  }
  return null;
}

// Node's request headers. `IncomingMessage` computes `headers` in a getter from `rawHeaders` and keeps the
// result under a private symbol. Where the getter has run, this reads that same object, so changes the
// application made to it count; otherwise it builds the object from `rawHeaders` as the getter would,
// without running it. `headersDistinct` lists every value of a name; `trailers` are read the same way.
const FIRST_WINS = new Set(['content-type', 'content-length', 'user-agent', 'referer', 'host', 'authorization',
  'proxy-authorization', 'if-modified-since', 'if-unmodified-since', 'from', 'location', 'max-forwards',
  'retry-after', 'etag', 'last-modified', 'server', 'age', 'expires']);

function ownSymbolValue(value, description) {
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    if (symbol.description !== description) continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, symbol);
    return descriptor !== undefined && hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  }
  return undefined;
}

function nodeHeaderRead(value, key, budget) {
  const trailers = key === 'trailers';
  const raw = read(value, trailers ? 'rawTrailers' : 'rawHeaders', budget);
  if (!Array.isArray(raw)) return NONE;
  if (key !== 'headersDistinct') {
    const kept = ownSymbolValue(value, trailers ? 'kTrailers' : 'kHeaders');
    if (kept !== null && typeof kept === 'object') return kept;
  }
  const counted = ownSymbolValue(value, trailers ? 'kTrailersCount' : 'kHeadersCount');
  const length = Math.min(raw.length, typeof counted === 'number' && counted >= 0 ? counted : raw.length);
  // A server created with `joinDuplicateHeaders` joins repeats of the names that otherwise keep their first value.
  const joinAll = read(value, 'joinDuplicateHeaders', budget) === true;
  const out = Object.create(null);
  for (let n = 0; n + 1 < length; n += 2) {
    if (budget !== undefined && !spend(budget)) return UNREADABLE;
    const name = raw[n];
    const field = raw[n + 1];
    if (typeof name !== 'string' || typeof field !== 'string') continue;
    const lower = name.toLowerCase();
    // Node drops a `__proto__` header: assigning it to an ordinary object sets nothing.
    if (lower === '__proto__') continue;
    const known = hasOwn(out, lower);
    if (key === 'headersDistinct' || lower === 'set-cookie') {
      if (known) out[lower].push(field);
      else out[lower] = [field];
    } else if (!known) {
      out[lower] = field;
    } else if (joinAll || !FIRST_WINS.has(lower)) {
      out[lower] += (lower === 'cookie' ? '; ' : ', ') + field;
    }
  }
  return out;
}

function isArrayLike(value) {
  return Array.isArray(value) || ArrayBuffer.isView(value) || Object.prototype.toString.call(value) === '[object Arguments]';
}

/** A list's length as its own data (`arguments` and arrays), or the typed array's own byte view length. */
function lengthOfList(value) {
  if (ArrayBuffer.isView(value)) {
    try {
      return Math.max(0, Number(Reflect.apply(TYPED_LENGTH, value, [])) || 0);
    } catch {
      return 0;
    }
  }
  const n = read(value, 'length');
  return typeof n === 'number' && n > 0 ? Math.floor(n) : 0;
}

const TYPED_LENGTH = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get
  ?? function () { return this.byteLength; };

/**
 * Request-engine match types compare one scalar: an object reaching one never matches, so a check neither
 * runs an application object's `toString` nor joins a large array. `deep_key` is the structural exception
 * and walks the object like `deniedKeys`. Text longer than `maxTextLength` is not compared.
 */
function engineLeaf(match) {
  const { type, value } = match;
  if (type === 'regex') return regexLeaf(value);
  if (type === 'deep_key') {
    const paths = [match.key.split('.')];
    return (v, budget) => (v !== null && typeof v === 'object' ? hasDeniedKey(v, paths, budget) : false);
  }
  return (v) => {
    if (!isScalar(v)) return false;
    if (typeof v === 'string' && v.length > CHECK_LIMITS.maxTextLength) return undefined;
    return matchValue(type, v, value, match);
  };
}

function isScalar(v) {
  const t = typeof v;
  return t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint';
}

/** Compiled once per rule. `g` and `y` are dropped: one instance serves every call, and either would carry `lastIndex` over. */
function regexLeaf(pattern) {
  const compiled = safeRegExp(pattern);
  if (compiled === null) return () => false;
  const regex = new RegExp(compiled.source, compiled.flags.replace(/[gy]/g, ''));
  return (v) => {
    if (!isScalar(v)) return false;
    const text = typeof v === 'string' ? v : String(v);
    if (text.length > CHECK_LIMITS.maxTextLength) return undefined;
    return regex.test(text);
  };
}

function nativeLeaf(type, value) {
  switch (type) {
    case 'maxLength':
      return (v) => {
        const n = lengthOf(v);
        return n !== null && n > value;
      };
    case 'maxDepth':
      return (v, budget) => depthExceeds(v, value, budget);
    case 'maxKeys':
      return (v, budget) => {
        if (v === null || typeof v !== 'object') return false;
        if (isArrayLike(v)) return lengthOfList(v) > value;
        let count = 0;
        const done = eachOwnKey(v, budget, () => ++count > value);
        return done === undefined ? undefined : done;
      };
    case 'deniedKeys': {
      const paths = value.map((k) => k.split('.'));
      return (v, budget) => hasDeniedKey(v, paths, budget);
    }
    case 'typeof': {
      const allowed = new Set(Array.isArray(value) ? value : [value]);
      // `object` admits arrays, as `typeof` does; `array` admits only arrays.
      return (v) => {
        const kind = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
        return !allowed.has(kind) && !(kind === 'array' && allowed.has('object'));
      };
    }
    case 'absent':
      return (v) => v === undefined || v === null;
    case 'present':
      return (v) => v !== undefined && v !== null;
    case 'falsy':
      return (v) => !v;
    case 'truthy':
      return (v) => !!v;
    case 'equals':
      return (v) => v === value;
    case 'regex':
      return regexLeaf(value);
    default:
      return () => false;
  }
}

function lengthOf(v) {
  if (typeof v === 'string') return v.length;
  if (v === null || typeof v !== 'object') return null;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return lengthOfList(v);
  if (v instanceof ArrayBuffer) return v.byteLength;
  return null;
}

/**
 * Whether a structure nests deeper than `limit` containers. Stops as soon as it knows. Each container is
 * counted once, so a cycle or a shared child never reads as depth.
 */
function depthExceeds(root, limit, budget) {
  if (root === null || typeof root !== 'object') return false;
  const seen = new WeakSet([root]);
  const stack = [[root, 1]];
  const push = (child, depth) => {
    if (child === null || typeof child !== 'object' || seen.has(child)) return;
    seen.add(child);
    stack.push([child, depth]);
  };
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    if (depth > limit) return true;
    if (isArrayLike(node)) {
      if (ArrayBuffer.isView(node)) continue;
      const length = lengthOfList(node);
      for (let k = 0; k < length; k++) {
        if (!spend(budget)) return undefined;
        push(read(node, k), depth + 1);
      }
      continue;
    }
    if (eachOwnKey(node, budget, (key) => (push(read(node, key), depth + 1), false)) === undefined) return undefined;
  }
  return false;
}

const PATH_SEPARATORS = /[.[\]'"]+/;

function segmentsOf(text) {
  return text.split(PATH_SEPARATORS).filter((s) => s !== '');
}

/**
 * A denied key or dotted key path, as the request engine's `deep_key` reads one: an own key anywhere in an
 * object, where a key may itself be a path (`'a.__proto__'`, `'a[constructor][prototype]'`) and a path
 * may continue into the value under it; an element of a path array (`['__proto__', 'x']`); or a segment
 * run of a dotted or bracketed path string.
 */
function hasDeniedKey(v, paths, budget) {
  if (typeof v === 'string') {
    if (v.length > CHECK_LIMITS.maxTextLength) return undefined;
    if (!spend(budget)) return undefined;
    const segments = segmentsOf(v);
    return paths.some((path) => runIn(segments, path));
  }
  if (v === null || typeof v !== 'object') return false;
  if (Array.isArray(v)) {
    const segments = [];
    const length = lengthOfList(v);
    for (let k = 0; k < length; k++) {
      if (!spend(budget)) return undefined;
      const item = read(v, k);
      if (typeof item === 'string' && item.length <= CHECK_LIMITS.maxSegmentLength) segments.push(item);
      else segments.push('\u0000');
    }
    if (paths.some((path) => runIn(segments, path))) return true;
  }
  return walkKeys(v, paths, budget);
}

/** Whether `path` appears as a consecutive run in `segments`. */
function runIn(segments, path) {
  for (let i = 0; i + path.length <= segments.length; i++) {
    let j = 0;
    while (j < path.length && segments[i + j] === path[j]) j++;
    if (j === path.length) return true;
  }
  return false;
}

/** Walks every container under `root` once, testing each own key against the paths. */
function walkKeys(root, paths, budget) {
  const seen = new WeakSet([root]);
  const nodes = [root];
  while (nodes.length > 0) {
    const node = nodes.pop();
    const children = [];
    let found = false;
    if (Array.isArray(node)) {
      const length = lengthOfList(node);
      for (let k = 0; k < length; k++) {
        if (!spend(budget)) return undefined;
        children.push(read(node, k));
      }
    } else {
      const done = eachOwnKey(node, budget, (key) => {
        const child = read(node, key);
        if (paths.some((path) => keyStarts(key, child, path, budget))) return (found = true);
        children.push(child);
        return false;
      });
      if (found) return true;
      if (done === undefined) return undefined;
    }
    for (const child of children) {
      if (child === null || typeof child !== 'object' || seen.has(child)) continue;
      seen.add(child);
      nodes.push(child);
    }
  }
  return false;
}

/**
 * Whether the key `name` (holding `child`) starts `path` at one of its segments: the rest of the key must
 * follow the path, and where the key ends first the path continues with the keys of `child`.
 */
function keyStarts(name, child, path, budget) {
  const segments = name.length > CHECK_LIMITS.maxSegmentLength * 8 ? [name] : segmentsOf(name);
  for (let i = 0; i < segments.length; i++) {
    if (segments[i] !== path[0]) continue;
    if (continues(segments, i, path, 0, child, budget)) return true;
  }
  return false;
}

function continues(segments, i, path, j, child, budget) {
  while (i < segments.length && j < path.length) {
    if (segments[i] !== path[j]) return false;
    i++;
    j++;
  }
  if (j === path.length) return true;
  if (i < segments.length || child === null || typeof child !== 'object') return false;
  return eachOwnKey(child, budget, (key) => continues(segmentsOf(key), 0, path, j, read(child, key), budget)) === true;
}
