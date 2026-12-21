// Declarative checks for probe rules.
//
// A check reads one value at a probe — an argument, `this`, or the return value, optionally followed by a
// property path — and says whether it is a violation, i.e. the kind of input the upstream fix for an
// advisory rejects. Checks are data compiled into closures over this file's code; nothing in a rule is ever
// evaluated as code. Scalar comparisons reuse the request engine's matchers, so `regex` here is the same
// ReDoS-screened pattern language as everywhere else.
//
//   check := leaf | { all: [check…] } | { any: [check…] } | { not: check }
//   leaf  := { on, type, value? | ref?, factor?, where?, key?, scope? } | { on, match: <engine match object> }
//   on    := "arg:<n>[.path]" | "args[.path]" | "this[.path]" | "return[.path]"
//   ref   := a second value, read like `on` (no `*`), or a variable: "$site.hosts", "$site.<name>" (the
//            site's own values, see site.js), "$request.host" (the current request's host; the forwarded
//            host only where the proxy is trusted), "$request.<key>" / "$instance.<key>" (what a state leaf
//            kept for this request, or for this `this`)
//
// Comparing leaves (`equals`, `notEquals`, `lessThan` and the like, `startsWith`, `within`, `in`, `hostIn`,
// `ownKeyOf`) take their second operand from `value` or `ref`. A ref that cannot be read, or a variable that
// is not resolved (no site hostnames known, no current request, nothing kept yet), makes the leaf
// inconclusive: it is reported and never blocks or changes a call. `count` counts the elements of an array,
// a typed array, a `Map`, `Set`, `Headers`, `URLSearchParams` or `FormData`, or the own keys of an object,
// those its `where` check (on `item`, `item.key`, `item.value`) holds for; `*` reads the values of the same
// collections. State leaves keep what they see, per request or per `this`: `calls` counts calls, `total`
// sums a number, `remember` keeps a value for a later `$request.<key>` or `$instance.<key>`; they count only
// when reached, so they go first in an `any`.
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
import { matchValue } from '../engine/engine.js';
import { probePatternProblem, probeRegExp } from './linear-regex.js';
import { MATCH_TYPES } from '../rules/contract.js';
import { PROBE_CONTRACT } from './probe-contract.js';
import { hostInSet, hostList, normalizeHost } from './site.js';
import { fixedNoProxyMatcher } from './no-proxy.js';

export const CHECK_TYPES = PROBE_CONTRACT.check_types;

const TYPEOF_VALUES = new Set(PROBE_CONTRACT.typeof_values);
const BRAND_VALUES = new Set(PROBE_CONTRACT.brand_values);
const COMPARE_TYPES = new Set(['lessThan', 'lessThanOrEqual', 'greaterThan', 'greaterThanOrEqual']);
// Leaves whose second operand is `value` or `ref`.
const OPERAND_TYPES = new Set(['equals', 'notEquals', 'startsWith', 'within', 'in', 'hostIn', 'noProxy', ...COMPARE_TYPES]);
const STATE_TYPES = new Set(['calls', 'total', 'bytes', 'remember']);
// A field of binary data read where the leaf compares: unsigned, its width and byte order, at an offset.
const BINARY_FIELD = /^(uint8|uint16le|uint16be|uint32le|uint32be)@(\d{1,9})$/;
// The deepest callDepth counts: each call reads up to 16 stack frames per level.
const MAX_CALL_DEPTH = 256;
const BINARY_READ_TYPES = new Set(['equals', 'notEquals', 'in', ...COMPARE_TYPES]);
// What may compare with a value the request sent: equality, a prefix and an order, never a list or range.
const REQUEST_VALUE_TYPES = new Set(['equals', 'notEquals', 'startsWith', ...COMPARE_TYPES]);
const STATE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// A request input, addressed as request rules and the input map address it: a query or body field (a
// dotted path, `*` for every element), a cookie, or the whole query string or body.
export const REQUEST_COORDINATE = /^(?:(?:get|post)\.[^\s]{1,256}|cookie\.[^\s.]{1,128}|query|body)$/;
/** The shortest request string that counts as having reached a longer value inside it. */
export const MIN_FROM_REQUEST_LENGTH = 8;
/** With `where`, the shortest request string looked for inside a longer value. */
const MIN_FROM_REQUEST_WHERE_LENGTH = 3;
/** The longest text a `regex` check reads: the most request text the runtime reads in all (1 MiB). */
const MAX_REGEX_TEXT = 1024 * 1024;
const MAX_FROM_REQUEST_TEXT = 4096;
const VARIABLE = /^\$(site|request|instance)\.([A-Za-z][A-Za-z0-9_]{0,63})$/;
// The environment variables `$env.<NAME>` may read: the proxy settings HTTP clients follow.
const ENV_VARIABLES = new Set(PROBE_CONTRACT.env_variables);

/**
 * An allowed environment variable's value: a string, undefined where it is not set (the ref is then
 * absent), or `UNRESOLVED` where the runtime has no environment to read. Read through `globalThis`, with
 * no static import, as the rest of the protect runtime.
 */
function environmentValue(name) {
  try {
    const env = globalThis.process?.env;
    if (!env || typeof env !== 'object') return UNRESOLVED;
    const value = env[name];
    return typeof value === 'string' ? value.slice(0, CHECK_LIMITS.maxStringValue * 8) : undefined;
  } catch {
    return UNRESOLVED;
  }
}
/** Most keys a state leaf keeps per request or per `this`. */
export const MAX_STATE_KEYS = 64;
/** What a variable that is not resolved reads as: a check that needs it is inconclusive. */
export const UNRESOLVED = Symbol('unresolved');
const NUMERIC_TYPES = new Set(['maxLength', 'maxDepth', 'maxKeys', 'maxNodes', 'maxBytes', 'callDepth']);
const VALUELESS_TYPES = new Set(['absent', 'present', 'falsy', 'truthy', 'inherited']);
// Whole-request match types have no meaning on a function argument.
const UNUSABLE_MATCH_TYPES = new Set(PROBE_CONTRACT.unusable_match_types);

/**
 * `budget`: elements and keys one evaluation may visit; `maxTextLength`: the longest string a pattern or a
 * path split reads. Past either the check is inconclusive.
 */
export const CHECK_LIMITS = PROBE_CONTRACT.check_limits;

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const TARGET = /^(?:arg:(\d{1,2})|args|this|return|item)(?:\.(.+))?$/;

/** Why a check cannot be used, or null. `phase` collects whether it reads arguments or the return value. */
export function checkProblem(check, phase = { entry: false, exit: false }, depth = 0, count = { leaves: 0 }, item = false, stateOk = true) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) return 'check must be an object';
  if (depth > CHECK_LIMITS.maxNesting) return `check nests deeper than ${CHECK_LIMITS.maxNesting}`;
  const combinator = ['all', 'any', 'not'].filter((k) => hasOwn(check, k));
  if (combinator.length > 1) return 'check may use only one of all, any, not';
  if (combinator.length === 1) {
    const key = combinator[0];
    if (Object.keys(check).length !== 1) return `${key} may not be combined with other fields`;
    if (key === 'not') return checkProblem(check.not, phase, depth + 1, count, item, false);
    const list = check[key];
    if (!Array.isArray(list) || list.length === 0 || list.length > CHECK_LIMITS.maxLeaves) {
      return `${key} must be a non-empty list of at most ${CHECK_LIMITS.maxLeaves} checks`;
    }
    for (const entry of list) {
      // A state leaf counts whenever it is reached and never holds by keeping a value, so it goes only where
      // that cannot decide the check: at the top, or directly in an `any` there.
      const problem = checkProblem(entry, phase, depth + 1, count, item, stateOk && key === 'any');
      if (problem) return problem;
    }
    return null;
  }
  if (++count.leaves > CHECK_LIMITS.maxLeaves) return `check has more than ${CHECK_LIMITS.maxLeaves} leaves`;
  for (const key of Object.keys(check)) {
    if (!['on', 'type', 'value', 'match', 'ref', 'factor', 'where', 'key', 'scope', 'read'].includes(key)) return `unknown check field "${key}"`;
  }
  const target = parseTarget(check.on, item);
  if (typeof target === 'string') return target;
  const marked = markPhase(target, phase);
  if (marked) return marked;
  if (hasOwn(check, 'match')) {
    if (hasOwn(check, 'type') || hasOwn(check, 'value')) return 'a leaf has either type/value or match, not both';
    for (const key of ['ref', 'factor', 'where', 'key', 'scope', 'read']) if (hasOwn(check, key)) return `a match leaf takes no ${key}`;
    return matchProblem(check.match);
  }
  if (STATE_TYPES.has(check.type)) {
    if (!stateOk || item) return `${check.type} goes at the top of a check or directly in an any there, not under all, not or where`;
    if (target.path.includes('*') || target.path.includes('**')) return `${check.type} reads one value: no * or **`;
  }
  if (check.type === 'callDepth' && (check.on !== 'args' || item)) return 'callDepth counts the calls running: on is args, outside a where';
  if (check.type === 'callDepth' && Number.isInteger(check.value) && check.value > MAX_CALL_DEPTH) return `callDepth counts up to ${MAX_CALL_DEPTH}`;
  if (hasOwn(check, 'read')) {
    if (typeof check.read !== 'string' || !BINARY_FIELD.test(check.read)) return 'read names a field of binary data: uint8, uint16le, uint16be, uint32le or uint32be, then @ and a byte offset';
    if (!BINARY_READ_TYPES.has(check.type)) return `read goes with ${[...BINARY_READ_TYPES].join(', ')}`;
  }
  const extra = extraProblem(check, phase, depth, count, item);
  if (extra) return extra;
  if (check.type === 'inherited' && (target.path.length === 0 || /^\*\*?$/.test(target.path[target.path.length - 1]))) {
    return 'inherited reads a key of an object: on must end in a property name';
  }
  if (hasOwn(check, 'ref')) return null;
  return leafProblem(check.type, check.value);
}

/** Whether a check tree holds a fromRequest leaf (inside one, every input would match itself). */
function mentionsFromRequest(node, depth = 0) {
  if (node === null || typeof node !== 'object' || depth > CHECK_LIMITS.maxNesting + 1) return false;
  if (node.type === 'fromRequest') return true;
  for (const key of ['all', 'any']) if (Array.isArray(node[key]) && node[key].some((c) => mentionsFromRequest(c, depth + 1))) return true;
  return mentionsFromRequest(node.not, depth + 1) || mentionsFromRequest(node.where, depth + 1);
}

/** Records which phase a target reads; why it cannot, when it mixes arguments with the return value. */
function markPhase(target, phase) {
  if (target.source === 'item') return null;
  if (target.source === 'return') phase.exit = true;
  else phase.entry = true;
  return phase.entry && phase.exit ? 'a check cannot read both the arguments and the return value' : null;
}

/** The fields beyond `on`/`type`/`value`: a ref, a factor, a count's `where`, a state leaf's key and scope. */
function extraProblem(check, phase, depth, count, item) {
  const { type } = check;
  if (typeof type !== 'string' || !CHECK_TYPES.includes(type)) return `check type "${String(type).slice(0, 32)}" is not supported`;
  if (hasOwn(check, 'ref')) {
    if (!OPERAND_TYPES.has(type) && type !== 'ownKeyOf' && type !== 'calls' && type !== 'total' && type !== 'bytes') return `${type} takes no ref`;
    if (hasOwn(check, 'value')) return 'a leaf takes either value or ref, not both';
    const ref = parseRef(check.ref, item);
    if (typeof ref === 'string') return ref;
    if (ref.variable === 'site' && ref.name === 'hosts' && type !== 'hostIn' && type !== 'in') return '$site.hosts is a list: compare with hostIn or in';
    // What the request sent is compared with, never taken as a list of trusted values or a limit.
    if (ref.variable === 'request' && (ref.name === 'method' || ref.name.startsWith('query.')) && !REQUEST_VALUE_TYPES.has(type)) {
      return `$request.method and $request.query.<name> compare with ${[...REQUEST_VALUE_TYPES].join(', ')}`;
    }
    if (ref.variable === undefined) {
      if (ref.path.includes('*') || ref.path.includes('**')) return 'a ref reads one value: no * or **';
      const marked = markPhase(ref, phase);
      if (marked) return marked;
    }
  } else if (type === 'ownKeyOf') {
    return 'ownKeyOf needs a ref';
  }
  if (hasOwn(check, 'factor')) {
    if (!(COMPARE_TYPES.has(type) || type === 'calls' || type === 'total' || type === 'bytes') || !hasOwn(check, 'ref')) return 'factor goes with a numeric comparison to a ref';
    if (typeof check.factor !== 'number' || !(check.factor > 0) || check.factor > 1e6) return 'factor must be a positive number up to 1000000';
  }
  if (hasOwn(check, 'where')) {
    if (type !== 'count' && type !== 'fromRequest') return 'only count and fromRequest take where';
    if (type === 'fromRequest' && mentionsFromRequest(check.where)) return 'a fromRequest where takes no fromRequest';
    const problem = checkProblem(check.where, phase, depth + 1, count, true);
    if (problem) return `where: ${problem}`;
  }
  if (STATE_TYPES.has(type)) {
    if (typeof check.key !== 'string' || !STATE_KEY.test(check.key)) return `${type} needs a key: a letter, then letters, digits or _`;
    if (check.scope !== 'request' && check.scope !== 'instance') return `${type} needs scope "request" or "instance"`;
    if (check.scope === 'request' && (check.key === 'host' || check.key === 'method' || check.key === 'query')) return `the request key "${check.key}" is the request's own`;
  } else if (hasOwn(check, 'key') || hasOwn(check, 'scope')) {
    return 'only calls, total, bytes and remember take key and scope';
  }
  return null;
}

/** A ref: a variable `{ variable, name }`, or a target like `on`. */
function parseRef(ref, item) {
  if (typeof ref !== 'string' || ref.length > 512) return 'ref must name arg:<n>, args, this, return or a variable';
  // A query value of the current request, by its name as written in the query string.
  const query = /^\$request\.query\.([A-Za-z0-9_\-[\]]{1,128})$/.exec(ref);
  if (query) return { variable: 'request', name: `query.${query[1]}` };
  const variable = VARIABLE.exec(ref);
  if (variable) return { variable: variable[1], name: variable[2] };
  if (ref === '$now') return { variable: 'now', name: '' };
  const env = /^\$env\.([A-Za-z_][A-Za-z0-9_]{0,63})$/.exec(ref);
  if (env) {
    if (!ENV_VARIABLES.has(env[1])) return `$env reads only ${[...ENV_VARIABLES].join(', ')}`;
    return { variable: 'env', name: env[1] };
  }
  if (ref.startsWith('$')) return `unknown variable "${ref.slice(0, 64)}" (known: $site.hosts, $site.<name>, $request.host, $request.method, $request.query.<name>, $request.<key>, $instance.<key>, $env.<NAME>, $now)`;
  return parseTarget(ref, item);
}

function matchProblem(match) {
  if (!match || typeof match !== 'object' || Array.isArray(match)) return 'match must be an object';
  if (typeof match.type !== 'string' || !MATCH_TYPES.includes(match.type) || UNUSABLE_MATCH_TYPES.has(match.type)) {
    return `match type "${String(match.type).slice(0, 32)}" is not usable on a probe`;
  }
  if (match.type === 'regex') {
    const why = probePatternProblem(match.value);
    if (why !== null) return `match regex ${why}`;
  }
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
  if (type === 'inherited') {
    if (value === undefined) return null;
    const ok = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && value.functions === true;
    return ok ? null : 'inherited takes no value, or { "functions": true } to count functions too';
  }
  if (VALUELESS_TYPES.has(type)) return value === undefined ? null : `${type} takes no value`;
  if (type === 'regex') {
    const why = probePatternProblem(value);
    return why === null ? null : `regex value ${why}`;
  }
  if (type === 'countMatches') {
    const ok = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((k) => k === 'pattern' || k === 'max');
    if (!ok || !Number.isInteger(value.max) || value.max < 0) return 'countMatches needs { "pattern": "/…/", "max": a non-negative integer }';
    const why = probePatternProblem(value.pattern);
    return why === null ? null : `countMatches pattern ${why}`;
  }
  if (type === 'deniedKeys') {
    if (!Array.isArray(value) || value.length === 0 || value.length > CHECK_LIMITS.maxListItems) return 'deniedKeys needs a non-empty list';
    return value.every((k) => typeof k === 'string' && k !== '' && k.length <= CHECK_LIMITS.maxSegmentLength)
      ? null : 'deniedKeys entries must be non-empty strings';
  }
  if (type === 'typeof') {
    const list = Array.isArray(value) ? value : [value];
    return list.length > 0 && list.every((t) => TYPEOF_VALUES.has(t)) ? null : 'typeof needs one or more JavaScript type names';
  }
  if (type === 'equals' || type === 'notEquals') {
    return isListScalar(value) ? null : `${type} needs a scalar value or a ref`;
  }
  if (COMPARE_TYPES.has(type)) return typeof value === 'number' && Number.isFinite(value) ? null : `${type} needs a number or a ref`;
  if (type === 'startsWith' || type === 'within') {
    return typeof value === 'string' && value !== '' && value.length <= CHECK_LIMITS.maxStringValue ? null : `${type} needs a non-empty string or a ref`;
  }
  if (type === 'noProxy') {
    return typeof value === 'string' && value.trim() !== '' && value.length <= CHECK_LIMITS.maxStringValue ? null : 'noProxy needs a NO_PROXY list (a string) or a ref';
  }
  if (type === 'in' || type === 'hostIn') {
    if (!Array.isArray(value) || value.length === 0 || value.length > CHECK_LIMITS.maxListItems) return `${type} needs a non-empty list or a ref`;
    if (type === 'in') return value.every(isListScalar) ? null : 'in lists scalars';
    return value.every((h) => normalizeHost(h) !== null) ? null : 'hostIn lists hostnames or *. patterns';
  }
  if (type === 'brand') {
    const list = Array.isArray(value) ? value : [value];
    return list.length > 0 && list.every((b) => BRAND_VALUES.has(b)) ? null : `brand needs one or more of: ${[...BRAND_VALUES].join(', ')}`;
  }
  if (type === 'constructorName') {
    const list = Array.isArray(value) ? value : [value];
    return list.length > 0 && list.length <= CHECK_LIMITS.maxListItems && list.every((n) => typeof n === 'string' && n !== '' && n.length <= CHECK_LIMITS.maxSegmentLength)
      ? null : 'constructorName needs one or more names';
  }
  if (type === 'count') return Number.isInteger(value) && value >= 0 ? null : 'count needs a non-negative integer value';
  if (type === 'bytes') {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? null : 'bytes needs a non-negative limit or a ref';
  }
  if (type === 'calls' || type === 'total') {
    return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0) ? null : `${type} takes a non-negative limit or none`;
  }
  if (type === 'remember') return value === undefined ? null : 'remember takes no value';
  if (type === 'fromRequest') {
    if (value === undefined) return null;
    return Array.isArray(value) && value.length > 0 && value.length <= CHECK_LIMITS.maxListItems && value.every((c) => typeof c === 'string' && REQUEST_COORDINATE.test(c))
      ? null : 'fromRequest takes a list of request coordinates (get.<name>, post.<path>, cookie.<name>, query, body) or none';
  }
  return null;
}

function isListScalar(value) {
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
    || (typeof value === 'string' && value.length <= CHECK_LIMITS.maxStringValue);
}

function parseTarget(on, item = false) {
  if (typeof on !== 'string' || on.length > 512) return 'on must name arg:<n>, args, this or return';
  const m = TARGET.exec(on);
  if (!m) return `on "${on.slice(0, 64)}" must name arg:<n>, args, this or return`;
  const source = m[1] !== undefined ? 'arg' : on.startsWith('args') ? 'args' : on.startsWith('this') ? 'this' : on.startsWith('item') ? 'item' : 'return';
  if (source === 'item' && !item) return 'item is read only in a where (of count or fromRequest)';
  const path = m[2] === undefined ? [] : m[2].split('.');
  if (path.length > CHECK_LIMITS.maxPathSegments) return `path is longer than ${CHECK_LIMITS.maxPathSegments} segments`;
  if (path.some((s) => s === '' || s.length > CHECK_LIMITS.maxSegmentLength)) return 'path has an empty or oversized segment';
  if (path.filter((s) => s === '**').length > 1) return 'a path takes ** once';
  return { source, index: m[1] === undefined ? 0 : Number(m[1]), path };
}

/**
 * Compile a validated check into `{ phase, test(args, self, ret, budget), uses }`. `test` answers true for
 * a violation, false for none, and undefined when it could not finish. `budget.context`, where the runtime
 * gives one, resolves variables and keeps state (`variable(kind, name, self)`, `store(scope, self)`); without
 * it a check that needs either is inconclusive. `uses.request` says the check reads or keeps per-request
 * state. Call `checkProblem` first; this assumes a well-formed check.
 */
export function compileCheck(check) {
  const phase = { entry: false, exit: false };
  const uses = { request: false, instance: false, site: false };
  const node = compileNode(check, phase, uses);
  const test = (args, self, ret, budget) => node({ args, self, ret, item: undefined }, budget);
  return { phase: phase.exit ? 'return' : 'entry', test, uses };
}

/** Three-valued: a violation anywhere decides `any`, a pass anywhere decides `all`; otherwise unknown stays unknown. */
function compileNode(check, phase, uses) {
  if (hasOwn(check, 'all')) {
    const parts = check.all.map((c) => compileNode(c, phase, uses));
    return (ctx, b) => {
      let unknown = false;
      for (const p of parts) {
        const v = p(ctx, b);
        if (v === false) return false;
        if (v !== true) unknown = true;
      }
      return unknown ? undefined : true;
    };
  }
  if (hasOwn(check, 'any')) {
    const parts = check.any.map((c) => compileNode(c, phase, uses));
    return (ctx, b) => {
      let unknown = false;
      for (const p of parts) {
        const v = p(ctx, b);
        if (v === true) return true;
        if (v !== false) unknown = true;
      }
      return unknown ? undefined : false;
    };
  }
  if (hasOwn(check, 'not')) {
    const inner = compileNode(check.not, phase, uses);
    return (ctx, b) => {
      const v = inner(ctx, b);
      return v === true ? false : v === false ? true : undefined;
    };
  }
  const target = parseTarget(check.on, true);
  if (target.source === 'return') phase.exit = true;
  else if (target.source !== 'item') phase.entry = true;
  if (check.type === 'inherited') {
    // Read up to the object that should own the key, then ask where the key comes from.
    const key = target.path[target.path.length - 1];
    const parent = target.path.slice(0, -1);
    const functions = check.value?.functions === true;
    return (ctx, budget) => anyAt(rootOf(target, ctx), parent, 0, (v, b) => inheritedData(v, key, b, functions), budget, ctx);
  }
  let leaf = hasOwn(check, 'match') ? engineLeaf(check.match) : nativeLeaf(check, phase, uses);
  if (hasOwn(check, 'read')) {
    const field = binaryField(check.read);
    const compare = leaf;
    // Data without the field has nothing to compare: the leaf does not hold, notEquals included.
    leaf = (v, budget, ctx) => {
      const n = field(v);
      return n === undefined ? false : compare(n, budget, ctx);
    };
  }
  const { path } = target;
  return (ctx, budget) => anyAt(rootOf(target, ctx), path, 0, leaf, budget, ctx);
}

/** The value a target starts from. */
function rootOf({ source, index }, ctx) {
  // `args` is the hook's own array, or the function's `arguments` read before its body runs: indexes are
  // plain data on both, so they are read directly rather than through a property descriptor.
  if (source === 'arg') return ctx.args == null || index >= ctx.args.length ? undefined : ctx.args[index];
  if (source === 'args') return ctx.args;
  if (source === 'this') return ctx.self;
  if (source === 'item') return ctx.item;
  return ctx.ret;
}

/**
 * Whether a host, origin or URL is one a NO_PROXY value sends straight, read as proxy-from-env (axios and
 * others) reads it: entries split on commas and spaces, case ignored; `*` every host; an entry with
 * `:<port>` only for that port; one starting with `.` or `*` for the hosts whose name ends with the rest;
 * any other for that host exactly. Undefined where the variable is not set.
 */
function noProxyMatcher(text) {
  if (typeof text !== 'string') return () => undefined;
  const entries = [];
  for (const raw of text.toLowerCase().split(/[\s,]+/, 1024)) {
    if (raw === '') continue;
    if (raw === '*') return (v) => hostAndPort(v) !== null;
    const m = /^(.+):(\d+)$/.exec(raw);
    const host = m ? m[1] : raw;
    entries.push({ port: m ? Number(m[2]) : 0, suffix: /^[.*]/.test(host) ? host.replace(/^\*/, '') : null, host });
    if (entries.length >= CHECK_LIMITS.maxListItems * 4) break;
  }
  return (v) => {
    const at = hostAndPort(v);
    if (at === null) return undefined;
    return entries.some((e) => (!e.port || e.port === at.port) && (e.suffix !== null ? at.host.endsWith(e.suffix) : at.host === e.host));
  };
}

/** A host's name (lowercase, no brackets) and port (the scheme's default for a URL, else 0), or null. */
function hostAndPort(v) {
  if (typeof v !== 'string' || v.length > 2048) return null;
  try {
    if (v.includes('://')) {
      const url = new URL(v);
      const port = url.port !== '' ? Number(url.port) : url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : url.protocol === 'http:' || url.protocol === 'ws:' ? 80 : 0;
      return { host: url.hostname.toLowerCase().replace(/^\[|\]$/g, ''), port };
    }
  } catch {
    return null;
  }
  const bracketed = /^\[([0-9a-f:.]+)\](?::(\d+))?$/i.exec(v);
  if (bracketed) return { host: bracketed[1].toLowerCase(), port: bracketed[2] ? Number(bracketed[2]) : 0 };
  const m = /^([^\s/?#@:]+)(?::(\d+))?$/.exec(v);
  return m ? { host: m[1].toLowerCase().replace(/\.$/, ''), port: m[2] ? Number(m[2]) : 0 } : null;
}

/**
 * A compiled ref: `(ctx, budget) => value`, `UNREADABLE` or `UNRESOLVED`. `fromSite` marks a `$site.…`
 * value, which comes from the guard's configuration, not from application code.
 */
function compileRef(ref, phase, uses) {
  const parsed = parseRef(ref, true);
  if (parsed.variable === 'now') return Object.assign(() => Date.now(), { isNow: true });
  if (parsed.variable === 'env') {
    // Read once, as the rule is compiled: the process's own configuration, never anything a request sets.
    const value = environmentValue(parsed.name);
    return Object.assign(() => value, { fromEnv: true, envName: parsed.name });
  }
  if (parsed.variable !== undefined) {
    const { variable: kind, name } = parsed;
    if (kind === 'request') uses.request = true;
    else if (kind === 'instance') uses.instance = true;
    else uses.site = true;
    const sent = kind === 'request' && name.startsWith('query.');
    return Object.assign((ctx, budget) => {
      const context = budget?.context;
      if (!context || typeof context.variable !== 'function') return UNRESOLVED;
      try {
        const v = context.variable(kind, name, ctx.self);
        return sent && v === undefined ? NOT_SENT : v;
      } catch {
        return UNRESOLVED;
      }
    }, { fromSite: kind === 'site' });
  }
  if (parsed.source === 'return') phase.exit = true;
  else if (parsed.source !== 'item') phase.entry = true;
  return (ctx, budget) => {
    const v = readPath(rootOf(parsed, ctx), parsed.path, budget);
    return v === UNREADABLE_VALUE ? UNREADABLE : v;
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
function anyAt(value, path, i, leaf, budget, ctx) {
  // A value behind an accessor this file cannot read is unknown, never absent or empty.
  if (value === UNREADABLE) return undefined;
  if (i === path.length) return leaf(value, budget, ctx);
  const segment = path[i];
  if (segment === '**') return anyDepth(value, path, i, leaf, budget, ctx);
  if (segment !== '*') return anyAt(read(value, segment, budget), path, i + 1, leaf, budget, ctx);
  if (value === null || typeof value !== 'object') return false;
  let unknown = false;
  const visit = (child) => {
    const v = anyAt(child, path, i + 1, leaf, budget, ctx);
    if (v !== true && v !== false) unknown = true;
    return v === true;
  };
  const collection = collectionOf(value);
  if (collection !== null) {
    const done = eachEntry(collection, budget, (key, child) => visit(child));
    if (done === true) return true;
    if (done === undefined) return undefined;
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

/** How many levels `**` goes down: a value nested deeper leaves the check inconclusive. */
const MAX_ANY_DEPTH = 64;

/**
 * `**`: the rest of the path read at the value itself and at every value under it, through own keys,
 * array elements and collection entries, each value once, every step charged to the budget. True where
 * any of them holds.
 */
function anyDepth(value, path, i, leaf, budget, ctx) {
  const seen = new Set();
  let unknown = false;
  const walk = (node, depth) => {
    const here = anyAt(node, path, i + 1, leaf, budget, ctx);
    if (here === true) return true;
    if (here !== false) unknown = true;
    if (node === null || typeof node !== 'object' || seen.has(node)) return false;
    if (!spend(budget)) return undefined;
    if (isProxyValue(node)) {
      unknown = true;
      return false;
    }
    if (depth >= MAX_ANY_DEPTH) {
      unknown = true;
      return false;
    }
    seen.add(node);
    // Binary data is a value, not a list of values to walk.
    if (IS_VIEW(node) || mayBeBinary(node)) return false;
    const visit = (child) => {
      if (child === UNREADABLE) {
        unknown = true;
        return false;
      }
      const v = walk(child, depth + 1);
      if (v === undefined) unknown = true;
      return v === true;
    };
    const collection = collectionOf(node);
    if (collection !== null) return eachEntry(collection, budget, (key, child) => visit(child));
    if (isArrayLike(node)) {
      const length = lengthOfList(node);
      for (let k = 0; k < length; k++) {
        if (!spend(budget)) return undefined;
        if (visit(read(node, k))) return true;
      }
      return false;
    }
    return eachOwnKey(node, budget, (key) => visit(read(node, key)));
  };
  const done = walk(value, 0);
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
// A request value the request did not send.
const NOT_SENT = Symbol('not sent');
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

// Built-in prototypes a polluted key may sit on besides the end of a chain (`Object.prototype`).
const BUILTIN_PROTOTYPES = new Set([Array.prototype, Function.prototype]);
// Their own functions when this module loaded, by key: a function there is polluted only where it is
// not one of these.
const BUILTIN_FUNCTIONS = new Map();
for (const proto of [Object.prototype, Array.prototype, Function.prototype]) {
  const own = new Map();
  for (const key of Reflect.ownKeys(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, key);
    if (d && typeof d.value === 'function') own.set(key, d.value);
  }
  BUILTIN_FUNCTIONS.set(proto, own);
}
const BUILTIN_NAMES = new Set([...BUILTIN_FUNCTIONS.values()].flatMap((own) => [...own.keys()]));

/** Whether a function found on a built-in prototype `proto` under `key` was put there since load. */
function addedFunction(proto, key, fn) {
  const own = BUILTIN_FUNCTIONS.get(proto);
  // Another realm's prototypes: its built-ins are other functions of the same names.
  if (own === undefined) return !BUILTIN_NAMES.has(key);
  return own.get(key) !== fn;
}

/**
 * Whether `value` lacks `key` as an own property but finds it as data (not `undefined`, and not a
 * function unless `functions`, then not one the prototype had when this module loaded) on `Object.prototype` (the end of its prototype chain, in any realm) or on `Array.prototype` or
 * `Function.prototype`: what a polluted prototype supplies to a read like `config.proxy`. Defaults an
 * object inherits from another object (`Object.create(defaults)`), a class's methods and its getters do
 * not count. Undefined where a proxy stands on the way or the budget runs out.
 */
function inheritedData(value, key, budget, functions = false) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  if (isProxyValue(value)) return undefined;
  try {
    if (hasOwn(value, key)) return false;
    let proto = Object.getPrototypeOf(value);
    for (let depth = 0; proto !== null && depth < 32; depth++) {
      if (!spend(budget)) return undefined;
      if (isProxyValue(proto)) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      const next = Object.getPrototypeOf(proto);
      if (descriptor !== undefined) {
        if (!hasOwn(descriptor, 'value') || descriptor.value === undefined) return false;
        if (!(next === null || BUILTIN_PROTOTYPES.has(proto))) return false;
        if (typeof descriptor.value !== 'function') return true;
        // Pollution by assignment or a merge makes enumerable properties; a polyfill defines its methods
        // non-enumerable.
        return functions && descriptor.enumerable === true && addedFunction(proto, key, descriptor.value);
      }
      proto = next;
    }
  } catch {
    return undefined;
  }
  return false;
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
  const proto = typeof ctor === 'function' || (ctor !== null && typeof ctor === 'object') ? ctor.prototype ?? null : null;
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
addGetters(ArrayBuffer, ['byteLength']);
addGetters(Object.getPrototypeOf(Uint8Array), ['length', 'byteLength', 'byteOffset', 'buffer']);
addGetters(DataView, ['byteLength', 'byteOffset', 'buffer']);
addGetters(globalThis.Blob, ['size', 'type']);
// Node's `KeyObject`, where the platform has one: its type and key details, never key material.
const KEY_OBJECT = (() => {
  try {
    return globalThis.process?.getBuiltinModule?.('node:crypto')?.KeyObject ?? null;
  } catch {
    return null;
  }
})();
// The getters live on the key kinds' own prototypes: take them from a secret key and an Ed25519 public key
// (from a fixed public value), both cheap to make.
const KEY_PROTOS = (() => {
  // `process` taken whole first: edge bundlers warn on `process.getBuiltinModule`. Node only, as KEY_OBJECT says.
  const node = KEY_OBJECT === null ? null : globalThis.process;
  const crypto = node === null ? null : node.getBuiltinModule('node:crypto');
  const protos = new Set();
  const chain = (sample) => {
    for (let p = Object.getPrototypeOf(sample); p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) protos.add(p);
  };
  try {
    chain(crypto.createSecretKey(new Uint8Array(16)));
    chain(crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' }, format: 'jwk' }));
  } catch {
    // Not on this platform, or not these key kinds.
  }
  return [...protos];
})();
const KEY_READS = new Set(['type', 'asymmetricKeyType', 'asymmetricKeyDetails', 'symmetricKeySize']);
// Node's own type tests, where the platform has them: a Proxy is never read through a built-in getter or
// tested for a brand, since the getter or the test could reach its traps.
const NODE_TYPES = (() => {
  try {
    return globalThis.process?.getBuiltinModule?.('node:util')?.types ?? null;
  } catch {
    return null;
  }
})();
const IS_PROXY = typeof NODE_TYPES?.isProxy === 'function' ? NODE_TYPES.isProxy : null;
const IS_KEY_OBJECT = typeof NODE_TYPES?.isKeyObject === 'function' ? NODE_TYPES.isKeyObject : null;
export const isProxyValue = (v) => IS_PROXY !== null && IS_PROXY(v);

/**
 * A key object as Node made it: Node says it is one, it is no Proxy, its prototype is one of the key
 * kinds' own, and it has no string-keyed own property, so the key getters (which read one another through
 * `this`) run only Node's code.
 */
function isRealKeyObject(v) {
  if (IS_KEY_OBJECT === null || !isObjectLike(v) || isProxyValue(v)) return false;
  try {
    return IS_KEY_OBJECT(v) && KEY_PROTOS.includes(Object.getPrototypeOf(v)) && Object.getOwnPropertyNames(v).length === 0;
  } catch {
    return false;
  }
}

/** A key object's type or details, by Node's own getter; NONE for anything else. */
function keyRead(value, key) {
  if (!KEY_READS.has(key) || !isRealKeyObject(value)) return NONE;
  for (let p = Object.getPrototypeOf(value); p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    const get = ownOf(p, key, 'get');
    if (get === null) continue;
    try {
      return Reflect.apply(get, value, []);
    } catch {
      return UNREADABLE;
    }
  }
  return NONE;
}

const HEADERS_PROTO = globalThis.Headers?.prototype ?? null;
const PARAMS_PROTO = globalThis.URLSearchParams?.prototype ?? null;
const FORM_PROTO = globalThis.FormData?.prototype ?? null;
const HEADERS_GET = ownOf(globalThis.Headers?.prototype, 'get', 'value');
const PARAMS_GET = ownOf(globalThis.URLSearchParams?.prototype, 'get', 'value');
const FORM_GET = ownOf(globalThis.FormData?.prototype, 'get', 'value');
const MAP_GET = ownOf(Map.prototype, 'get', 'value');
const MAP_HAS = ownOf(Map.prototype, 'has', 'value');

/** An ordinary object or array, which no built-in read applies to: spares the brand checks. */
function isPlain(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || proto === Array.prototype;
}

/** A built-in read of `value[key]`, or `NONE` when none applies. */
function builtinRead(value, key, budget) {
  if (isProxyValue(value)) return UNREADABLE;
  if (isPlain(value)) return NONE;
  const asKey = keyRead(value, key);
  if (asKey !== NONE) return asKey;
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
  // An entry of a fetch `Headers` (by case-insensitive name), of a `URLSearchParams` or `FormData` (its
  // first value), or of a `Map` (by a string key).
  for (const [proto, get] of [[HEADERS_PROTO, HEADERS_GET], [PARAMS_PROTO, PARAMS_GET], [FORM_PROTO, FORM_GET], [Map.prototype, MAP_GET]]) {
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

// Collections a check iterates without running application code: the platform's own `entries` or `values`
// and its iterator's `next`, both taken when this module loads. A value whose prototype chain says one
// type but which is not one fails the method's own brand check, and is read as an ordinary object.
const COLLECTIONS = [];
function addCollection(ctor, method, keyed, sample) {
  try {
    const proto = typeof ctor === 'function' ? ctor.prototype : null;
    const entries = ownOf(proto, method, 'value');
    if (entries === null) return;
    const iterator = Reflect.apply(entries, sample(), []);
    const next = ownOf(Object.getPrototypeOf(iterator), 'next', 'value');
    if (next !== null) COLLECTIONS.push({ proto, entries, next, keyed });
  } catch {
    // Not on this platform.
  }
}
addCollection(Map, 'entries', true, () => new Map());
addCollection(Set, 'values', false, () => new Set());
addCollection(globalThis.Headers, 'entries', true, () => new globalThis.Headers());
addCollection(globalThis.URLSearchParams, 'entries', true, () => new globalThis.URLSearchParams());
addCollection(globalThis.FormData, 'entries', true, () => new globalThis.FormData());

/** The collection `value` is, as `{ iterator, next, keyed }`, or null. */
function collectionOf(value) {
  if (value === null || typeof value !== 'object' || isProxyValue(value) || isPlain(value)) return null;
  for (const { proto, entries, next, keyed } of COLLECTIONS) {
    if (!Reflect.apply(inChain, proto, [value])) continue;
    try {
      return { iterator: Reflect.apply(entries, value, []), next, keyed };
    } catch {
      // Not a value of that type.
    }
  }
  return null;
}

/**
 * Calls `fn(key, value)` for each entry of a collection (`key` undefined for a `Set`), one unit of budget
 * each, stopping when `fn` returns true. True if it did, false once every entry was seen, undefined if the
 * budget ran out first.
 */
function eachEntry({ iterator, next, keyed }, budget, fn) {
  try {
    for (;;) {
      const step = Reflect.apply(next, iterator, []);
      if (step.done) return false;
      if (!spend(budget)) return undefined;
      const entry = step.value;
      if (keyed ? fn(entry[0], entry[1]) : fn(undefined, entry)) return true;
    }
  } catch {
    return undefined;
  }
}

/**
 * Calls `fn(item)` for each element of `value`: an array or typed array (the element), a collection (`{ key,
 * value }`, or the element of a `Set`), or an object (`{ key, value }` per own key). True if `fn` returned
 * true, false once every element was seen, undefined if the budget ran out first; null for a value with no
 * elements to count.
 */
function eachElement(value, budget, fn) {
  if (value === null || typeof value !== 'object') return null;
  const collection = collectionOf(value);
  if (collection !== null) {
    return eachEntry(collection, budget, (key, v) => fn(collection.keyed ? pair(key, v) : v));
  }
  if (isArrayLike(value)) {
    const length = lengthOfList(value);
    for (let k = 0; k < length; k++) {
      if (!spend(budget)) return undefined;
      if (fn(read(value, k))) return true;
    }
    return false;
  }
  return eachOwnKey(value, budget, (key) => fn(pair(key, read(value, key))));
}

function pair(key, value) {
  const item = Object.create(null);
  item.key = key;
  item.value = value;
  return item;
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
  return Array.isArray(value) || ArrayBuffer.isView(value) || (!isProxyValue(value) && hasOwn(value, 'callee') && !hasTagGetter(value) && Object.prototype.toString.call(value) === '[object Arguments]');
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

/** Whether a check tree reads nothing but `item`: no argument, state, variable or request. */
function readsItemOnly(check, depth = 0) {
  if (!check || typeof check !== 'object' || depth > 16) return false;
  if (Array.isArray(check.all)) return check.all.every((c) => readsItemOnly(c, depth + 1));
  if (Array.isArray(check.any)) return check.any.every((c) => readsItemOnly(c, depth + 1));
  if (check.not) return readsItemOnly(check.not, depth + 1);
  if (typeof check.on !== 'string' || !/^item(?:\.|$)/.test(check.on)) return false;
  if (hasOwn(check, 'ref') || hasOwn(check, 'where') || STATE_TYPES.has(check.type) || check.type === 'fromRequest') return false;
  return true;
}

function isScalar(v) {
  const t = typeof v;
  return t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint';
}

/**
 * Compiled once per rule. `g` and `y` are dropped: one instance serves every call, and either would carry
 * `lastIndex` over. The pattern is in the linear-time subset (checked when the rule is read), so it reads
 * the whole value, up to `MAX_REGEX_TEXT` characters; past that the check cannot say.
 */
/**
 * A reader of one field of binary data (a Buffer, typed array, DataView or ArrayBuffer): the number at
 * the offset, or undefined where the value is not binary or ends first.
 */
function binaryField(spec) {
  const [, kind, at] = BINARY_FIELD.exec(spec);
  const offset = Number(at);
  const width = kind === 'uint8' ? 1 : kind.startsWith('uint16') ? 2 : 4;
  const little = kind.endsWith('le');
  return (v) => {
    if (v === null || typeof v !== 'object' || isProxyValue(v)) return undefined;
    let bytes;
    try {
      if (IS_VIEW(v)) bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      else if (mayBeBinary(v)) bytes = new Uint8Array(v);
      else return undefined;
    } catch {
      return undefined;
    }
    if (offset + width > bytes.length) return undefined;
    let n = 0;
    for (let i = 0; i < width; i++) n += bytes[offset + (little ? i : width - 1 - i)] * 2 ** (8 * i);
    return n;
  };
}

/** More than `max` matches of a pattern in a string, counted without overlap. */
function countMatchesLeaf({ pattern, max }) {
  const compiled = probeRegExp(pattern);
  if (compiled === null) return () => undefined;
  const regex = new RegExp(compiled.source, `${compiled.flags.replace(/[gy]/g, '')}g`);
  return (v, budget) => {
    if (typeof v !== 'string') return false;
    if (v.length > MAX_REGEX_TEXT) return undefined;
    regex.lastIndex = 0;
    let n = 0;
    for (let m = regex.exec(v); m !== null; m = regex.exec(v)) {
      if (!spend(budget)) return undefined;
      if (++n > max) return true;
      // An empty match moves on by one, so the count ends.
      if (m[0] === '') regex.lastIndex++;
    }
    return false;
  };
}

function regexLeaf(pattern) {
  const compiled = probeRegExp(pattern);
  if (compiled === null) return () => undefined;
  const regex = new RegExp(compiled.source, compiled.flags.replace(/[gy]/g, ''));
  return (v) => {
    if (!isScalar(v)) return false;
    const text = typeof v === 'string' ? v : String(v);
    if (text.length > MAX_REGEX_TEXT) return undefined;
    return regex.test(text);
  };
}

function nativeLeaf(check, phase, uses) {
  const { type, value } = check;
  if (STATE_TYPES.has(type)) return stateLeaf(check, phase, uses);
  if (hasOwn(check, 'ref') || OPERAND_TYPES.has(type) || type === 'ownKeyOf') return operandLeaf(check, phase, uses);
  switch (type) {
    case 'fromRequest': {
      uses.request = true;
      const coordinates = Array.isArray(value) ? value : null;
      // With `where`, only a request input that passes it (as `item`) counts: shell syntax the request
      // sent, not shell syntax the application wrote around a request value.
      const where = hasOwn(check, 'where') ? compileNode(check.where, phase, uses) : null;
      // A `where` that reads only the input (`item`) gives the same answer for an input on every call of a
      // request: the inputs that pass it are found once per request, and only those are searched for.
      const itemOnly = where !== null && readsItemOnly(check.where);
      const passing = new WeakMap();
      const passingOf = (inputs, ctx, budget) => {
        let found = passing.get(inputs);
        if (found !== undefined) return found;
        // `whole`: every input that passes, matched as the whole value; `strings`: those long enough to be
        // looked for inside a value too.
        const whole = new Set();
        const strings = [];
        let unknown = false;
        for (const input of inputs.exact) {
          if (!spend(budget)) return null;
          const hit = where({ ...ctx, item: input }, budget);
          if (hit === true) {
            whole.add(input);
            if (input.length >= MIN_FROM_REQUEST_WHERE_LENGTH) strings.push(input);
          } else if (hit !== false) {
            // An answer cut short by the budget is not kept: another call, with budget left, can decide it.
            if (!(budget.left > 0)) return null;
            unknown = true;
          }
        }
        found = { whole, strings, unknown };
        passing.set(inputs, found);
        return found;
      };
      // Whether the value came from the current request: it equals one of the request's values or field
      // names, or holds one of its strings of 8 to 256 characters (a URL built around a query parameter).
      // Names and numbers match whole values only. Lazy: the inputs are read when a check first asks, once
      // per request. A coordinate that could not be read leaves a check that found nothing inconclusive.
      // With no `where`, or one that reads only the input, the answer for a value depends on the request's
      // inputs alone: kept per request (one inputs object each), for the calls that pass the same value.
      const memoised = where === null || itemOnly;
      const answers = new WeakMap();
      const search = (v, text, inputs, budget, ctx) => {
        let unknown = !inputs.complete;
        // Whether a request input that reached the value counts: true, false, or undefined when unknown.
        const counts = (input) => (where === null ? true : where({ ...ctx, item: input }, budget));
        if (itemOnly) {
          const found = passingOf(inputs, ctx, budget);
          if (found === null) return undefined;
          if (found.unknown) unknown = true;
          if (found.whole.has(text)) return true;
          if (typeof v === 'number' || text.length > MAX_FROM_REQUEST_TEXT) return unknown ? undefined : false;
          const cost = 1 + (text.length >> 8);
          for (const input of found.strings) {
            if (input.length > text.length) continue;
            for (let i = 0; i < cost; i++) if (!spend(budget)) return undefined;
            if (text.includes(input)) return true;
          }
          return unknown ? undefined : false;
        }
        if (inputs.exact.has(text)) {
          const hit = counts(text);
          if (hit === true) return true;
          if (hit !== false) unknown = true;
        }
        if (typeof v === 'string' && where !== null && text.length <= MAX_FROM_REQUEST_TEXT) {
          // With `where`, shorter request strings (`x;id`, `../x`) are looked for inside the value too: only
          // those that pass `where` count, which keeps an ordinary short value from matching.
          const cost = 1 + (text.length >> 8);
          for (const input of inputs.exact) {
            if (input.length < MIN_FROM_REQUEST_WHERE_LENGTH || input.length >= MIN_FROM_REQUEST_LENGTH || input === text) continue;
            for (let i = 0; i < cost; i++) if (!spend(budget)) return undefined;
            if (!text.includes(input)) continue;
            const hit = counts(input);
            if (hit === true) return true;
            if (hit !== false) unknown = true;
          }
        }
        if (typeof v === 'string' && text.length >= MIN_FROM_REQUEST_LENGTH && text.length <= MAX_FROM_REQUEST_TEXT) {
          // Each search costs by the length looked in, so a long value against many inputs stays bounded.
          const cost = 1 + (text.length >> 8);
          for (const input of inputs.contained) {
            // A request string longer than the value cannot sit inside it: no search, no cost.
            if (input.length >= text.length) continue;
            for (let i = 0; i < cost; i++) if (!spend(budget)) return undefined;
            if (!text.includes(input)) continue;
            const hit = counts(input);
            if (hit === true) return true;
            if (hit !== false) unknown = true;
          }
        }
        return unknown ? undefined : false;
      };
      return (v, budget, ctx) => {
        if (typeof v !== 'string' && typeof v !== 'number') return false;
        const text = String(v);
        if (text.length > CHECK_LIMITS.maxTextLength) return undefined;
        const context = budget?.context;
        let inputs;
        try {
          inputs = context && typeof context.requestInputs === 'function' ? context.requestInputs(coordinates) : UNRESOLVED;
        } catch {
          inputs = UNRESOLVED;
        }
        if (inputs === UNRESOLVED || inputs === null || typeof inputs !== 'object') return undefined;
        if (!memoised || text.length > MAX_FROM_REQUEST_TEXT) return search(v, text, inputs, budget, ctx);
        let known = answers.get(inputs);
        const key = typeof v === 'number' ? `n${text}` : `s${text}`;
        if (known?.has(key)) return known.get(key);
        const answer = search(v, text, inputs, budget, ctx);
        // Only a definite answer is kept: one cut short by the budget may come out otherwise next time.
        if (answer !== undefined) {
          if (!known) answers.set(inputs, (known = new Map()));
          if (known.size < 256) known.set(key, answer);
        }
        return answer;
      };
    }
    case 'brand': {
      const tests = (Array.isArray(value) ? value : [value]).map((name) => BRAND_TESTS[name]).filter(Boolean);
      return (v) => tests.some((t) => t(v));
    }
    case 'constructorName': {
      const names = new Set(Array.isArray(value) ? value : [value]);
      return (v) => {
        const name = constructorNameOf(v);
        return name !== null && names.has(name);
      };
    }
    case 'count': {
      const where = hasOwn(check, 'where') ? compileNode(check.where, phase, uses) : null;
      return (v, budget, ctx) => {
        let n = 0;
        let unknown = false;
        const done = eachElement(v, budget, (item) => {
          if (where !== null) {
            const hit = where({ ...ctx, item }, budget);
            if (hit !== true) {
              if (hit !== false) unknown = true;
              return false;
            }
          }
          return ++n > value;
        });
        if (done === null) return false;
        if (done === true) return true;
        return done === undefined || unknown ? undefined : false;
      };
    }

    case 'maxLength':
      return (v) => {
        const n = lengthOf(v);
        return n !== null && n > value;
      };
    case 'maxDepth':
      return (v, budget) => depthExceeds(v, value, budget);
    case 'callDepth':
      // More calls of this function running than `value`, this one included.
      return (v, budget) => {
        const context = budget?.context;
        if (!context || typeof context.callDepth !== 'function') return undefined;
        const depth = context.callDepth(value + 1, budget);
        return typeof depth === 'number' ? depth > value : undefined;
      };
    case 'maxNodes':
      return (v, budget) => totalExceeds(v, value, budget, () => 1);
    case 'maxBytes':
      return (v, budget) => totalExceeds(v, value, budget, valueBytes);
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
    case 'regex':
      return regexLeaf(value);
    case 'countMatches':
      return countMatchesLeaf(value);
    default:
      return () => false;
  }
}

/** A leaf with a second operand, from `value` or `ref`. */
function operandLeaf(check, phase, uses) {
  const { type, value } = check;
  const factor = typeof check.factor === 'number' ? check.factor : 1;
  const operand = hasOwn(check, 'ref') ? compileRef(check.ref, phase, uses) : () => value;
  const fromSite = operand.fromSite === true;
  // A NO_PROXY list, fixed when the rule compiled: matched as the HTTP clients that read it match it.
  const noProxy = type === 'hostIn' && operand.fromEnv === true && /^(?:npm_config_)?no_proxy$/i.test(String(operand.envName))
    ? noProxyMatcher(operand())
    : null;
  // The corrected reading of a NO_PROXY list: fixed when the list is, else built for the last list seen.
  const constant = !hasOwn(check, 'ref') || operand.fromEnv === true;
  let fixed = type === 'noProxy' && constant ? fixedNoProxyMatcher(operand()) : null;
  let fixedFor;
  const listed = type === 'in' && !hasOwn(check, 'ref') ? new Set(value) : null;
  const hosts = type === 'hostIn' && !hasOwn(check, 'ref') ? hostList(value) : null;
  return (v, budget, ctx) => {
    const o = listed !== null || hosts !== null ? null : operand(ctx, budget);
    // A ref that is absent, unreadable or not resolved: nothing to compare with.
    // A query parameter the request did not send: nothing to compare with, and nothing unknown.
    if (o === NOT_SENT) return false;
    if (o === UNREADABLE || o === UNRESOLVED || (o === undefined && listed === null && hosts === null)) return undefined;
    switch (type) {
      case 'equals':
      case 'notEquals':
        // Compared by identity, so only a scalar operand says anything.
        if (o !== null && (typeof o === 'object' || typeof o === 'function')) return undefined;
        return type === 'equals' ? v === o : v !== o;
      case 'lessThan':
      case 'lessThanOrEqual':
      case 'greaterThan':
      case 'greaterThanOrEqual': {
        // Against the time, an ISO-8601 date or date-time is its time in milliseconds.
        const x = operand.isNow === true && typeof v === 'string' ? isoTime(v) ?? epochDigits(v) : numberOf(v);
        if (x === null) return false;
        const n = numberOf(o);
        if (n === null) return undefined;
        const bound = n * factor;
        if (type === 'lessThan') return x < bound;
        if (type === 'lessThanOrEqual') return x <= bound;
        if (type === 'greaterThan') return x > bound;
        return x >= bound;
      }
      case 'startsWith':
      case 'within': {
        if (typeof v !== 'string') return false;
        if (typeof o !== 'string' || o === '') return undefined;
        if (v.length > CHECK_LIMITS.maxTextLength) return undefined;
        if (type === 'startsWith') return v.startsWith(o);
        // A path with `.` or `..` segments is not resolved yet: where it ends up is not known here.
        if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(v)) return undefined;
        // `v` is `o` or a path under it, with either separator; a trailing separator on `o` changes nothing.
        const base = o.length > 1 ? o.replace(/[\\/]+$/, '') : o;
        if (v === base || base === '/' && v.startsWith('/')) return true;
        return v.startsWith(`${base}/`) || v.startsWith(`${base}\\`);
      }
      case 'in': {
        if (listed !== null) return listed.has(v);
        return anyInList(o, budget, (item) => item === v);
      }
      case 'noProxy': {
        if (typeof v !== 'string') return false;
        if (!constant) {
          if (typeof o !== 'string') return undefined;
          if (fixedFor !== o) {
            fixed = fixedNoProxyMatcher(o);
            fixedFor = o;
          }
        }
        return fixed(v);
      }
      case 'hostIn': {
        // The site's hostnames are normalised already; a list read from the call is normalised here.
        let set = hosts;
        if (set === null && fromSite && Array.isArray(o)) set = o;
        if (noProxy !== null) return typeof v === 'string' ? noProxy(v) : false;
        if (set === null && typeof o === 'string') {
          // One host, origin or URL read from the call (the host a redirect starts from): that hostname
          // exactly, never a `*.` pattern, and nothing to compare with when it is not a hostname.
          const one = normalizeHost(o);
          if (one === null || one.startsWith('*.')) return undefined;
          set = [one];
        }
        if (set === null) {
          const items = [];
          const done = anyInList(o, budget, (item) => {
            if (typeof item === 'string' && items.length < CHECK_LIMITS.maxListItems) items.push(item);
            return false;
          });
          if (done === undefined) return undefined;
          set = hostList(items);
        }
        // No hostname to compare with (an unresolved `$site.hosts`): nothing can be said.
        if (set.length === 0) return undefined;
        if (typeof v !== 'string') return false;
        return hostInSet(v, set);
      }
      case 'ownKeyOf': {
        if (typeof v !== 'string' && typeof v !== 'number') return false;
        if (o === null || (typeof o !== 'object' && typeof o !== 'function')) return undefined;
        if (MAP_HAS !== null && Reflect.apply(inChain, Map.prototype, [o])) {
          try {
            return Reflect.apply(MAP_HAS, o, [v]);
          } catch {
            // Not a Map: an ordinary object below.
          }
        }
        try {
          return hasOwn(o, String(v));
        } catch {
          return undefined;
        }
      }
      default:
        return false;
    }
  };
}

/**
 * Whether `fn` holds for an element of the list `o`, read as the walk reads arrays: own data only, one unit
 * of budget per element, at most `maxListItems` of them. Undefined when `o` is not a list or the walk could
 * not finish.
 */
function anyInList(o, budget, fn) {
  if (!Array.isArray(o) || isProxyValue(o)) return undefined;
  const length = lengthOfList(o);
  if (length > CHECK_LIMITS.maxListItems) return undefined;
  for (let k = 0; k < length; k++) {
    if (!spend(budget)) return undefined;
    const item = read(o, k, budget);
    if (item === UNREADABLE) return undefined;
    if (fn(item)) return true;
  }
  return false;
}

/** A number, or a string of decimal digits (a header's value) read as one; null for anything else. */
// An ISO-8601 calendar date, or date and time, with an optional zone.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/** A string of 9 to 15 digits: a time since the epoch written as text. Shorter digit runs are years or dates. */
function epochDigits(v) {
  // A number as written, as a number operand is: seconds take a factor of 0.001 on the rule.
  return /^\s*\d{9,15}(?:\.\d{1,15})?\s*$/.test(v) ? Number(v) : null;
}

/** An ISO-8601 string's time in milliseconds since the epoch, read as `Date` reads it; null otherwise. */
function isoTime(v) {
  if (typeof v !== 'string' || v.length > 40 || !ISO_DATE.test(v.trim())) return null;
  // A day its month does not have is not a date, though `Date` rolls it over.
  const [y, m, d] = v.trim().slice(0, 10).split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return null;
  let text = v.trim().replace(',', '.').replace(/(\.\d{3})\d+/, '$1');
  // A zone of hours alone, after a time: `Date` reads it with minutes.
  if (/[T ]/i.test(text)) text = text.replace(/([+-]\d{2})$/, '$1:00');
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : time;
}

function numberOf(o) {
  if (typeof o === 'number') return Number.isNaN(o) ? null : o;
  if (typeof o === 'string' && /^\s*\d{1,15}(?:\.\d{1,15})?\s*$/.test(o)) return Number(o);
  return null;
}

/**
 * A state leaf: counts calls, sums a number, or keeps a value, per request or per `this`. With a ref, the
 * count or sum is compared with that value times `factor` (a ratio of two sums): undefined while the ref is
 * not known.
 */
function stateLeaf(check, phase, uses) {
  const { type, value, key, scope } = check;
  if (scope === 'request') uses.request = true;
  else uses.instance = true;
  const operand = hasOwn(check, 'ref') ? compileRef(check.ref, phase, uses) : null;
  const factor = typeof check.factor === 'number' ? check.factor : 1;
  return (v, budget, ctx) => {
    const context = budget?.context;
    let store = null;
    try {
      store = context && typeof context.store === 'function' ? context.store(scope, ctx.self) : null;
    } catch {
      store = null;
    }
    // No request around this call, or no object to keep state on: nothing is counted.
    if (store === null || store === undefined) return undefined;
    if (!store.has(key) && store.size >= MAX_STATE_KEYS) return undefined;
    if (type === 'remember') {
      // Scalars only: a kept object would live as long as the request, and compares by identity anyway.
      if (isListScalar(v)) store.set(key, v);
      else store.delete(key);
      return false;
    }
    const before = store.get(key);
    // A sum only grows: a negative number from the call does not take back what was counted.
    const add = type === 'calls' ? 1 : type === 'bytes' ? byteSize(v) : typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
    const now = (typeof before === 'number' ? before : 0) + add;
    store.set(key, now);
    if (operand !== null) {
      const n = numberOf(operand(ctx, budget));
      return n === null ? undefined : now > n * factor;
    }
    return value === undefined ? false : now > value;
  };
}

// The platform's own byte-length getters, taken when this module loads: they throw on anything but a real
// value of their type, so a look-alike object counts nothing.
const BYTE_LENGTHS = [
  Object.getPrototypeOf(Uint8Array.prototype),
  typeof ArrayBuffer === 'function' ? ArrayBuffer.prototype : null,
  typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer.prototype : null,
  typeof DataView === 'function' ? DataView.prototype : null,
].map((proto) => (proto ? Object.getOwnPropertyDescriptor(proto, 'byteLength')?.get ?? null : null)).filter(Boolean);

const IS_VIEW = typeof ArrayBuffer === 'function' && typeof ArrayBuffer.isView === 'function' ? ArrayBuffer.isView : () => false;
const BUFFER_BYTE_LENGTH = typeof globalThis.Buffer?.byteLength === 'function' ? globalThis.Buffer.byteLength : null;

/**
 * Whether reading a value's tag could run code: a `Symbol.toStringTag` anywhere on its chain, or a
 * proxy on it. An arguments object has neither.
 */
function hasTagGetter(value) {
  let at = value;
  for (let i = 0; i < 16 && at !== null; i++) {
    if (isProxyValue(at)) return true;
    try {
      if (Object.getOwnPropertyDescriptor(at, Symbol.toStringTag) !== undefined) return true;
      at = Object.getPrototypeOf(at);
    } catch {
      return true;
    }
  }
  return at !== null;
}

/**
 * Whether a value may be binary data: an ArrayBuffer view, or an object whose prototype chain has a
 * `byteLength` accessor (an ArrayBuffer of any realm). Read without running application code: no tag
 * getter, no `instanceof`.
 */
function mayBeBinary(v) {
  if (IS_VIEW(v)) return true;
  let proto = v;
  for (let i = 0; i < 4; i++) {
    try {
      proto = Object.getPrototypeOf(proto);
      if (proto === null || isProxyValue(proto)) return false;
      if (typeof Object.getOwnPropertyDescriptor(proto, 'byteLength')?.get === 'function') return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** The bytes a chunk carries: a Buffer, typed array, ArrayBuffer or DataView, or a string as UTF-8. */
function byteSize(v) {
  if (typeof v === 'string') {
    if (BUFFER_BYTE_LENGTH !== null) return BUFFER_BYTE_LENGTH(v, 'utf8');
    let n = 0;
    for (let i = 0; i < v.length; i++) {
      const c = v.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < v.length && (v.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
        n += 4;
        i++;
      } else n += 3;
    }
    return n;
  }
  if (v === null || typeof v !== 'object' || isProxyValue(v)) return 0;
  // Only what says it is binary is asked; the platform's getter then decides.
  if (!mayBeBinary(v)) return 0;
  for (const get of BYTE_LENGTHS) {
    try {
      return Reflect.apply(get, v, []);
    } catch {
      // Not this kind of value.
    }
  }
  return 0;
}

// Brands, decided by the platform's own checks taken when this module loads: a getter or method that
// throws on anything but a real value of its type, or the intrinsic typed-array tag. `Promise`, `Error`
// (where `Error.isError` is missing) and the function kinds are decided by the prototype chain.
const tryApply = (fn, value, args) => {
  try {
    Reflect.apply(fn, value, args);
    return true;
  } catch {
    return false;
  }
};
const isObjectLike = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');
// A brand test never runs on a Proxy: a Proxy is not a value of a built-in type, and testing it could
// reach its traps.
const brandable = (v) => isObjectLike(v) && !isProxyValue(v);
function getterBrand(ctor, key, except = null) {
  const get = ownOf(typeof ctor === 'function' ? ctor.prototype : null, key, 'get');
  return get === null ? () => false : (v) => brandable(v) && v !== except && tryApply(get, v, []);
}
function methodBrand(ctor, key, args) {
  const fn = ownOf(typeof ctor === 'function' ? ctor.prototype : null, key, 'value');
  return fn === null ? () => false : (v) => brandable(v) && tryApply(fn, v, args);
}
function chainBrand(ctor) {
  const proto = typeof ctor === 'function' ? ctor.prototype : null;
  return proto === null ? () => false : (v) => brandable(v) && Reflect.apply(inChain, proto, [v]);
}
const TYPED_TAG = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)?.get ?? null;
const typedTag = (v) => {
  if (TYPED_TAG === null || !brandable(v)) return undefined;
  try {
    return Reflect.apply(TYPED_TAG, v, []);
  } catch {
    return undefined;
  }
};
const fnKind = (sample) => {
  try {
    const proto = Object.getPrototypeOf(sample);
    return (v) => typeof v === 'function' && !isProxyValue(v) && Reflect.apply(inChain, proto, [v]);
  } catch {
    return () => false;
  }
};
const ERROR_IS = typeof Error.isError === 'function' ? Error.isError : null;
const BUFFER_PROTO = globalThis.Buffer?.prototype ?? null;
const BRAND_TESTS = Object.assign(Object.create(null), {
  Array: (v) => Array.isArray(v),
  Map: getterBrand(Map, 'size'),
  Set: getterBrand(Set, 'size'),
  WeakMap: methodBrand(WeakMap, 'has', [{}]),
  WeakSet: methodBrand(WeakSet, 'has', [{}]),
  Date: methodBrand(Date, 'getTime', []),
  RegExp: getterBrand(RegExp, 'source', RegExp.prototype),
  Promise: chainBrand(Promise),
  Error: ERROR_IS ? (v) => ERROR_IS(v) : chainBrand(Error),
  ArrayBuffer: getterBrand(ArrayBuffer, 'byteLength'),
  SharedArrayBuffer: getterBrand(globalThis.SharedArrayBuffer, 'byteLength'),
  DataView: getterBrand(DataView, 'byteLength'),
  TypedArray: (v) => typedTag(v) !== undefined,
  Buffer: (v) => typedTag(v) === 'Uint8Array' && BUFFER_PROTO !== null && Reflect.apply(inChain, BUFFER_PROTO, [v]),
  Function: (v) => typeof v === 'function',
  AsyncFunction: fnKind(async () => {}),
  GeneratorFunction: fnKind(function* generator() {}),
  AsyncGeneratorFunction: fnKind(async function* generator() {}),
  Request: getterBrand(globalThis.Request, 'url'),
  Response: getterBrand(globalThis.Response, 'status'),
  Headers: methodBrand(globalThis.Headers, 'has', ['a']),
  URL: getterBrand(globalThis.URL, 'href'),
  URLSearchParams: methodBrand(globalThis.URLSearchParams, 'has', ['a']),
  FormData: methodBrand(globalThis.FormData, 'has', ['a']),
  Blob: getterBrand(globalThis.Blob, 'size'),
  KeyObject: (v) => isRealKeyObject(v),
});
for (const name of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array']) {
  BRAND_TESTS[name] = (v) => typedTag(v) === name;
}

/** The name of the nearest constructor on the value's prototype chain, read as own data only; null if none. */
function constructorNameOf(v) {
  if (!brandable(v)) return null;
  try {
    let proto = Object.getPrototypeOf(v);
    for (let depth = 0; proto !== null && depth < 16; depth++) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'constructor');
      if (descriptor !== undefined) {
        if (!hasOwn(descriptor, 'value') || typeof descriptor.value !== 'function') return null;
        const name = Object.getOwnPropertyDescriptor(descriptor.value, 'name');
        return name !== undefined && hasOwn(name, 'value') && typeof name.value === 'string' ? name.value : null;
      }
      proto = Object.getPrototypeOf(proto);
    }
  } catch {
    return null;
  }
  return null;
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

/** What a value adds to a total in bytes: a string's UTF-8 bytes, a binary value's bytes, else 8. */
function valueBytes(v, key) {
  const own = typeof v === 'string' || (v !== null && typeof v === 'object') ? byteSize(v) : 8;
  return own + (typeof key === 'string' ? byteSize(key) : 0);
}

/**
 * Whether the values in a whole tree, each counted once with `measure` (and its key, where it has one),
 * add up to more than `limit`. Every value read is charged to the budget, so a tree past it is
 * inconclusive, never passed.
 */
function totalExceeds(root, limit, budget, measure) {
  let total = 0;
  const seen = new WeakSet();
  const stack = [[root, undefined]];
  while (stack.length > 0) {
    const [node, key] = stack.pop();
    if (!spend(budget)) return undefined;
    // What cannot be read could hold any amount.
    if (node === UNREADABLE) return undefined;
    total += measure(node, key);
    if (total > limit) return true;
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    if (isProxyValue(node)) return undefined;
    seen.add(node);
    if (IS_VIEW(node) || mayBeBinary(node)) continue;
    const collection = collectionOf(node);
    if (collection !== null) {
      const done = eachEntry(collection, budget, (k, child) => {
        stack.push([child, typeof k === 'string' ? k : undefined]);
        return false;
      });
      if (done === undefined) return undefined;
      continue;
    }
    if (isArrayLike(node)) {
      const length = lengthOfList(node);
      for (let k = 0; k < length; k++) {
        if (!spend(budget)) return undefined;
        stack.push([read(node, k), undefined]);
      }
      continue;
    }
    if (eachOwnKey(node, budget, (k) => (stack.push([read(node, k), k]), false)) === undefined) return undefined;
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

/**
 * Walks every container under `root` once, testing each own key against the paths. Breadth first: the
 * keys nearest the root are tested before the budget can run out in one deep or wide branch.
 */
function walkKeys(root, paths, budget) {
  const seen = new WeakSet([root]);
  const nodes = [root];
  for (let next = 0; next < nodes.length; next++) {
    const node = nodes[next];
    nodes[next] = undefined;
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
