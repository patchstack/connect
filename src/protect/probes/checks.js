// Declarative checks for probe rules.
//
// A check reads one value at a probe — an argument, `this`, or the return value, optionally followed by a
// property path — and says whether it is a violation, i.e. the kind of input the upstream fix for an
// advisory rejects. Checks are data compiled into closures over this file's code; nothing in a rule is ever
// evaluated as code. Scalar comparisons reuse the request engine's matchers, so `regex` here is the same
// ReDoS-screened pattern language as everywhere else.
//
//   check := leaf | { all: [check…] } | { any: [check…] } | { not: check }
//   leaf  := { on, type, value? | ref?, factor?, where?, key?, scope?, sum?, lookup?, view? } | { on, match: <engine match object> }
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
// sums a number, `remember` keeps a value for a later `$request.<key>` or `$instance.<key>`, `mark` keeps a
// value by identity for a later `marked`, `reset` drops what they kept under a key; they count only when
// reached, so they go first in an `any`.
// `lookup` reads the value at `on` as a key into the collection at another target (a `Map` entry, or an own
// data property) and applies the leaf to the entry found: a decoder's table of the values it built, by id.
//
// A path segment `*` stands for every element of an array (or every own value of an object), and the leaf
// is a violation when any of them is.
//
// A check reads own data properties, as the request engine does: it never runs an application's getter or
// reads data through a prototype. Values of a few built-in types are read through the platform's own
// accessors instead (see `read`): a Node request's `headers`, `headersDistinct` and `trailers`; the fields
// of a fetch `Request`, `Response` and `URL`; a `Headers` or `URLSearchParams` entry by name. Any other
// accessor is unreadable, and a check that reaches one is inconclusive rather than reading it as absent.
// Every walk draws on its leaf's budget, one per leaf for each evaluation. A check the budget, or the size cap on text, does not let
// it finish is neither a pass nor a violation but `undefined` ("inconclusive"): the combinators carry that
// through (`not` of inconclusive is inconclusive), and the runtime reports it. One stopped at a bound on its
// input (the budget, a length, a depth) also sets `budget.limited`: input past a bound is input the check
// was written for, so a block rule blocks on it unless it says `inconclusive: "report"` (see `limited`).
// A value that cannot be read (an accessor, a proxy, an unresolved variable) leaves it inconclusive only.
import { matchValue } from '../engine/engine.js';
import { probePatternProblem, probeRegExp } from './linear-regex.js';
import { MATCH_TYPES } from '../rules/contract.js';
import { PROBE_CONTRACT } from './probe-contract.js';
import { hostInSet, urlHostProblem } from './hosts.js';
import { hostList, normalizeHost } from './site.js';
import { fixedNoProxyMatcher } from './no-proxy.js';
import { isProxyValue, proxiesTold } from './core.js';

export const CHECK_TYPES = PROBE_CONTRACT.check_types;

const TYPEOF_VALUES = new Set(PROBE_CONTRACT.typeof_values);
const BRAND_VALUES = new Set(PROBE_CONTRACT.brand_values);
const COMPARE_TYPES = new Set(['lessThan', 'lessThanOrEqual', 'greaterThan', 'greaterThanOrEqual']);
// Leaves whose second operand is `value` or `ref`.
const OPERAND_TYPES = new Set(['equals', 'notEquals', 'startsWith', 'within', 'in', 'hostIn', 'noProxy', ...COMPARE_TYPES]);
const STATE_TYPES = new Set(['calls', 'total', 'bytes', 'remember', 'mark', 'reset']);
// A state scope keyed on an argument object: `arg:0`, the parser state a helper is handed.
const SCOPE_ARG = /^arg:(\d{1,2})$/;
// Leaves that name what state leaves kept, under `key` and `scope`.
const KEYED_TYPES = new Set([...STATE_TYPES, 'marked']);
// Leaves that read something other than the value at `on`, which `lookup` cannot stand in for.
const NO_LOOKUP_TYPES = new Set([...STATE_TYPES, 'callDepth', 'calledFrom', 'fromRequest', 'inherited']);
// A function name as the platform's stack gives it: a method by its own name, a private one with its `#`.
const FUNCTION_NAME = /^#?[A-Za-z_$][\w$]{0,127}$/;
// A field of binary data read where the leaf compares: unsigned, its width and byte order, at an offset.
const BINARY_FIELD = /^(uint8|uint16le|uint16be|uint32le|uint32be)@(\d{1,9})$/;
// The deepest callDepth counts: each call reads up to 16 stack frames per level.
const MAX_CALL_DEPTH = 256;
const BINARY_READ_TYPES = new Set(['equals', 'notEquals', 'in', ...COMPARE_TYPES]);
// What may compare with a value the request sent: equality, a prefix and an order, never a list or range.
const REQUEST_VALUE_TYPES = new Set(['equals', 'notEquals', 'startsWith', ...COMPARE_TYPES]);
// `on` may name what a state leaf kept, or the request's method or host: `$request.<key>`, `$instance.<key>`.
const KEPT_ON = /^\$(request|instance)\.([A-Za-z][A-Za-z0-9_]{0,63})$/;
// What a leaf on a kept value may ask: its kind, and comparisons with the rule's own values.
const KEPT_ON_TYPES = new Set(['typeof', 'absent', 'present', 'falsy', 'truthy', 'equals', 'notEquals', 'in', 'startsWith', ...COMPARE_TYPES]);
const STATE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// `on` may name the keys added to a built-in prototype since the runtime loaded: `$addedKeys.Object`.
const ADDED_KEYS_ON = /^\$addedKeys\.(Object|Array)$/;
// A request input, addressed as request rules and the input map address it: a query or body field (a
// dotted path, `*` for every element), a cookie, or the whole query string or body.
export const REQUEST_COORDINATE = /^(?:(?:get|post)\.[^\s]{1,256}|cookie\.[^\s.]{1,128}|query|body)$/;
/** The shortest request string that counts as having reached a longer value inside it. */
export const MIN_FROM_REQUEST_LENGTH = 8;
/** With `where`, the shortest request string looked for inside a longer value. */
const MIN_FROM_REQUEST_WHERE_LENGTH = 3;
// The longest value whose `fromRequest` answer is kept for the rest of a request, and searched for each
// request string in turn; a longer one is searched through an index (see `findInside`).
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
 * `budget`: what one evaluation of a check may read, values and characters (see NODES_PER_STEP and
 * TEXT_CHARS_PER_STEP); past it the check stops at a bound (inconclusive). The leaves of a check that read
 * the same target share one walk of it (see `sharedLeaf`), and text is paid for once however many leaves
 * read it (see `spendText`), so the budget is the evaluation's whatever its number of leaves. Text has no
 * length limit of its own: a leaf reads a string of any length, and the evaluation pays for the characters.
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
    if (!['on', 'type', 'value', 'match', 'ref', 'factor', 'where', 'key', 'scope', 'sum', 'read', 'lookup', 'view'].includes(key)) return `unknown check field "${key}"`;
  }
  if (typeof check.on === 'string' && ADDED_KEYS_ON.test(check.on)) return addedKeysProblem(check, phase, depth, count, item);
  if (typeof check.on === 'string' && check.on.startsWith('$')) return keptOnProblem(check, phase, depth, count, item);
  const target = parseTarget(check.on, item);
  if (typeof target === 'string') return target;
  const marked = markPhase(target, phase);
  if (marked) return marked;
  if (hasOwn(check, 'match')) {
    if (hasOwn(check, 'type') || hasOwn(check, 'value')) return 'a leaf has either type/value or match, not both';
    for (const key of ['ref', 'factor', 'where', 'key', 'scope', 'sum', 'read', 'lookup', 'view']) if (hasOwn(check, key)) return `a match leaf takes no ${key}`;
    return matchProblem(check.match);
  }
  if (STATE_TYPES.has(check.type)) {
    if (!stateOk || item) return `${check.type} goes at the top of a check or directly in an any there, not under all, not or where`;
    if (target.path.includes('*') || target.path.includes('**')) return `${check.type} reads one value: no * or **`;
  }
  if (check.type === 'callDepth' && (check.on !== 'args' || item)) return 'callDepth counts the calls running: on is args, outside a where';
  if (check.type === 'calledFrom' && (check.on !== 'args' || item)) return 'calledFrom reads who called the function: on is args, outside a where';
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

/** Why a leaf on `$request.<key>` or `$instance.<key>` is not one. */
function keptOnProblem(check, phase, depth, count, item) {
  const m = KEPT_ON.exec(check.on);
  if (!m) return 'on names a kept value as $request.<key> or $instance.<key>';
  if (m[1] === 'request' && m[2] === 'query') return '$request.query is not one value';
  if (!KEPT_ON_TYPES.has(check.type)) return `a leaf on ${m[1] === 'request' ? '$request' : '$instance'} takes ${[...KEPT_ON_TYPES].join(', ')}`;
  for (const key of ['match', 'where', 'read', 'lookup', 'key', 'scope', 'sum', 'view']) if (hasOwn(check, key)) return `a leaf on a kept value takes no ${key}`;
  const extra = extraProblem(check, phase, depth, count, item);
  if (extra) return extra;
  if (hasOwn(check, 'ref')) return null;
  return leafProblem(check.type, check.value);
}

/** Why a leaf on `$addedKeys.Object` or `$addedKeys.Array` is not one: it counts the keys, with a `where` on each. */
function addedKeysProblem(check, phase, depth, count, item) {
  if (check.type !== 'count') return `a leaf on ${check.on} is a count (with where on item, each key)`;
  for (const key of Object.keys(check)) if (!['on', 'type', 'value', 'where'].includes(key)) return `a leaf on ${check.on} takes no ${key}`;
  const extra = extraProblem(check, phase, depth, count, item);
  if (extra) return extra;
  return leafProblem(check.type, check.value);
}

/** Whether a check tree holds a fromRequest leaf (inside one, every input would match itself). */
function mentionsFromRequest(node, depth = 0) {
  if (node === null || typeof node !== 'object' || depth > CHECK_LIMITS.maxNesting + 1) return false;
  if (node.type === 'fromRequest') return true;
  for (const key of ['all', 'any']) if (Array.isArray(node[key]) && node[key].some((c) => mentionsFromRequest(c, depth + 1))) return true;
  return mentionsFromRequest(node.not, depth + 1) || mentionsFromRequest(node.where, depth + 1);
}

/**
 * Records which phase a target reads; why it cannot, when it mixes arguments with the return value. `this`
 * is the same object at a function's entry and at its return, so it belongs to neither.
 */
function markPhase(target, phase) {
  if (target.source === 'item' || target.source === 'this') return null;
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
  if (KEYED_TYPES.has(type)) {
    if (typeof check.key !== 'string' || !STATE_KEY.test(check.key)) return `${type} needs a key: a letter, then letters, digits or _`;
    const owner = typeof check.scope === 'string' ? SCOPE_ARG.exec(check.scope) : null;
    if (check.scope !== 'request' && check.scope !== 'instance' && !owner) return `${type} needs scope "request", "instance" or "arg:<n>"`;
    if (check.scope === 'request' && (check.key === 'host' || check.key === 'method' || check.key === 'query')) return `the request key "${check.key}" is the request's own`;
    if (owner) {
      const marked = markPhase({ source: 'arg', index: Number(owner[1]), path: [] }, phase);
      if (marked) return marked;
    }
  } else if (hasOwn(check, 'key') || hasOwn(check, 'scope')) {
    return 'only calls, total, bytes, remember, mark, marked and reset take key and scope';
  }
  if (hasOwn(check, 'view')) {
    if (NO_LOOKUP_TYPES.has(type)) return `${type} takes no view`;
    const view = parseView(check.view);
    if (typeof view === 'string') return view;
    if (hasOwn(check, 'read')) return 'a leaf takes view or read, not both';
  }
  if (hasOwn(check, 'sum')) {
    if (type !== 'total') return 'only total takes sum';
    if (check.sum !== 'keys') return 'sum is "keys": the number of own enumerable keys of the value';
  }
  if (hasOwn(check, 'lookup')) {
    if (NO_LOOKUP_TYPES.has(type)) return `${type} takes no lookup`;
    const target = parseTarget(check.lookup, item);
    if (typeof target === 'string') return `lookup: ${target}`;
    if (target.path.includes('*') || target.path.includes('**')) return 'lookup reads one collection: no * or **';
    const marked = markPhase(target, phase);
    if (marked) return marked;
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
  if (ref.startsWith('$')) return `unknown variable "${ref.slice(0, 64)}" (known: $site.hosts, $site.<name>, $request.host, $request.method, $request.query.<name>, $request.<key>, $instance.<key>, $env.<NAME>, $now; $addedKeys.<Object|Array> only as on)`;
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
  if (type === 'textDepth') return textDepthProblem(value);
  if (type === 'calledFrom') {
    const names = Array.isArray(value) ? value : [value];
    const ok = names.length >= 1 && names.length <= 16 && names.every((n) => typeof n === 'string' && FUNCTION_NAME.test(n));
    return ok ? null : 'calledFrom needs a function name, or a list of 1 to 16 (#name for a private method)';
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
    if (!value.every((h) => normalizeHost(h) !== null)) return 'hostIn lists hostnames or *. patterns';
    for (const h of value) {
      const why = urlHostProblem(h);
      if (why !== null) return `hostIn value "${String(h).slice(0, 64)}": ${why}`;
    }
    return null;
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
  if (type === 'mark' || type === 'marked' || type === 'reset') return value === undefined ? null : `${type} takes no value`;
  if (type === 'fromRequest') {
    if (value === undefined) return null;
    return Array.isArray(value) && value.length > 0 && value.length <= CHECK_LIMITS.maxListItems && value.every((c) => typeof c === 'string' && REQUEST_COORDINATE.test(c))
      ? null : 'fromRequest takes a list of request coordinates (get.<name>, post.<path>, cookie.<name>, query, body) or none';
  }
  return null;
}

/** Why a textDepth value is not one: `{ open, close, max, quotes?, escape? }`. */
function textDepthProblem(value) {
  const shape = 'textDepth needs { "open": opening characters, "close": the closing ones, "max": a positive integer, "quotes"?: string delimiters, "escape"?: one character or "" }';
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return shape;
  if (!Object.keys(value).every((k) => k === 'open' || k === 'close' || k === 'max' || k === 'quotes' || k === 'escape')) return shape;
  const { open, close, max } = value;
  const quotes = value.quotes ?? '"';
  const escape = value.escape ?? '\\';
  if (typeof open !== 'string' || typeof close !== 'string' || typeof quotes !== 'string' || typeof escape !== 'string') return shape;
  if (open.length < 1 || open.length > 8 || close.length < 1 || close.length > 8 || quotes.length > 4 || escape.length > 1) return shape;
  if (!Number.isInteger(max) || max < 1 || max > 100_000) return 'textDepth max must be an integer from 1 to 100000';
  const all = [...open, ...close, ...quotes, ...escape];
  if (all.some((c) => c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdfff)) return 'textDepth characters must be single UTF-16 code units';
  if (new Set(all).size !== all.length) return 'textDepth open, close, quotes and escape must not share a character';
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
 * Compile a validated check into `{ phase, test(args, self, ret, budget), skipMarks, uses }`. `test` answers
 * true for a violation, false for none, and undefined when it could not finish. `budget.context`, where the
 * runtime gives one, resolves variables and keeps state (`variable(kind, name, self)`, `store(scope, self)`);
 * without it a check that needs either is inconclusive. `uses.request` says the check reads or keeps
 * per-request state. `skipMarks(args, self, ret, context)`, for a call whose check does not run, records
 * that its `mark` leaves kept nothing, so a `marked` that finds no value is unknown. Call `checkProblem`
 * first; this assumes a well-formed check.
 */
/**
 * Why `check` cannot be a patch's check on each element (`item`) of a value, or null: as a count's
 * `where`, run by the patch with only the call's values. `phase` is the patch's: before the body runs
 * (`exit` false) there is no return value to read. A leaf that needs what only a rule's check is given
 * (the request's inputs, kept state, a `$request`, `$instance` or `$site` value) is refused, since a patch
 * never has it and the check could never finish.
 */
export function itemCheckProblem(check, phase = { entry: false, exit: false }) {
  const reads = { entry: false, exit: false };
  const problem = checkProblem(check, reads, 1, { leaves: 0 }, true, false);
  if (problem) return problem;
  if (reads.exit && !phase.exit) return 'it reads the return value, which a patch on a check of the arguments has not got';
  return contextProblem(check, 0);
}

// A variable a patch's check cannot resolve: it is the request's, the object's or the site's.
const CONTEXT_VARIABLE = /^\$(?:request|instance|site)\./;

/** Why a validated check needs what only a rule's check is given, or null. */
function contextProblem(node, depth) {
  if (node === null || typeof node !== 'object' || depth > CHECK_LIMITS.maxNesting + 1) return null;
  for (const key of ['all', 'any']) {
    if (!Array.isArray(node[key])) continue;
    for (const entry of node[key]) {
      const problem = contextProblem(entry, depth + 1);
      if (problem) return problem;
    }
    return null;
  }
  if (hasOwn(node, 'not')) return contextProblem(node.not, depth + 1);
  if (node.type === 'fromRequest' || KEYED_TYPES.has(node.type)) return `${node.type} needs the request or kept state, which a patch has not got`;
  if (typeof node.on === 'string' && CONTEXT_VARIABLE.test(node.on)) return `${node.on.split('.')[0]} is not known to a patch`;
  if (typeof node.ref === 'string' && CONTEXT_VARIABLE.test(node.ref)) return `${node.ref.split('.')[0]} is not known to a patch`;
  return hasOwn(node, 'where') ? contextProblem(node.where, depth + 1) : null;
}

/**
 * A validated check on one element: `(item, args, self, ret, budget)` gives true, false or undefined, as
 * a count's `where` does for each element it counts.
 */
export function compileItemCheck(check) {
  const node = compileNode(check, { entry: false, exit: false }, { request: false, instance: false, site: false, marks: new Set(), markLeaves: [] });
  return (item, args, self, ret, budget) => node({ args, self, ret, item }, budget);
}

export function compileCheck(check, { shareWalks = true } = {}) {
  const phase = { entry: false, exit: false };
  // `marks`: the keys its `mark` leaves keep values under, which a `marked` leaf can rely on being kept.
  const uses = { request: false, instance: false, site: false, marks: new Set(), markLeaves: [] };
  // The leaves that read the same target, by target: they share one walk of it (see `sharedLeaf`). Without
  // `shareWalks`, each leaf walks alone, as a check with one leaf does.
  const node = compileNode(check, phase, uses, shareWalks ? new Map() : null);
  const markLeaves = uses.markLeaves;
  // Reads before the marks this call keeps: a `mark` leaf's value is kept once the whole check has been
  // evaluated, in the order its leaves were reached, so a `marked` leaf of the same check finds only what
  // earlier calls kept. Every other state leaf changes its key as it is reached (see `later`).
  const test = markLeaves.length === 0
    ? (args, self, ret, budget) => node({ args, self, ret, item: undefined }, budget)
    : (args, self, ret, budget) => {
      if (budget === null || typeof budget !== 'object') return node({ args, self, ret, item: undefined }, budget);
      const pending = [];
      const outer = budget.pending;
      budget.pending = pending;
      try {
        return node({ args, self, ret, item: undefined }, budget);
      } finally {
        budget.pending = outer;
        for (const keep of pending) {
          try {
            keep();
          } catch {
            // Keeping state never changes what the call does.
          }
        }
      }
    };
  const skipMarks = (args, self, ret, context) => {
    for (const leaf of markLeaves) markSkipped(leaf, { args, self, ret, item: undefined }, context);
  };
  return { phase: phase.exit ? 'return' : 'entry', test, skipMarks, uses };
}

/**
 * The conditions of an `all` or `any` in the order they run: by what they are, not by where the rule lists
 * them, so one rule written in any order gives the same answer at the same cost, the per-evaluation budget
 * included. A condition that reads one value runs first, then one that reads a level, then one that walks;
 * equals sort by their text. A group that keeps state (where a condition that does not run keeps nothing) runs as written.
 */
function runOrder(list) {
  if (list.some(keepsState)) return list;
  const keyed = list.map((c) => ({ c, rank: reach(c), key: conditionKey(c) }));
  keyed.sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return keyed.map((k) => k.c);
}

function keepsState(check) {
  if (!check || typeof check !== 'object') return false;
  for (const key of ['all', 'any']) if (Array.isArray(check[key])) return check[key].some(keepsState);
  if (hasOwn(check, 'not')) return keepsState(check.not);
  return KEYED_TYPES.has(check.type);
}

/** 0 for a condition that reads one value, 1 for one that reads a level (`*`), 2 for one that walks (`**`). */
function reach(check) {
  for (const key of ['all', 'any']) if (Array.isArray(check[key])) return Math.max(0, ...check[key].map(reach));
  if (hasOwn(check, 'not')) return reach(check.not);
  if (typeof check.on !== 'string') return 0;
  const path = check.on.split('.');
  return path.includes('**') ? 2 : path.includes('*') ? 1 : 0;
}

/** A condition as text with its keys in order, its groups' conditions in run order. */
function conditionKey(check) {
  if (Array.isArray(check)) return `[${check.map(conditionKey).join(',')}]`;
  if (check === null || typeof check !== 'object') return JSON.stringify(check) ?? 'undefined';
  const keys = Object.keys(check).sort();
  return `{${keys.map((k) => {
    const v = (k === 'all' || k === 'any') && Array.isArray(check[k]) ? runOrder(check[k]) : check[k];
    return `${JSON.stringify(k)}:${conditionKey(v)}`;
  }).join(',')}}`;
}

/** Three-valued: a violation anywhere decides `any`, a pass anywhere decides `all`; otherwise unknown stays unknown. */
function compileNode(check, phase, uses, shared = null) {
  if (hasOwn(check, 'all')) {
    const parts = runOrder(check.all).map((c) => compileNode(c, phase, uses, shared));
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
    const parts = runOrder(check.any).map((c) => compileNode(c, phase, uses, shared));
    const skips = parts.map((p) => p.skip).filter(Boolean);
    const node = (ctx, b) => {
      let unknown = false;
      for (let i = 0; i < parts.length; i++) {
        const v = parts[i](ctx, b);
        if (v === true) {
          // The rest is not run: a `mark` leaf there keeps nothing this call.
          if (skips.length > 0) for (let j = i + 1; j < parts.length; j++) parts[j].skip?.(ctx, b);
          return true;
        }
        if (v !== false) unknown = true;
      }
      return unknown ? undefined : false;
    };
    if (skips.length > 0) node.skip = (ctx, b) => { for (const skip of skips) skip(ctx, b); };
    return node;
  }
  if (hasOwn(check, 'not')) {
    const inner = compileNode(check.not, phase, uses, shared);
    return (ctx, b) => {
      const v = inner(ctx, b);
      return v === true ? false : v === false ? true : undefined;
    };
  }
  if (ADDED_KEYS_ON.test(check.on)) {
    const proto = check.on.endsWith('.Array') ? Array.prototype : Object.prototype;
    const leaf = nativeLeaf(check, phase, uses);
    return (ctx, budget) => {
      const keys = addedKeys(proto, budget);
      return keys === UNREADABLE ? undefined : leaf(keys, budget, ctx);
    };
  }
  if (check.on.startsWith('$')) return keptLeaf(check, phase, uses);
  const target = parseTarget(check.on, true);
  if (target.source === 'return') phase.exit = true;
  else if (target.source !== 'item' && target.source !== 'this') phase.entry = true;
  if (check.type === 'inherited') {
    // Read up to the object that should own the key, then ask where the key comes from.
    const key = target.path[target.path.length - 1];
    const parent = target.path.slice(0, -1);
    const functions = check.value?.functions === true;
    return (ctx, budget) => anyAt(rootOf(target, ctx), parent, 0, (v, b) => inheritedData(v, key, b, functions), budget, ctx);
  }
  let leaf = hasOwn(check, 'match') ? engineLeaf(check.match) : nativeLeaf(check, phase, uses);
  // Whether the `mark` leaf was reached this call: a value on the way that cannot be read stops short of it.
  let reached = false;
  if (check.type === 'mark') {
    const mark = leaf;
    leaf = (v, budget, ctx) => {
      reached = true;
      return mark(v, budget, ctx);
    };
  }
  if (hasOwn(check, 'view')) {
    const { name, path } = parseView(check.view);
    const view = VIEWS[name];
    const inner = leaf;
    // A value the view cannot read leaves the leaf inconclusive; the path after it reads own data.
    leaf = (v, budget, ctx) => {
      let seen = view(v, budget);
      if (seen === UNREADABLE) return undefined;
      if (path.length > 0) {
        seen = readPath(seen, path, budget);
        if (seen === UNREADABLE_VALUE) return undefined;
      }
      return inner(seen, budget, ctx);
    };
  }
  if (hasOwn(check, 'lookup')) leaf = lookupLeaf(check.lookup, leaf, phase);
  if (hasOwn(check, 'read')) {
    const field = binaryField(check.read);
    const compare = leaf;
    // Data without the field has nothing to compare: the leaf does not hold, notEquals included.
    leaf = (v, budget, ctx) => {
      const n = field(v);
      return n === undefined ? false : compare(n, budget, ctx);
    };
  }
  // A leaf that keeps state counts every value it reaches, however it was reached.
  if (!STATE_TYPES.has(check.type)) leaf = memoised(leaf);
  const { path } = target;
  if (check.type === 'mark') {
    uses.markLeaves.push(check);
    const node = (ctx, budget) => {
      reached = false;
      const v = anyAt(rootOf(target, ctx), path, 0, leaf, budget, ctx);
      if (!reached) later(budget, () => markSkipped(check, ctx, budget?.context));
      return v;
    };
    node.skip = (ctx, b) => later(b, () => markSkipped(check, ctx, b?.context));
    return node;
  }
  // A leaf that keeps state counts every value it reaches, in the order the check reaches it: it walks alone.
  if (shared === null || STATE_TYPES.has(check.type)) return (ctx, budget) => anyAt(rootOf(target, ctx), path, 0, leaf, budget, ctx);
  return sharedLeaf(shared, target, path, leaf);
}

// Strings at least this long have a leaf's answer for them kept for the rest of the leaf's evaluation.
const MEMO_TEXT = 4096;
// A value whose answer cost a leaf at least this many nodes has it kept: one reached again (a shared
// object, a list behind many references) costs a lookup, not another walk. Cheaper ones are read again.
const MEMO_NODES = 64;

const nodesOf = (budget) => budget.left * NODES_PER_STEP + (budget.nodes > 0 ? budget.nodes : 0);

// V8 hashes the whole of a string up to this many characters, and a longer one by its length alone: a Map
// keyed by long strings of one length compares each with the others one by one.
const HASHED_TEXT = 16383;
// Most strings longer than HASHED_TEXT, alike where `textKey` samples them, that a TextStore compares a
// string with; past them, a string is found by the text of each HASHED_TEXT characters of it (`chunked`).
const TEXT_BUCKET = 8;
// The longest string a TextStore keeps anything for: more text than an evaluation's budget reads.
const MAX_STORED_TEXT = 1 << 25;

/** A long string's place among the ones a TextStore compares: its length, and characters sampled along it. */
function textKey(v) {
  const step = v.length >> 3;
  let key = `${v.length}`;
  for (let at = 0; at < v.length; at += step) key += `|${v.slice(at, at + 16)}`;
  return `${key}|${v.slice(-16)}`;
}

/** What `TextStore.get` returns for a string it keeps nothing for. */
const NOT_KEPT = Symbol('not kept');

/**
 * Values kept for strings, by their text: `get` finds the value kept for an equal string, another copy
 * included. A lookup costs the budget nothing, and its time is linear in the string's length however much
 * else is kept, so records that differ in a few characters each have a place of their own: a string of up
 * to HASHED_TEXT characters is found by the hash of its whole text; a longer one among the few that look
 * alike, compared at memory speed up to the first character that differs, and past TEXT_BUCKET of them by
 * the hash of each HASHED_TEXT characters of its text.
 */
class TextStore {
  constructor() {
    this.exact = new Map();
    this.sampled = null;
    this.chunks = null;
    this.chunked = null;
  }

  get(text) {
    if (text.length <= HASHED_TEXT) {
      const value = this.exact.get(text);
      return value !== undefined || this.exact.has(text) ? value : NOT_KEPT;
    }
    if (this.sampled === null || text.length > MAX_STORED_TEXT) return NOT_KEPT;
    const entries = this.sampled.get(textKey(text));
    if (entries === undefined) return NOT_KEPT;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.text !== text) continue;
      // Found first next time: a string read through many references is compared with no other.
      if (i > 0) [entries[0], entries[i]] = [entry, entries[0]];
      return entry.value;
    }
    if (entries.length < TEXT_BUCKET || this.chunked === null) return NOT_KEPT;
    const key = this.chunkedKey(text);
    const value = this.chunked.get(key);
    return value !== undefined || this.chunked.has(key) ? value : NOT_KEPT;
  }

  set(text, value) {
    if (text.length <= HASHED_TEXT) {
      this.exact.set(text, value);
      return;
    }
    if (text.length > MAX_STORED_TEXT) return;
    this.sampled ??= new Map();
    const key = textKey(text);
    const entries = this.sampled.get(key);
    if (entries === undefined) this.sampled.set(key, [{ text, value }]);
    else if (entries.length < TEXT_BUCKET) entries.push({ text, value });
    else (this.chunked ??= new Map()).set(this.chunkedKey(text), value);
  }

  /** A long string's text as a short one: its length, and a number for the text of each HASHED_TEXT characters. */
  chunkedKey(text) {
    const chunks = (this.chunks ??= new Map());
    let key = `${text.length}`;
    for (let at = 0; at < text.length; at += HASHED_TEXT) {
      const chunk = text.slice(at, at + HASHED_TEXT);
      let id = chunks.get(chunk);
      if (id === undefined) chunks.set(chunk, (id = chunks.size));
      key += `,${id}`;
    }
    return key;
  }
}

/**
 * Answers kept for long strings (MEMO_TEXT characters or more), by their text (see `TextStore`):
 * `get(text)` gives the answer kept for an equal string, or NOT_KEPT for none.
 */
const textAnswers = () => new TextStore();

/**
 * A leaf that keeps its answer, for one evaluation of the leaf, for each long string and each costly object
 * it reads: the same value read again through another reference costs only the node that reached it, so a
 * value behind many references is read once rather than once per reference. A leaf's answer depends on the
 * value alone (the call's arguments do not change while it runs). Long strings are kept by their text (see
 * `TextStore`). `walks` keeps what a `*` reached from a costly object (see `anyAt`).
 */
function memoised(leaf) {
  const memos = new WeakMap();
  const memoOf = (budget) => {
    let memo = memos.get(budget);
    if (memo === undefined) memos.set(budget, (memo = { objects: new WeakMap(), texts: textAnswers(), walks: new WeakMap() }));
    return memo;
  };
  const run = (v, budget, ctx) => {
    if (budget === null || typeof budget !== 'object') return leaf(v, budget, ctx);
    if (typeof v === 'string') {
      if (v.length < MEMO_TEXT) return leaf(v, budget, ctx);
      const { texts } = memoOf(budget);
      const kept = texts.get(v);
      if (kept !== NOT_KEPT) return kept;
      const answer = leaf(v, budget, ctx);
      texts.set(v, answer);
      return answer;
    }
    if (v === null || (typeof v !== 'object' && typeof v !== 'function') || isProxyValue(v)) return leaf(v, budget, ctx);
    const memo = memoOf(budget);
    if (memo.objects.has(v)) return memo.objects.get(v);
    const before = nodesOf(budget);
    const answer = leaf(v, budget, ctx);
    if (before - nodesOf(budget) >= MEMO_NODES) memo.objects.set(v, answer);
    return answer;
  };
  run.memoOf = memoOf;
  // What a shared walk calls for a value nothing is kept for: a scalar or a short string.
  run.unkept = leaf;
  for (const key of LEAF_TRAITS) if (key in leaf) run[key] = leaf[key];
  return run;
}

/**
 * A leaf on what a state leaf kept (`$request.<key>`, `$instance.<key>`), or on the request's method or
 * host: a key nothing kept reads as `undefined`; outside a request, or with no object for `$instance`, the
 * leaf is inconclusive.
 */
function keptLeaf(check, phase, uses) {
  const [, kind, name] = KEPT_ON.exec(check.on);
  if (kind === 'request') uses.request = true;
  else uses.instance = true;
  const leaf = nativeLeaf(check, phase, uses);
  return (ctx, budget) => {
    const context = budget?.context;
    if (!context || typeof context.kept !== 'function') return undefined;
    let v;
    try {
      v = context.kept(kind, name, ctx.self);
    } catch {
      return undefined;
    }
    if (v === UNRESOLVED || isMarks(v)) return undefined;
    return leaf(v, budget, ctx);
  };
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
 * Whether a host, origin or URL is one a NO_PROXY value sends straight, read as proxy-from-env (used by
 * many HTTP clients) reads it: entries split on commas and spaces, case ignored; `*` every host; an entry with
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
  // Date.now(), not the monotonic clock: a `$now` compared with a token's expiry must follow the wall clock
  // across a suspend or a clock step.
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
  else if (parsed.source !== 'item' && parsed.source !== 'this') phase.entry = true;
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
    // A property read costs a node; a scalar has none to read.
    if (value !== null && (typeof value === 'object' || typeof value === 'function') && !spendNode(budget)) return UNREADABLE_VALUE;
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

/** Takes one unit of budget; false once it is spent, which marks the evaluation as stopped at a bound. */
function spend(budget) {
  if (--budget.left >= 0) return true;
  budget.limited = true;
  return false;
}

/** Takes `n` units of budget at once; false, as `spend`, where there are not that many left. */
function spendMany(budget, n) {
  if (n <= 0) return true;
  budget.left -= n;
  if (budget.left >= 0) return true;
  budget.limited = true;
  return false;
}

/** Inconclusive because the input is past a bound (a length, a depth): marks the evaluation, as `spend` does. */
function limited(budget) {
  if (budget !== null && typeof budget === 'object') budget.limited = true;
  return undefined;
}

// One cost model for every walk, sized to the input rather than to its shape. A step of budget is about
// the time of NODES_PER_STEP values read, and each value a walk reads costs one node, once, whatever it is:
// a list item, an object key with the value under it, a collection entry, the value a walk starts from.
// A container is paid for as the value it is, not again as it is walked. Text costs a step per
// TEXT_CHARS_PER_STEP characters read, each time it is read. JSON spends at least two bytes on each value it
// holds (`0,`), so a 10 MiB body holds at most about 5.3 million: a leaf's 16 million nodes read all of
// them three times over (a count under `**` reads a list's items as it counts them and as it walks on),
// whatever the other leaves of the check read. What reaches the bound is a structure no body a server
// accepts parses to: tens of millions of values, or a value reached through more references than any body
// holds.
const NODES_PER_STEP = 160;
// Text is paid for by the characters a leaf actually reads: all of them for a scan (a regex, a match type,
// a path), only those it compares for a prefix or an equality. A leaf's 25.6 million characters read a
// 10 MiB body's text twice over, alongside every value it holds, so no text a server accepts reaches the
// bound; a long string read again through many references to it is read once (see `memoised`), and what
// reaches the bound is such references written out as one text, or more distinct text than any body
// holds. Every pattern a rule may use runs in time proportional to the text (see linear-regex.js); the
// costliest ones the screen accepts read about 65 ns a character, so a leaf at the bound runs under two
// seconds and a typical one in tens of milliseconds.
const TEXT_CHARS_PER_STEP = 256;

/**
 * Takes one node of budget; false once the budget is spent. A step buys NODES_PER_STEP nodes as the first of
 * them is read, so a budget with no step left reads none.
 */
function spendNode(budget) {
  const nodes = budget.nodes;
  if (nodes > 0) {
    budget.nodes = nodes - 1;
    return true;
  }
  if (!spend(budget)) return false;
  budget.nodes = NODES_PER_STEP - 1;
  return true;
}

/**
 * Whether a walk reaches `node` for the first time, adding it to `seen` (a Set): one hash of the object
 * rather than a lookup and then an add.
 */
function firstVisit(seen, node) {
  const before = seen.size;
  seen.add(node);
  return seen.size !== before;
}

/** The nodes the budget has left. */
function nodesLeft(budget) {
  return budget.left * NODES_PER_STEP + (budget.nodes > 0 ? budget.nodes : 0);
}

/**
 * Takes `n` characters of budget; false, as `spend`, where there are not that many left. A step buys
 * TEXT_CHARS_PER_STEP characters, and what a step bought and was not read is kept for the next read
 * (`budget.chars`), so many short reads cost what one long read of the same characters costs.
 */
function spendChars(budget, n) {
  if (budget === null || typeof budget !== 'object' || !(n > 0)) return true;
  const credit = budget.chars > 0 ? budget.chars : 0;
  if (n <= credit) {
    budget.chars = credit - n;
    return true;
  }
  const steps = Math.ceil((n - credit) / TEXT_CHARS_PER_STEP);
  if (!spendMany(budget, steps)) return false;
  budget.chars = credit + steps * TEXT_CHARS_PER_STEP - n;
  return true;
}

/**
 * Takes the characters of `text`, read in full; false, as `spend`, where there are not that many left. Text
 * is paid for once in an evaluation however many leaves read it: the string a shared walk offers its leaves
 * by the first of them that reads it all (see `SharedWalk.offer`), and a long string (MEMO_TEXT characters or
 * more) wherever it is read again.
 */
function spendText(budget, text) {
  if (budget === null || typeof budget !== 'object') return true;
  if (text.length >= MEMO_TEXT) {
    const paid = (budget.paidTexts ??= new TextStore());
    if (paid.get(text) === true) return true;
    if (!spendChars(budget, text.length)) return false;
    paid.set(text, true);
    return true;
  }
  if (text !== budget.offered) return spendChars(budget, text.length);
  if (budget.offeredPaid === true) return true;
  if (!spendChars(budget, text.length)) return false;
  budget.offeredPaid = true;
  return true;
}

/** Records that `text` was paid for in full, a block at a time as it was read: the other leaves read it free. */
function paidInFull(budget, text) {
  if (budget === null || typeof budget !== 'object') return;
  if (text.length >= MEMO_TEXT) (budget.paidTexts ??= new TextStore()).set(text, true);
  else if (text === budget.offered) budget.offeredPaid = true;
}

/** Whether the evaluation has paid for all of `text` already (see `spendText`). */
function textPaid(budget, text) {
  if (budget === null || typeof budget !== 'object') return false;
  if (text.length >= MEMO_TEXT) return budget.paidTexts !== undefined && budget.paidTexts.get(text) === true;
  return text === budget.offered && budget.offeredPaid === true;
}

/**
 * Takes `n` nodes of budget at once; false, as `spend`, where there are not that many left. A step buys
 * NODES_PER_STEP nodes, and what it bought and was not read is kept for the next read, as `spendNode` keeps it.
 */
function spendNodes(budget, n) {
  if (!(n > 0)) return true;
  const credit = budget.nodes > 0 ? budget.nodes : 0;
  if (n <= credit) {
    budget.nodes = credit - n;
    return true;
  }
  const steps = Math.ceil((n - credit) / NODES_PER_STEP);
  if (!spendMany(budget, steps)) return false;
  budget.nodes = credit + steps * NODES_PER_STEP - n;
  return true;
}

const lookupGetter = Object.prototype.__lookupGetter__;
const hasOwnProperty = Object.prototype.hasOwnProperty;

/**
 * Property `k` of a value that is not a proxy, as `read` reads it: an own data property. One that is not
 * (missing, an accessor, undefined) goes through `read`, which tells them apart; reading every item of a
 * large list or object through it would build a descriptor for each.
 */
function readItem(value, k) {
  try {
    if (lookupGetter.call(value, k) === undefined && hasOwnProperty.call(value, k)) {
      const item = value[k];
      if (item !== undefined) return item;
    }
  } catch {
    // Read as `read` reads it.
  }
  return read(value, k);
}

/**
 * Calls `fn(item, index)` for each item of a list, stopping when it returns true, a node of budget each.
 * True if `fn` did, false once every item was seen, undefined if the budget ran out first.
 */
function eachListItem(list, budget, fn) {
  // A proxy's items are unknown: its traps are never asked.
  if (isProxyValue(list)) return undefined;
  const length = lengthOfList(list);
  for (let k = 0; k < length; k++) {
    if (!spendNode(budget)) return undefined;
    if (fn(readItem(list, k), k)) return true;
  }
  return false;
}

/** Whether an evaluation that came out inconclusive stopped at a bound on its input. */
export function stoppedAtLimit(budget) {
  return budget !== null && typeof budget === 'object' && (budget.limited === true || budget.left < 0);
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
  // What `*` reached from a costly object is kept for the leaf's evaluation, as its answers are: an object
  // behind many references is walked once.
  if (typeof leaf.memoOf !== 'function' || budget === null || typeof budget !== 'object') return anyIn(value, path, i, leaf, budget, ctx);
  const walks = leaf.memoOf(budget).walks;
  const kept = walks.get(value);
  if (kept !== undefined && kept.has(i)) return kept.get(i);
  const before = nodesOf(budget);
  const answer = anyIn(value, path, i, leaf, budget, ctx);
  if (before - nodesOf(budget) >= MEMO_NODES) {
    if (kept === undefined) walks.set(value, new Map([[i, answer]]));
    else kept.set(i, answer);
  }
  return answer;
}

/** `*` at `path[i]`: the rest of the path at each value in `value`. */
function anyIn(value, path, i, leaf, budget, ctx) {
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
    const done = eachListItem(value, budget, (item) => visit(item));
    if (done === true) return true;
    if (done === undefined) return undefined;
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
 * A leaf that reads the whole value under it (its depth, its total in values or bytes): no value under it
 * nests deeper or totals more than it does, so at `**` it is read once, at the value `**` starts from, rather
 * than again under every value. `kind` and `limit` let a shared walk total it with the others (see
 * `walkWhole`).
 */
function wholeValue(leaf, kind, limit) {
  leaf.anywhere = leaf;
  leaf.whole = { kind, limit };
  return leaf;
}

/** What a shared walk reads denied keys with (see `walkWhole`): the paths, and their first segments. */
function keySpec(paths, values) {
  const firstSet = new Set(paths.map((path) => path[0]));
  return { paths, values, firstSet, firsts: [...firstSet], namesIndex: paths.some((path) => /^\d+$/.test(path[0])) };
}

/**
 * `**`: the rest of the path read at the value itself and at every value under it, through own keys,
 * array elements and collection entries, each value once, every step charged to the budget. True where
 * any of them holds.
 */
function anyDepth(value, path, i, leaf, budget, ctx) {
  const atLeaf = i + 1 === path.length;
  // deniedKeys (and deep_key) read at a value already read every key under it: at `**` it is read once,
  // in one pass over everything below, rather than again at each value.
  if (atLeaf && typeof leaf.anywhere === 'function') return leaf.anywhere(value, budget);
  // A text leaf reads each item of a list, not the list joined as text: every item is read on its own here.
  const listsAsItems = atLeaf && leaf.listAsText === true;
  const seen = new Set();
  let unknown = false;
  const walk = (node, depth) => {
    const here = listsAsItems && Array.isArray(node) ? false : anyAt(node, path, i + 1, leaf, budget, ctx);
    if (here === true) return true;
    if (here !== false) unknown = true;
    // A container costs nothing more to walk: it was paid for as the value it is.
    if (node === null || typeof node !== 'object' || !firstVisit(seen, node)) return false;
    if (isProxyValue(node)) {
      unknown = true;
      return false;
    }
    if (depth >= MAX_ANY_DEPTH) {
      unknown = true;
      limited(budget);
      return false;
    }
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
    if (isArrayLike(node)) return eachListItem(node, budget, (item) => visit(item));
    return eachOwnKey(node, budget, (key) => visit(readItem(node, key)));
  };
  // The value the walk starts from is a node too; every other is paid for as it is read.
  if (!spendNode(budget)) return undefined;
  const done = walk(value, 0);
  if (done === true) return true;
  if (done === undefined) return undefined;
  return unknown ? undefined : false;
}

// What a leaf of a shared walk has not been decided as yet (see `sharedLeaf`).
const PENDING = Symbol('pending');

// What a leaf tells a shared walk about itself, kept through `memoised`: `anywhere` (read once at the value
// `**` starts from), `listAsText` (at `**`, a list's items are read rather than the list as its text),
// `whole` (a total over the whole value: `{ kind, limit }`), `keys` (denied keys: `{ paths, values }`),
// `regex` (the leaf is a regex test of the value's text), and what it never holds for without reading it:
// `objectsOnly` (anything but an object or function), `scalarsFalse` (a number, boolean, bigint, symbol,
// null or undefined) and `stringsOnly` (anything but a string).
const LEAF_TRAITS = ['anywhere', 'listAsText', 'whole', 'keys', 'regex', 'objectsOnly', 'scalarsFalse', 'stringsOnly'];

/**
 * A leaf that shares its walk with the check's other leaves on the same target (the same argument, `this`
 * or return value, and the same path): the first of them the check asks walks the target once for all of
 * them, each value reached offered to every leaf not decided yet, and the walk goes on until every leaf is
 * decided (or the value ends, or the budget). A leaf asked later reads its answer: the target is walked once
 * in an evaluation, so what the check answers, and what it costs, do not depend on the order `all`, `any`
 * and `not` name its leaves in. A leaf's answer depends on the values alone (the call's arguments do not
 * change while the check runs), so it is the answer the leaf gives walking alone. A leaf alone on its
 * target walks as it always has.
 */
function sharedLeaf(shared, target, path, leaf) {
  const key = `${target.source}:${target.index ?? ''}:${path.join('\u0000')}`;
  let group = shared.get(key);
  if (group === undefined) {
    group = { target, path, deep: path[path.length - 1] === '**', members: [], combined: new Map() };
    shared.set(key, group);
  }
  const index = group.members.length;
  group.members.push(sharedMember(leaf));
  return (ctx, budget) => {
    if (group.members.length === 1 || budget === null || typeof budget !== 'object') return anyAt(rootOf(target, ctx), path, 0, leaf, budget, ctx);
    let runs = budget.shared;
    if (runs === undefined) budget.shared = runs = new Map();
    let state = runs.get(group);
    // A budget is one evaluation's; one used again for another call starts again.
    if (state === undefined || state.args !== ctx.args || state.self !== ctx.self || state.ret !== ctx.ret || state.item !== ctx.item) {
      state = { args: ctx.args, self: ctx.self, ret: ctx.ret, item: ctx.item, answers: new Array(group.members.length).fill(PENDING) };
      runs.set(group, state);
    }
    if (state.answers[index] === PENDING) new SharedWalk(group, state.answers, ctx, budget).run();
    return state.answers[index];
  };
}

// A source a regex can be one alternative of a pattern with others: it holds no group that captures, which
// would change what the others' group numbers are, and no back reference, which would read another's.
const BACK_REFERENCE = /\\(?:[1-9]|k<)/;
function combinable(regex) {
  if (BACK_REFERENCE.test(regex.source)) return false;
  try {
    return new RegExp(`${regex.source}|`, regex.flags).exec('').length === 1;
  } catch {
    return false;
  }
}

function sharedMember(leaf) {
  const regex = leaf.regex instanceof RegExp && combinable(leaf.regex) ? leaf.regex : null;
  return {
    leaf,
    // The leaf without its kept answers, for the values `memoised` keeps none for.
    direct: typeof leaf.unkept === 'function' ? leaf.unkept : leaf,
    listsAsItems: leaf.listAsText === true,
    anywhere: typeof leaf.anywhere === 'function',
    whole: leaf.whole ?? null,
    keys: leaf.keys ?? null,
    regex,
    flags: regex === null ? null : regex.flags.replace(/[gyd]/g, ''),
    objectsOnly: leaf.objectsOnly === true,
    scalarsFalse: leaf.scalarsFalse === true,
    stringsOnly: leaf.stringsOnly === true,
  };
}

// Most patterns a group keeps joined, by the leaves they join.
const MAX_COMBINED = 64;

/**
 * One walk of a target for the leaves of a check that read it (see `sharedLeaf`). What the leaves read is
 * paid for once: every value the walk reaches is one node of the budget, whichever of the leaves read it,
 * and a string's text one read of it (see `spendText`). At `**`, the leaves that read a whole value (its
 * depth, its total in values or bytes) and the denied keys under it are read in the same pass, and the
 * regex leaves on the same text in one scan where none of them holds (see `matchAll`).
 */
class SharedWalk {
  constructor(group, answers, ctx, budget) {
    this.group = group;
    this.members = group.members;
    this.answers = answers;
    this.ctx = ctx;
    this.budget = budget;
    this.unknown = new Uint8Array(group.members.length);
    this.pending = [];
    this.values = [];
    this.whole = [];
    this.keys = [];
    this.others = [];
    this.regexes = [];
    this.stop = false;
    this.left = 0;
    for (let k = 0; k < this.members.length; k++) {
      if (answers[k] !== PENDING) continue;
      this.pending.push(k);
      const m = this.members[k];
      if (group.deep && m.anywhere) {
        if (m.whole !== null) this.whole.push(k);
        else if (m.keys !== null) this.keys.push(k);
        else this.others.push(k);
      } else if (!group.deep && m.whole !== null) this.whole.push(k);
      else if (!group.deep && m.keys !== null) this.keys.push(k);
      else this.values.push(k);
    }
    this.left = this.pending.length;
    // Read at the value they end at, a whole value or denied keys are read in one pass for all such leaves;
    // one alone reads as it always has.
    if (!group.deep) {
      if (this.whole.length === 1) this.values.push(...this.whole.splice(0));
      if (this.keys.length < 2 || this.keys.some((k) => this.members[k].keys.namesIndex)) this.values.push(...this.keys.splice(0));
    }
    const regexes = this.values.filter((k) => this.members[k].regex !== null);
    if (regexes.length >= 2) this.regexes = regexes;
    this.batched = new Uint8Array(this.members.length);
    for (const k of this.regexes) this.batched[k] = 1;
    this.keyTexts = null;
    this.regexTexts = null;
    // The value leaves still undecided for each kind of value, and the regex scans, made again as leaves are
    // decided (see `lists`).
    this.changed = true;
    this.forText = null;
    this.forScalar = null;
    this.forObject = null;
    this.forList = null;
    this.plan = null;
    // Answers for scalars and short strings met before: most bodies repeat a few of them many times.
    this.seenScalars = null;
  }

  lists() {
    const { members, answers } = this;
    const forText = [];
    const forScalar = [];
    const forObject = [];
    const forList = [];
    let regexText = false;
    let regexScalar = false;
    let regexObject = false;
    for (const k of this.values) {
      if (answers[k] !== PENDING) continue;
      const m = members[k];
      const batched = this.batched[k] === 1;
      if (!m.objectsOnly) {
        if (batched) regexText = true;
        else forText.push(k);
        if (!m.stringsOnly && !m.scalarsFalse) {
          if (batched) regexScalar = true;
          else forScalar.push(k);
        }
      }
      if (batched) regexObject = true;
      else forObject.push(k);
      if (!m.listsAsItems) forList.push(k);
    }
    this.forText = forText;
    this.forScalar = forScalar;
    this.forObject = forObject;
    this.forList = forList;
    this.regexText = regexText;
    this.regexScalar = regexScalar;
    this.regexObject = regexObject;
    // The regex leaves undecided, joined as one pattern for each set of flags.
    const byFlags = new Map();
    for (const k of this.regexes) {
      if (answers[k] !== PENDING) continue;
      const flags = members[k].flags;
      const list = byFlags.get(flags);
      if (list === undefined) byFlags.set(flags, [k]);
      else list.push(k);
    }
    this.plan = [...byFlags].map(([flags, list]) => ({ flags, list, regex: this.combined(list, flags) }));
    this.changed = false;
  }

  /** The patterns of the regex leaves `list` (of the same flags) joined, each an alternative of its own. */
  combined(list, flags) {
    const { group, members } = this;
    const name = list.join(',');
    let regex = group.combined.get(name);
    if (regex === undefined) {
      regex = new RegExp(list.map((k) => `(${members[k].regex.source})`).join('|'), `${flags}g`);
      if (group.combined.size < MAX_COMBINED) group.combined.set(name, regex);
    }
    return regex;
  }

  get over() {
    return this.stop || this.budget.left < 0;
  }

  run() {
    if (this.left === 0) return;
    const { budget } = this;
    const offered = budget.offered;
    try {
      walkShared(rootOf(this.group.target, this.ctx), this.group.path, 0, this);
    } finally {
      budget.offered = offered;
      budget.offeredPaid = false;
    }
    const exhausted = budget.left < 0;
    for (const k of this.pending) if (this.answers[k] === PENDING) this.answers[k] = exhausted || this.unknown[k] === 1 ? undefined : false;
  }

  hit(k) {
    if (this.answers[k] !== PENDING) return;
    this.answers[k] = true;
    this.changed = true;
    if (--this.left === 0) this.stop = true;
  }

  answer(k, r) {
    if (r === true) this.hit(k);
    else if (r !== false) this.unknown[k] = 1;
  }

  /** Every leaf in `list` not decided yet is unknown. */
  unsure(list) {
    for (const k of list) if (this.answers[k] === PENDING) this.unknown[k] = 1;
  }

  live(list) {
    for (const k of list) if (this.answers[k] === PENDING) return true;
    return false;
  }

  /** The value at the end of the path: offered to the leaves that read it. */
  final(v) {
    if (this.whole.length > 0 && this.live(this.whole)) walkWhole(v, this, null);
    if (this.over) return;
    if (this.keys.length > 0 && this.live(this.keys)) walkKeysShared(v, this);
    if (this.over) return;
    this.offer(v, false);
  }

  /** `**` at the end of the path: every value under `root` offered, and the whole-value leaves read. */
  deep(root) {
    const { budget, members } = this;
    for (const k of this.others) {
      if (this.answers[k] !== PENDING) continue;
      this.answer(k, members[k].leaf.anywhere(root, budget));
      if (this.over) return;
    }
    if (!this.live(this.values) && !this.live(this.whole) && !this.live(this.keys)) return;
    walkWhole(root, this, (v) => this.offer(v, true));
  }

  /**
   * One value, to every leaf that reads it: at `**` (`deep`) a leaf that reads text passes a list by, as it
   * reads its items. A leaf that never holds for a value of its type is not asked, and a scalar or a short
   * string met again is answered as it was the first time.
   */
  offer(v, deep) {
    const { members, budget, ctx } = this;
    if (this.changed) this.lists();
    let list;
    let regexes;
    let unkept = false;
    let seen = null;
    let key;
    if (typeof v === 'string') {
      budget.offered = v;
      budget.offeredPaid = false;
      list = this.forText;
      regexes = this.regexText;
      if (v.length <= SEEN_TEXT) {
        unkept = true;
        key = `s${v}`;
      }
    } else if (v === null || (typeof v !== 'object' && typeof v !== 'function')) {
      list = this.forScalar;
      regexes = this.regexScalar;
      unkept = true;
      key = v;
    } else if (deep && Array.isArray(v)) {
      list = this.forList;
      regexes = false;
    } else {
      list = this.forObject;
      regexes = this.regexObject;
    }
    if (unkept) {
      seen = this.seenScalars;
      if (seen === null) this.seenScalars = seen = new Map();
      const kept = seen.get(key);
      if (kept !== undefined) {
        // Only leaves that did not answer false were kept: the rest answer false again.
        for (const k of kept) if (this.answers[k] === PENDING) this.unknown[k] = 1;
        return;
      }
    }
    let unsure = null;
    for (let j = 0; j < list.length; j++) {
      const k = list[j];
      if (this.answers[k] !== PENDING) continue;
      const m = members[k];
      // A value a walk offers once (a scalar, a short string, an object at `**`) needs nothing kept.
      const r = unkept || (deep && typeof v === 'object') ? m.direct(v, budget, ctx) : m.leaf(v, budget, ctx);
      if (r === false) continue;
      if (r === true) this.hit(k);
      else {
        this.unknown[k] = 1;
        (unsure ??= []).push(k);
      }
      if (this.over) return;
    }
    if (regexes) {
      const r = this.offerRegexes(v);
      if (r === undefined) return;
      if (r !== null) for (const k of r) (unsure ??= []).push(k);
    }
    if (seen !== null && seen.size < MAX_SEEN_SCALARS) seen.set(key, unsure ?? NONE_UNSURE);
  }

  /**
   * The regex leaves not decided yet, on one value: its text read once and scanned once for all of them
   * where none matches (see `matchAll`). The leaves left unknown, null for none, or undefined where the
   * walk is over or the answers cannot be kept.
   */
  offerRegexes(v) {
    const { budget } = this;
    const text = leafText(v, budget);
    if (typeof text !== 'string') {
      if (text === false) return null;
      const live = this.regexes.filter((k) => this.answers[k] === PENDING);
      this.unsure(live);
      return live;
    }
    let kept = NOT_KEPT;
    if (text.length >= MEMO_TEXT) {
      this.regexTexts ??= textAnswers();
      kept = this.regexTexts.get(text);
    }
    let matched;
    if (kept !== NOT_KEPT) matched = kept;
    else {
      try {
        matched = this.matchAll(text);
      } catch {
        // A pattern that cannot finish on this text: each leaf reads it alone, as it always has.
        for (const k of this.regexes) {
          if (this.answers[k] !== PENDING) continue;
          this.answer(k, this.members[k].leaf(v, budget, this.ctx));
          if (this.over) return undefined;
        }
        return undefined;
      }
      if (text.length >= MEMO_TEXT) this.regexTexts.set(text, matched);
    }
    for (const k of matched) this.hit(k);
    return null;
  }

  /**
   * Which of the regex leaves not decided yet match `text`: their patterns (of the same flags) joined as
   * one, each an alternative of its own, scanned from the start. A match names the leaf whose alternative
   * matched, and the scan goes on from where that match starts without it, so every leaf that matches is
   * found, in as many scans as leaves match, plus one: a text none of them matches is read once for all.
   */
  matchAll(text) {
    if (this.changed) this.lists();
    let found = NO_MATCHES;
    for (const { flags, list, regex } of this.plan) {
      regex.lastIndex = 0;
      let m = regex.exec(text);
      let left = list;
      let scan = regex;
      while (m !== null) {
        let at = 1;
        while (at < m.length && m[at] === undefined) at++;
        const k = left[at - 1];
        if (found === NO_MATCHES) found = [];
        found.push(k);
        left = left.filter((other) => other !== k);
        if (left.length === 0) break;
        const from = m.index;
        scan = this.combined(left, flags);
        scan.lastIndex = from;
        m = scan.exec(text);
      }
    }
    return found;
  }
}

// The most characters of a string a shared walk keeps its leaves' answers for, and the most such strings
// and scalars it keeps them for.
const SEEN_TEXT = 64;
const MAX_SEEN_SCALARS = 4096;
const NONE_UNSURE = Object.freeze([]);
const NO_MATCHES = Object.freeze([]);

/** `anyAt` for the leaves of a shared walk: the path from `value`, `*` fanning out, to `run.final`. */
function walkShared(value, path, i, run) {
  if (run.over) return;
  if (value === UNREADABLE) {
    run.unsure(run.pending);
    return;
  }
  if (i === path.length) {
    run.final(value);
    return;
  }
  const segment = path[i];
  if (segment === '**') {
    if (i + 1 === path.length) run.deep(value);
    // `**` with more path after it: the rest of the path at every value under `value`.
    else walkWhole(value, run, (v) => walkShared(v, path, i + 1, run), true);
    return;
  }
  if (segment !== '*') {
    walkShared(read(value, segment, run.budget), path, i + 1, run);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const { budget } = run;
  const visit = (child) => {
    walkShared(child, path, i + 1, run);
    return run.over;
  };
  let done;
  const collection = collectionOf(value);
  if (collection !== null) done = eachEntry(collection, budget, (key, child) => visit(child));
  else if (isArrayLike(value)) done = eachListItem(value, budget, visit);
  else done = eachOwnKey(value, budget, (key) => visit(read(value, key)));
  if (done === undefined) run.unsure(run.pending);
}

/**
 * The one walk under `root` for the leaves of a shared walk, each value reached once per reference to it and
 * each object walked once: `reach` (where given) is offered every value down to MAX_ANY_DEPTH levels, as
 * `anyDepth` offers them; the whole-value leaves (`run.whole`) count every value, its bytes and the depth of
 * every object, as `totalExceeds` and `depthExceeds` count them; at `**`, the denied-key leaves
 * (`run.keys`) read every key, and with `values` every string and list, as `deniedAnywhere` reads them.
 * `suffix`: `reach` reads more path at each value, so every leaf is one that `reach` answers.
 */
function walkWhole(root, run, reach, suffix = false) {
  const { budget, members, answers } = run;
  const deep = reach !== null && !suffix;
  // The totals the whole-value leaves compare, and the least limit among those not decided yet.
  const whole = suffix ? [] : run.whole.filter((k) => answers[k] === PENDING);
  const keys = deep ? run.keys.filter((k) => answers[k] === PENDING) : [];
  let nodesAt = Infinity;
  let bytesAt = Infinity;
  let levelAt = Infinity;
  let bytesMost = -Infinity;
  const limits = () => {
    nodesAt = bytesAt = levelAt = Infinity;
    for (const k of whole) {
      if (answers[k] !== PENDING) continue;
      const { kind, limit } = members[k].whole;
      if (kind === 'nodes') nodesAt = Math.min(nodesAt, limit);
      else if (kind === 'bytes') bytesAt = Math.min(bytesAt, limit);
      else levelAt = Math.min(levelAt, limit);
    }
  };
  for (const k of whole) if (members[k].whole.kind === 'bytes') bytesMost = Math.max(bytesMost, members[k].whole.limit);
  limits();
  const counted = whole.filter((k) => members[k].whole.kind !== 'depth');
  const leveled = whole.filter((k) => members[k].whole.kind === 'depth');
  let nodes = 0;
  let bytes = 0;
  let byteTexts = null;
  // Decides the whole-value leaves of `kind` whose limit `total` is past.
  const past = (kind, total) => {
    for (const k of whole) {
      if (answers[k] === PENDING && members[k].whole.kind === kind && total > members[k].whole.limit) run.hit(k);
    }
    limits();
  };
  // Denied keys: the first segments of their paths, for a quick look at each key, string and list item.
  let firsts = null;
  let values = false;
  if (keys.length > 0) {
    firsts = new Set();
    for (const k of keys) {
      const spec = members[k].keys;
      for (const first of spec.firsts) firsts.add(first);
      if (spec.values) values = true;
    }
  }
  const valuesKeys = keys.filter((k) => members[k].keys.values);
  const reachTo = deep ? run.values : run.pending;
  // Whether a leaf `reach` answers is still undecided.
  const reaching = () => reach !== null && run.live(reachTo);
  const counting = () => counted.length > 0 && run.live(counted);

  // The objects reached, each with whether it was offered to `reach`: one reached again is not offered
  // again, as what the leaves answer for it is what they answered the first time.
  const seen = new Map();
  const stack = [];
  const depths = [];
  const levels = [];
  // A value reached through a reference: offered, counted, and kept to walk where it is an object reached
  // for the first time. `level` is its depth as `depthExceeds` counts it, 0 under a collection.
  const take = (v, key, depth, level) => {
    if (v === UNREADABLE) {
      if (reach !== null && depth <= MAX_ANY_DEPTH) run.unsure(reachTo);
      run.unsure(counted);
      run.unsure(keys);
      return run.over;
    }
    const object = v !== null && typeof v === 'object';
    const before = object ? seen.get(v) : undefined;
    const offer = reach !== null && depth <= MAX_ANY_DEPTH && before !== true;
    if (object && (before === undefined || offer)) seen.set(v, offer);
    if (typeof v === 'string') {
      budget.offered = v;
      budget.offeredPaid = false;
    }
    if (offer) {
      reach(v);
      if (run.over) return true;
    }
    if (counted.length > 0 && (nodesAt !== Infinity || bytesAt !== Infinity)) {
      nodes++;
      if (nodes > nodesAt) past('nodes', nodes);
      if (bytesAt !== Infinity) {
        byteTexts ??= textAnswers();
        const size = valueBytes(v, key, budget, bytesMost - bytes, byteTexts);
        if (size === undefined) return true;
        bytes += size;
        if (bytes > bytesAt) past('bytes', bytes);
      }
      if (run.over) return true;
    }
    if (values && typeof v === 'string') {
      for (const k of valuesKeys) {
        if (answers[k] !== PENDING) continue;
        run.answer(k, pathInShared(run, k, v));
        if (run.over) return true;
      }
    }
    if (object && before === undefined) {
      if (level > levelAt) past('depth', level);
      stack.push(v);
      depths.push(depth);
      levels.push(level);
    }
    return run.over;
  };
  // The value the walk starts from is a node too; every other is paid for as it is read.
  if (!spendNode(budget)) return;
  if (take(root, undefined, 0, 1)) return;
  while (stack.length > 0 && !run.over) {
    const node = stack.pop();
    const depth = depths.pop();
    const level = levels.pop();
    const walking = reach !== null && depth < MAX_ANY_DEPTH && reaching();
    const totalling = counting() || (leveled.length > 0 && level > 0 && run.live(leveled));
    const keying = keys.length > 0 && run.live(keys);
    if (!walking && !totalling && !keying) {
      // Past the depth `**` reads to: unknown to the leaves `reach` answers, as it is to `anyDepth`.
      if (reach !== null && depth >= MAX_ANY_DEPTH && reaching()) {
        run.unsure(reachTo);
        limited(budget);
      }
      if (reaching() || counting() || run.live(leveled) || keying) continue;
      break;
    }
    if (isProxyValue(node)) {
      if (reach !== null) run.unsure(reachTo);
      run.unsure(whole);
      run.unsure(keys);
      continue;
    }
    if (reach !== null && depth >= MAX_ANY_DEPTH && reaching()) {
      run.unsure(reachTo);
      limited(budget);
    }
    // Binary data is a value, not a list of values to walk; denied keys that name an index read its keys.
    if (!Array.isArray(node) && (IS_VIEW(node) || mayBeBinary(node))) {
      if (keying && binaryLength(node) !== null) {
        for (const k of keys) {
          if (answers[k] !== PENDING || !members[k].keys.namesIndex) continue;
          run.answer(k, deniedAnywhere(node, members[k].keys.paths, budget, members[k].keys.values));
          if (run.over) break;
        }
      }
      continue;
    }
    const childDepth = depth + 1;
    const childLevel = level > 0 ? level + 1 : 0;
    let done;
    const collection = Array.isArray(node) ? null : collectionOf(node);
    if (collection !== null) {
      done = eachEntry(collection, budget, (key, child) => take(child, typeof key === 'string' ? key : undefined, childDepth, 0));
    } else if (isArrayLike(node)) {
      let startsPath = false;
      done = eachListItem(node, budget, (item) => {
        if (values && typeof item === 'string' && firsts.has(item)) startsPath = true;
        return take(item, undefined, childDepth, childLevel);
      });
      if (done === false && startsPath && Array.isArray(node)) {
        const segments = listSegments(node);
        for (const k of valuesKeys) {
          if (answers[k] === PENDING && members[k].keys.paths.some((path) => runIn(segments, path))) run.hit(k);
        }
      }
    } else {
      done = eachOwnKey(node, budget, (key) => {
        const child = readItem(node, key);
        if (keying && keyMayStart(key, firsts)) {
          for (const k of keys) {
            if (answers[k] !== PENDING) continue;
            const spec = members[k].keys;
            if (keyMayStart(key, spec.firstSet) && spec.paths.some((path) => keyStarts(key, child, path, budget))) run.hit(k);
          }
          if (run.over) return true;
        }
        return take(child, key, childDepth, childLevel);
      });
    }
    if (done === undefined) {
      if (budget.left < 0) return;
      // What could not be read under it is unknown to every leaf reading it.
      if (walking) run.unsure(reachTo);
      run.unsure(whole);
      run.unsure(keys);
    }
  }
}

/** A string read as a path by a denied-key leaf of a shared walk: as `deniedAnywhere` reads one. */
function pathInShared(run, k, text) {
  const { paths, firsts } = run.members[k].keys;
  const { budget } = run;
  const read = () => {
    if (!spendText(budget, text)) return undefined;
    if (firsts.length <= FIRSTS_SEARCHED && !firsts.some((first) => text.includes(first))) return false;
    return pathsInSegments(segmentsOf(text), paths);
  };
  if (text.length < MEMO_TEXT) return read();
  run.keyTexts ??= new Map();
  let texts = run.keyTexts.get(k);
  if (texts === undefined) run.keyTexts.set(k, (texts = textAnswers()));
  const kept = texts.get(text);
  if (kept !== NOT_KEPT) return kept;
  const answer = read();
  texts.set(text, answer);
  return answer;
}

/**
 * The denied-key leaves of a shared walk at the value their path ends at (`hasDeniedKey` for each), in one
 * pass over the keys under it, as `walkKeys` reads them: every key of every object, a list the walk starts
 * from as a path, and a string there as a path where the leaf reads strings.
 */
function walkKeysShared(root, run) {
  const { budget, members, answers } = run;
  const keys = run.keys.filter((k) => answers[k] === PENDING);
  if (typeof root === 'string') {
    for (const k of keys) {
      if (members[k].keys.values) run.answer(k, hasDeniedKey(root, members[k].keys.paths, budget));
    }
    return;
  }
  if (root === null || typeof root !== 'object') return;
  if (binaryLength(root) !== null && !isProxyValue(root)) return;
  const firsts = new Set();
  for (const k of keys) for (const first of members[k].keys.firsts) firsts.add(first);
  const seen = new Set([root]);
  const nodes = [root];
  for (let next = 0; next < nodes.length && !run.over; next++) {
    const node = nodes[next];
    nodes[next] = undefined;
    const children = [];
    // A proxy's keys are unknown to every leaf still reading: a key found elsewhere still decides.
    if (isProxyValue(node)) {
      run.unsure(keys);
      continue;
    }
    if (Array.isArray(node)) {
      let startsPath = false;
      const listed = eachListItem(node, budget, (item) => {
        if (item !== null && typeof item === 'object') children.push(item);
        else if (node === root && typeof item === 'string' && firsts.has(item)) startsPath = true;
        return false;
      });
      if (listed === undefined) {
        run.unsure(keys);
        return;
      }
      if (startsPath) {
        const segments = listSegments(node);
        for (const k of keys) if (answers[k] === PENDING && members[k].keys.paths.some((path) => runIn(segments, path))) run.hit(k);
      }
    } else {
      const done = eachOwnKey(node, budget, (key) => {
        const child = readItem(node, key);
        if (keyMayStart(key, firsts)) {
          for (const k of keys) {
            if (answers[k] !== PENDING) continue;
            const spec = members[k].keys;
            if (keyMayStart(key, spec.firstSet) && spec.paths.some((path) => keyStarts(key, child, path, budget))) run.hit(k);
          }
          if (run.over) return true;
        }
        if (child !== null && typeof child === 'object') children.push(child);
        return false;
      });
      if (run.over) return;
      if (done === undefined) {
        run.unsure(keys);
        return;
      }
    }
    for (const child of children) {
      if (child === null || typeof child !== 'object' || !firstVisit(seen, child)) continue;
      if (binaryLength(child) !== null && !isProxyValue(child)) continue;
      nodes.push(child);
    }
  }
}

/** An array or typed array with more items than this has its keys read by index. */
const INDEXED_KEYS = 100_000;

/** Objects with at least this many keys have their key list kept, for the probe hit or the evaluation. */
const KEPT_KEY_LIST = 4096;

/**
 * Calls `fn` with each own enumerable string key, a node of budget each (the key and the value under it),
 * stopping when `fn` returns true. True if it did, false once every key was seen, undefined if the budget
 * ran out first.
 *
 * An array or typed array longer than INDEXED_KEYS, or than the nodes the budget has left, is walked by
 * index, a node per index (holes too), which ends with the budget or its last index: the answer is unknown
 * unless `fn` held first, since keys that are not indexes are not listed.
 * Listing any other object's keys costs as many nodes as it has keys, whatever the budget left (`for…in`
 * lists them all before its first step too). A large object's list is therefore made once and kept, for
 * the rules checked at the same probe hit (`budget.context.keyLists()`) or, without one, the evaluation:
 * no application code runs while they are checked, so the list is the object's. It is never kept from one
 * call to the next: the application can add a key in between.
 */
function eachOwnKey(value, budget, fn) {
  // A proxy's keys are unknown: its `ownKeys` trap is never asked.
  if (isProxyValue(value)) return undefined;
  try {
    const length = indexedLength(value);
    // Listing a long array's keys would make a string for every index: past INDEXED_KEYS it is read by
    // index instead, and so is one longer than the budget can read.
    if (length > Math.min(nodesLeft(budget), INDEXED_KEYS)) {
      for (let i = 0; i < length; i++) {
        if (!spendNode(budget)) return undefined;
        const key = String(i);
        if (hasOwn(value, key) && fn(key)) return true;
      }
      return undefined;
    }
    const kept = keptKeyLists(budget);
    // Most walks keep no list: then there is none to look up for each object.
    let keys = kept.count > 0 ? kept.get(value) : undefined;
    if (keys === undefined) {
      // `for…in` asked every prototype for its keys too: one that is a proxy would run its traps, so
      // what the value holds is unknown, as before.
      if (inheritsFromProxy(value)) return undefined;
      keys = Object.keys(value);
      if (keys.length >= KEPT_KEY_LIST) {
        kept.set(value, keys);
        kept.count = (kept.count ?? 0) + 1;
      }
    }
    for (let i = 0; i < keys.length; i++) {
      if (!spendNode(budget)) return undefined;
      if (fn(keys[i])) return true;
    }
  } catch {
    return undefined;
  }
  return false;
}

// An object with at most this many keys has them counted with the value that holds them; past it, each key
// counted is a node of budget, up to one past the limit.
const FREE_KEYS = 64;

/**
 * How many own enumerable string keys an object that is not a proxy has, as `eachOwnKey` lists them (a
 * large object's list kept for the probe hit): where it has more than FREE_KEYS, the first `limit` + 1 are
 * paid for. Undefined where they cannot be listed or the budget runs out.
 */
function keyCount(value, budget, limit) {
  try {
    const kept = keptKeyLists(budget);
    let keys = kept.count > 0 ? kept.get(value) : undefined;
    if (keys === undefined) {
      if (inheritsFromProxy(value)) return undefined;
      keys = Object.keys(value);
      if (keys.length >= KEPT_KEY_LIST) {
        kept.set(value, keys);
        kept.count = (kept.count ?? 0) + 1;
      }
    }
    const n = keys.length;
    if (n > FREE_KEYS && !spendNodes(budget, Math.min(n, limit + 1))) return undefined;
    return n;
  } catch {
    return undefined;
  }
}

/** True where a prototype of `value` (up to 64 deep) is a proxy, or the chain cannot be read. */
function inheritsFromProxy(value) {
  try {
    let proto = Reflect.getPrototypeOf(value);
    // The end of every ordinary object's chain, whose own prototype cannot be changed.
    if (proto === Object.prototype || proto === null) return false;
    for (let depth = 0; proto !== null; depth++) {
      if (depth >= 64 || isProxyValue(proto)) return true;
      proto = Reflect.getPrototypeOf(proto);
    }
    return false;
  } catch {
    return true;
  }
}

/** Where large objects' key lists are kept: the probe hit's, or one for this evaluation. */
function keptKeyLists(budget) {
  if (budget.keyLists !== undefined) return budget.keyLists;
  let kept = null;
  try {
    kept = typeof budget.context?.keyLists === 'function' ? budget.context.keyLists() : null;
  } catch {
    kept = null;
  }
  budget.keyLists = kept instanceof WeakMap ? kept : new WeakMap();
  return budget.keyLists;
}

/**
 * How many indices an array or typed array has, read without running application code (a proxy is not
 * asked): an array's own length, a typed array's by the platform's getter, 0 for a DataView. -1 for any
 * other value.
 */
function indexedLength(value) {
  if (value === null || typeof value !== 'object' || isProxyValue(value)) return -1;
  if (Array.isArray(value)) return value.length;
  if (!IS_VIEW(value)) return -1;
  try {
    return Reflect.apply(TYPED_LENGTH, value, []);
  } catch {
    return 0;
  }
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
  // A proxy is never asked: its traps could answer otherwise than they will when the function reads.
  if (isProxyValue(value)) return UNREADABLE;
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

// The platform methods the reads below call, taken when this module loads, so one an application
// replaced later is never the one called.
const apply = Reflect.apply;
const setHas = Set.prototype.has;
const ownHas = Object.prototype.hasOwnProperty;
// The enumerable keys `Object.prototype` and `Array.prototype` had when this module loaded (normally none),
// listed by the platform's own `Object.keys`, taken then too.
const OBJECT_KEYS = Object.keys;
const LOADED_KEYS = new Map([Object.prototype, Array.prototype].map((proto) => [proto, new Set(apply(OBJECT_KEYS, null, [proto]))]));
/**
 * Most enumerable keys a prototype may have for `$addedKeys` to list them; past it the leaf stops at a
 * bound (a prototype carrying that many keys was filled from input).
 */
const MAX_PROTOTYPE_KEYS = 1024;

/**
 * The own enumerable string keys `proto` has now and did not have when this module loaded: what an
 * assignment or a merge through `__proto__` adds, which every object then inherits. No getter runs (the
 * keys are listed, not read); a step of budget each. UNREADABLE, stopped at a bound, past
 * `MAX_PROTOTYPE_KEYS` or the budget.
 */
function addedKeys(proto, budget) {
  let keys;
  try {
    keys = apply(OBJECT_KEYS, null, [proto]);
  } catch {
    return UNREADABLE;
  }
  if (keys.length > MAX_PROTOTYPE_KEYS) {
    limited(budget);
    return UNREADABLE;
  }
  const loaded = LOADED_KEYS.get(proto);
  const added = [];
  for (const key of keys) {
    if (!spend(budget)) return UNREADABLE;
    if (!apply(setHas, loaded, [key])) added.push(key);
  }
  return added;
}

/** Whether `key` is an accessor somewhere on the value's prototype chain, `Object.prototype` aside. */
function inheritedAccessor(value, key) {
  let proto = Object.getPrototypeOf(value);
  for (let depth = 0; proto !== null && proto !== Object.prototype && depth < 16; depth++) {
    // A proxy on the chain is never asked: what it would answer is unknown.
    if (isProxyValue(proto)) return true;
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
// The platform's own reflection, taken when this module loads.
const protoOf = Object.getPrototypeOf;
const ownDescriptor = Object.getOwnPropertyDescriptor;
const ownSymbols = Object.getOwnPropertySymbols;
const ownKeys = Reflect.ownKeys;

/**
 * Whether `proto` is on the prototype chain of `value` (no proxy itself), walked one step at a time
 * without asking a proxy: null where a proxy stands on the way, false past 64 steps.
 */
export function chainReaches(value, proto) {
  if (proto === null) return false;
  let p = value;
  for (let depth = 0; depth < 64; depth++) {
    p = apply(protoOf, null, [p]);
    if (p === proto) return true;
    if (p === null) return false;
    if (isProxyValue(p)) return null;
  }
  return false;
}

/**
 * The shapes of a built-in type the platform writes in JavaScript and whose getters read the state it
 * keeps on each value under symbol keys (Node's `AbortSignal` reads `this[kAborted]`): by prototype, the
 * type's own and those of the platform's subclasses, the symbol keys a real value made at load carries.
 * With `nested`, the getters also read fields of a state object kept under one of those keys (Node's
 * `ReadableStream` reads `this[kState].reader`): for each key whose value is an object in the real one,
 * that object's prototype and own keys are kept too. Null where the platform cannot tell a proxy or no
 * value could be made: then nothing is read.
 */
function platformShapes(samples, nested = false) {
  if (!proxiesTold) return null;
  const shapes = new Map();
  for (const make of samples) {
    try {
      const sample = make();
      const symbols = apply(ownSymbols, null, [sample]);
      const states = new Map();
      if (nested) {
        for (const symbol of symbols) {
          const state = apply(ownDescriptor, null, [sample, symbol])?.value;
          if (state !== null && typeof state === 'object') states.set(symbol, { proto: apply(protoOf, null, [state]), keys: apply(ownKeys, null, [state]) });
        }
      }
      shapes.set(apply(protoOf, null, [sample]), { symbols, states });
    } catch {
      // Not on this platform.
    }
  }
  return shapes.size > 0 ? shapes : null;
}

/** Whether `descriptor` is of an own data property. */
const isDataDescriptor = (descriptor) => descriptor !== undefined && apply(ownHas, descriptor, ['value']);

/**
 * Whether `value` is shaped as the platform makes a value of the type: no proxy, its prototype exactly one
 * of `shapes`, and every symbol key a real one carries an own data property, so a getter that reads them
 * finds data and never an accessor or a key inherited from a prototype an application could change. A
 * state object kept under such a key is held to the same: no proxy, the real one's prototype, and every
 * key the real one has an own data property.
 */
function platformShaped(value, shapes) {
  if (shapes === null || isProxyValue(value)) return false;
  const shape = shapes.get(apply(protoOf, null, [value]));
  if (shape === undefined) return false;
  for (const symbol of shape.symbols) {
    const descriptor = apply(ownDescriptor, null, [value, symbol]);
    if (!isDataDescriptor(descriptor)) return false;
    const expected = shape.states.get(symbol);
    if (expected === undefined) continue;
    const state = descriptor.value;
    if (state === null || typeof state !== 'object' || isProxyValue(state)) return false;
    if (apply(protoOf, null, [state]) !== expected.proto) return false;
    for (const key of expected.keys) {
      if (!isDataDescriptor(apply(ownDescriptor, null, [state, key]))) return false;
    }
  }
  return true;
}

/**
 * The getters `keys` of a type whose state is kept under symbol keys: read only on a value
 * `platformShaped` accepts, and unreadable on anything else that has the type's prototype on its chain.
 */
function addShapedGetters(ctor, keys, samples) {
  const proto = typeof ctor === 'function' ? ctor.prototype ?? null : null;
  if (proto === null) return null;
  const shapes = platformShapes(samples);
  for (const key of keys) {
    const get = ownOf(proto, key, 'get');
    if (get !== null) (BUILTIN_READS[key] ??= []).push({ proto, get, shapes });
  }
  return shapes;
}
addGetters(RegExp, ['source']);
addGetters(Map, ['size']);
addGetters(Set, ['size']);
// Not `bodyUsed`: Node's reads the body stream through its prototype chain, where a stream an application made
// can put a getter.
addGetters(globalThis.Request, ['method', 'url', 'headers', 'destination', 'referrer', 'referrerPolicy', 'mode', 'credentials', 'cache', 'redirect', 'integrity', 'keepalive', 'duplex']);
addGetters(globalThis.Response, ['type', 'url', 'redirected', 'status', 'ok', 'statusText', 'headers']);
addGetters(globalThis.URL, ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'searchParams', 'hash']);
addGetters(globalThis.URLSearchParams, ['size']);
addGetters(ArrayBuffer, ['byteLength']);
addGetters(Object.getPrototypeOf(Uint8Array), ['length', 'byteLength', 'byteOffset', 'buffer']);
addGetters(DataView, ['byteLength', 'byteOffset', 'buffer']);
// Members of built-in prototypes as they were when this module loaded. A few of the platform's getters reach
// one through a prototype rather than through state of their own (Node's URL `origin` reads `this.host`), so
// such a getter is called only while every member it reaches is still the one taken then.
const ABSENT = Symbol('absent');
function memberOf(proto, key) {
  const descriptor = apply(ownDescriptor, null, [proto, key]);
  if (descriptor === undefined) return ABSENT;
  return apply(ownHas, descriptor, ['get']) ? descriptor.get : descriptor.value;
}
/** A test that each of `members` (prototype and keys) is as it was now, at load; it calls no method. */
function membersKept(members) {
  const kept = [];
  for (const [proto, keys] of members) {
    if (proto === null || proto === undefined) continue;
    for (const key of keys) kept.push({ proto, key, member: memberOf(proto, key) });
  }
  return () => {
    for (let i = 0; i < kept.length; i++) {
      const { proto, key, member } = kept[i];
      if (memberOf(proto, key) !== member) return false;
    }
    return true;
  };
}
/** Sets `guard` on the getter `key` added for `ctor`: it is called only on a value the guard accepts. */
function guardGetter(ctor, key, guard) {
  const proto = typeof ctor === 'function' ? ctor.prototype ?? null : null;
  for (const entry of BUILTIN_READS[key] ?? []) if (entry.proto === proto) entry.guard = guard;
}
const URL_PROTO = globalThis.URL?.prototype ?? null;
// A URL's origin reads `this.host`, and for a blob: URL `this.pathname` and the protocol and host of the URL
// it names: read only on a URL with nothing of its own over those, the prototype exactly the platform's.
const ORIGIN_KEPT = membersKept([[URL_PROTO, ['host', 'pathname', 'protocol']]]);
guardGetter(globalThis.URL, 'origin', (v) => apply(protoOf, null, [v]) === URL_PROTO && apply(ownKeys, null, [v]).length === 0 && ORIGIN_KEPT());
// A Request's url and referrer are serialized through the URL kept inside it: its href, or its toString.
guardGetter(globalThis.Request, 'url', membersKept([[URL_PROTO, ['href']]]));
guardGetter(globalThis.Request, 'referrer', membersKept([[URL_PROTO, ['toString']]]));
// A Response's url is the last of its URL list, which an empty list (one the application made) looks up as
// '-1' through Array.prototype and Object.prototype; a URL there is serialized through its href and hash and
// string methods.
guardGetter(globalThis.Response, 'url', membersKept([[Object.prototype, ['-1']], [Array.prototype, ['-1']], [URL_PROTO, ['href', 'hash']],
  [String.prototype, ['substring', 'endsWith', 'slice']]]));
// A Blob's (and a File's) size and type: Node keeps them under symbol keys on the value too.
const BLOB_SHAPES = addShapedGetters(globalThis.Blob, ['size', 'type'], [() => new globalThis.Blob([]), () => new globalThis.File([], 'f')]);
// An AbortSignal's state, as the platform keeps it: a signal a library was handed says whether to stop.
addShapedGetters(globalThis.AbortSignal, ['aborted', 'reason'], [() => new globalThis.AbortController().signal]);
// A ReadableStream's, for its brand: Node's `locked` reads the state object the stream keeps under a symbol
// key, and that object's `reader`, so the state object is held to the platform's shape too.
const STREAM_SHAPES = platformShapes([() => new globalThis.ReadableStream()], true);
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
const IS_KEY_OBJECT = typeof NODE_TYPES?.isKeyObject === 'function' ? NODE_TYPES.isKeyObject : null;
export { isProxyValue };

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
    for (const { proto, get, shapes, guard } of getters) {
      const reached = chainReaches(value, proto);
      if (reached === null) return UNREADABLE;
      if (!reached) continue;
      // A type whose getters read state kept on the value: only a value the platform made is read.
      if (shapes !== undefined && !platformShaped(value, shapes)) return UNREADABLE;
      // A getter that reaches other members through a prototype: only while they are the platform's.
      if (guard !== undefined && !guard(value)) return UNREADABLE;
      try {
        return apply(get, value, []);
      } catch {
        // Not a value of that built-in type.
      }
    }
  }
  // An entry of a fetch `Headers` (by case-insensitive name), of a `URLSearchParams` or `FormData` (its
  // first value), or of a `Map` (by a string key).
  for (const [proto, get] of [[HEADERS_PROTO, HEADERS_GET], [PARAMS_PROTO, PARAMS_GET], [FORM_PROTO, FORM_GET], [Map.prototype, MAP_GET]]) {
    if (get === null) continue;
    const reached = chainReaches(value, proto);
    if (reached === null) return UNREADABLE;
    if (!reached) continue;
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
      if (!spendNode(budget)) return undefined;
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
  if (isArrayLike(value)) return eachListItem(value, budget, (item) => fn(item));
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
    if (budget !== undefined && !spendNode(budget)) return UNREADABLE;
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
  // A proxy is never a list to a check, whatever it stands for: it is an object whose keys are unknown.
  if (isProxyValue(value)) return false;
  return Array.isArray(value) || ArrayBuffer.isView(value) || (hasOwn(value, 'callee') && !hasTagGetter(value) && Object.prototype.toString.call(value) === '[object Arguments]');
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
  // An array's length is always its own data property; read it as one where no proxy answers for it.
  const n = Array.isArray(value) && !isProxyValue(value) ? value.length : read(value, 'length');
  return typeof n === 'number' && n > 0 ? Math.floor(n) : 0;
}

const TYPED_LENGTH = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get
  ?? function () { return this.byteLength; };

/**
 * Request-engine match types compare one value as text (see `leafText`): an object reaching one never
 * matches, so a check never runs an application object's `toString`. `deep_key` is the structural
 * exception and walks the object like `deniedKeys`. Text of any length is compared, at the cost of what
 * the comparison reads: a string compared for equality with the rule's values pays for as many characters
 * as the longest of them (a longer string differs at once), any other comparison for the whole text.
 */
function engineLeaf(match) {
  const { type, value } = match;
  if (type === 'regex') return regexLeaf(value);
  if (type === 'deep_key') {
    const paths = [match.key.split('.')];
    const leaf = (v, budget) => (v !== null && typeof v === 'object' ? hasDeniedKey(v, paths, budget) : false);
    leaf.anywhere = (v, budget) => deniedAnywhere(v, paths, budget, false);
    leaf.keys = keySpec(paths, false);
    leaf.objectsOnly = true;
    return leaf;
  }
  // `isset` reads no text: a string answers at once.
  const compared = EQUALITY_MATCH_TYPES.has(type) ? operandChars(value) : type === 'isset' ? 0 : null;
  const leaf = (v, budget) => {
    if (compared !== null && typeof v === 'string') {
      if (!spendChars(budget, Math.min(v.length, compared))) return undefined;
      return matchValue(type, v, value, match);
    }
    const text = leafText(v, budget);
    if (typeof text !== 'string') return text;
    // A URL is read only with its scheme: text without a colon has no hostname, and the platform's parser
    // would take microseconds to throw on each of the millions of numbers a body holds.
    if (type === 'hostname' && !text.includes(':')) return false;
    return matchValue(type, text, value, match);
  };
  leaf.listAsText = true;
  return leaf;
}

// The most characters of a string a Map or Set reads to hash it: a longer string's hash is taken from its
// length, so a lookup reads only up to here before comparing with entries of that length.
const HASHED_CHARS = 16384;

// Match types that compare a value with the rule's values for equality, and read no more of it than they
// compare: a string longer than every one of them differs at its length.
const EQUALITY_MATCH_TYPES = new Set(['equals', 'equals_strict', 'in_array', 'not_in_array']);

/** The most characters an equality with `value` (one value or a list) compares. */
function operandChars(value) {
  let most = 0;
  for (const one of Array.isArray(value) ? value : [value]) most = Math.max(most, String(one).length);
  return most;
}

/** An array or binary data, which a target that converts its argument reads as text. */
function mayReadAsText(v) {
  return v !== null && typeof v === 'object' && (Array.isArray(v) || ArrayBuffer.isView(v)) && !isProxyValue(v);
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

const TEXT_DECODER = new TextDecoder();
const ARRAY_BUFFER_LENGTH = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const VIEW_LENGTH = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;
const DATA_VIEW_LENGTH = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get;

/** The byte length of binary data, read through the platform's getters; null for anything else. */
function binaryLength(v) {
  try {
    if (ArrayBuffer.isView(v)) return Reflect.apply(v instanceof DataView ? DATA_VIEW_LENGTH : VIEW_LENGTH, v, []);
    // Most values are not binary: ask before the getter, whose throw on any other object is costly. A
    // proxy is never binary data to a check (its prototype is not asked).
    if (v === null || typeof v !== 'object' || isProxyValue(v) || !(v instanceof ArrayBuffer)) return null;
    return Reflect.apply(ARRAY_BUFFER_LENGTH, v, []);
  } catch {
    return null;
  }
}

// Lists inside a list are read to this depth; one deeper stopped at a bound.
const MAX_LIST_TEXT_DEPTH = 32;

/**
 * A list as `String()` writes it: items joined with commas, a list inside written the same way (so
 * `[['../a']]` reads as `../a`), null and undefined as nothing, any other object as `[object Object]`, and
 * a list already being written (a cycle) as nothing. Each item costs a node and the text it writes its
 * characters, paid as it is written, so a list of many references to one long string stops at the budget
 * before its text is built. Inconclusive at a bound.
 */
function listText(list, budget, limit = Infinity) {
  const open = new Set();
  // Characters written so far, outermost list included: past `limit` (a prefix leaf's length) nothing more
  // is read, and the text written so far is what the leaf compares.
  let written = 0;
  const write = (v, depth) => {
    if (depth > MAX_LIST_TEXT_DEPTH) return limited(budget);
    if (open.has(v)) return '';
    const length = lengthOfList(v);
    open.add(v);
    const parts = [];
    const plain = !isProxyValue(v);
    for (let k = 0; k < length; k++) {
      // Each item a node, as a list walk reads it; the text written costs by its size below.
      if (!spendNode(budget)) return undefined;
      const item = plain ? readItem(v, k) : read(v, k);
      if (item === UNREADABLE) return undefined;
      let part;
      if (item === null || item === undefined) part = '';
      else if (isScalar(item)) part = String(item);
      else if (Array.isArray(item) && !isProxyValue(item)) {
        // A list inside paid for its own items as it wrote them: only the comma here.
        part = write(item, depth + 1);
        if (part === undefined) return undefined;
        if (!spendChars(budget, 1)) return undefined;
        written += 1;
        parts.push(part);
        if (written > limit) break;
        continue;
      } else if (typeof item === 'object' && !isProxyValue(item)) part = '[object Object]';
      else return undefined;
      if (!spendChars(budget, Math.min(part.length, limit) + 1)) return undefined;
      written += part.length + 1;
      parts.push(part);
      if (written > limit) break;
    }
    open.delete(v);
    return parts.join(',');
  };
  return write(list, 0);
}

/** A list's text (see `listText`), written once in an evaluation: the leaves that read it again share it. */
function listTextOf(list, budget) {
  if (budget === null || typeof budget !== 'object') return listText(list, budget);
  const kept = budget.listTexts?.get(list);
  if (kept !== undefined) return kept;
  const text = listText(list, budget);
  if (typeof text === 'string') (budget.listTexts ??= new WeakMap()).set(list, text);
  return text;
}

/**
 * What a text leaf (a regex, a match type) reads a value as, paid for by its characters: a scalar as its
 * string; an array of scalars as `String()` joins it, and binary data (a Buffer, typed array, DataView or
 * ArrayBuffer) as UTF-8 text, the string a target that converts its argument sees (a query parser gives an
 * array for a repeated key, a body parser a Buffer). False for anything else, which never matches (no
 * application `toString` runs); undefined where the budget ran out (stopped at a bound) or binary data
 * cannot be read. No length is a bound by itself: what stops a leaf is text past what the budget reads.
 */
function leafText(v, budget) {
  if (typeof v === 'string') return spendText(budget, v) ? v : undefined;
  if (isScalar(v)) return String(v);
  if (v === null || typeof v !== 'object' || isProxyValue(v)) return false;
  // A list pays for its text as it is written, once in an evaluation however many leaves read it.
  if (Array.isArray(v)) return listTextOf(v, budget);
  if (!ArrayBuffer.isView(v) && Object.prototype.toString.call(v) !== '[object ArrayBuffer]') return false;
  const length = binaryLength(v);
  if (typeof length !== 'number') return undefined;
  const kept = keptBinaryText(budget, v);
  if (kept !== undefined) return kept;
  // Decoded text is at most one character per byte: paid for before it is made.
  if (!spendChars(budget, length)) return undefined;
  try {
    return keepBinaryText(budget, v, TEXT_DECODER.decode(v));
  } catch {
    return undefined;
  }
}

/**
 * The text binary data was decoded to earlier in the evaluation, paid for then: every leaf that reads the
 * same data as text reads it free. Nothing runs between the leaves of an evaluation to change it.
 */
function keptBinaryText(budget, v) {
  return budget !== null && typeof budget === 'object' && budget.binaryTexts !== undefined ? budget.binaryTexts.get(v) : undefined;
}
function keepBinaryText(budget, v, text) {
  if (budget !== null && typeof budget === 'object') (budget.binaryTexts ??= new WeakMap()).set(v, text);
  return text;
}

/**
 * The start of what `leafText` reads a value as, at least `n` characters of it where it has them, paid for
 * by what is read: a string's first `n` characters, a list written out only as far as `n`, binary data's
 * first bytes decoded. For a leaf that compares a prefix: the value's length costs nothing.
 */
function leafPrefix(v, budget, n) {
  if (typeof v === 'string') return spendChars(budget, Math.min(v.length, n)) ? v : undefined;
  if (isScalar(v)) return String(v);
  if (v === null || typeof v !== 'object' || isProxyValue(v)) return false;
  if (Array.isArray(v)) {
    const kept = budget !== null && typeof budget === 'object' ? budget.listTexts?.get(v) : undefined;
    return kept !== undefined ? kept : listText(v, budget, n);
  }
  if (!ArrayBuffer.isView(v) && Object.prototype.toString.call(v) !== '[object ArrayBuffer]') return false;
  const length = binaryLength(v);
  if (typeof length !== 'number') return undefined;
  // A character of UTF-8 takes at most three bytes for each code unit it gives, and whether a sequence is
  // whole is known within three bytes after it starts: the first 3n + 4 bytes decode the first n
  // characters as the whole does.
  const bytes = Math.min(length, 3 * n + 4);
  if (!spendChars(budget, bytes)) return undefined;
  try {
    const view = ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, bytes) : new Uint8Array(v, 0, bytes);
    return TEXT_DECODER.decode(view);
  } catch {
    return undefined;
  }
}

/**
 * Compiled once per rule. `g` and `y` are dropped: one instance serves every call, and either would carry
 * `lastIndex` over. The pattern is in the linear-time subset (checked when the rule is read), so it reads
 * the whole value in time proportional to its length, and costs by it.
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
    const bytes = bytesOf(v);
    if (bytes === null || offset + width > bytes.length) return undefined;
    let n = 0;
    for (let i = 0; i < width; i++) n += bytes[offset + (little ? i : width - 1 - i)] * 2 ** (8 * i);
    return n;
  };
}

/**
 * Whether a string nests deeper than `max`: each opening character outside a quoted string goes one level
 * down, each closing one comes back up (never above the top). A string runs from a quote character to the
 * same character, and the escape character inside it takes the next character as text. One pass over the
 * text (read as `leafText` reads it), stopping at the first level past `max`. A string is read up to the
 * regex text limit; past it without having gone deeper, or where the budget runs out first, it stops at a
 * bound.
 */
function textDepthLeaf({ open, close, max, quotes = '"', escape = '\\' }) {
  // Character codes to their role: 1 opens, 2 closes, 3 quotes.
  const role = new Map();
  for (const c of open) role.set(c.charCodeAt(0), 1);
  for (const c of close) role.set(c.charCodeAt(0), 2);
  for (const c of quotes) role.set(c.charCodeAt(0), 3);
  const esc = escape === '' ? -1 : escape.charCodeAt(0);
  const leaf = (v, budget) => {
    // Text written from a list or binary data is paid for as it is written; a string as it is scanned, a
    // block of TEXT_CHARS_PER_STEP characters at a time, so the scan pays only up to the first level too deep.
    let paid = 0;
    if (typeof v !== 'string') {
      const text = leafText(v, budget);
      if (typeof text !== 'string') return text;
      v = text;
      paid = Infinity;
    } else if (textPaid(budget, v)) paid = Infinity;
    const length = v.length;
    let depth = 0;
    let quote = -1;
    for (let i = 0; i < length; i++) {
      // An escape steps over a character, so `i` may skip any one.
      if (i >= paid) {
        const to = Math.min(length, i + TEXT_CHARS_PER_STEP);
        if (!spendChars(budget, to - paid)) return undefined;
        paid = to;
      }
      const c = v.charCodeAt(i);
      if (quote !== -1) {
        if (c === esc) i++;
        else if (c === quote) quote = -1;
        continue;
      }
      const r = role.get(c);
      if (r === 1) {
        if (++depth > max) return true;
      } else if (r === 2) {
        if (depth > 0) depth--;
      } else if (r === 3) {
        quote = c;
      }
    }
    if (paid !== Infinity) paidInFull(budget, v);
    return false;
  };
  // At `**`, a text leaf reads each item of a list rather than the list joined as text.
  leaf.listAsText = true;
  return leaf;
}

/** More than `max` matches of a pattern in a value's text (see `leafText`), counted without overlap. */
function countMatchesLeaf({ pattern, max }) {
  // Counted without reading what a group captured: compiled to run on text of any length a body holds.
  const compiled = probeRegExp(pattern, { test: true });
  if (compiled === null) return () => undefined;
  const regex = new RegExp(compiled.source, `${compiled.flags.replace(/[gy]/g, '')}g`);
  const leaf = (v, budget) => {
    const text = leafText(v, budget);
    if (typeof text !== 'string') return text;
    v = text;
    regex.lastIndex = 0;
    let n = 0;
    for (let m = regex.exec(v); m !== null; m = regex.exec(v)) {
      // Each match takes at least a character the text already paid for: a step buys 256 of them, as it
      // buys 256 characters, so a pattern found in every record of a benign body costs by the body's size.
      if (++n > max) return true;
      if ((n & 255) === 0 && !spend(budget)) return undefined;
      // An empty match moves on by one, so the count ends.
      if (m[0] === '') regex.lastIndex++;
    }
    return false;
  };
  // At `**`, a text leaf reads each item of a list rather than the list joined as text.
  leaf.listAsText = true;
  return leaf;
}

function regexLeaf(pattern) {
  // Compiled to run on text of any length a body holds: the leaf asks only whether it matches.
  const compiled = probeRegExp(pattern, { test: true });
  if (compiled === null) return () => undefined;
  const regex = new RegExp(compiled.source, compiled.flags.replace(/[gy]/g, ''));
  const leaf = (v, budget) => {
    const text = leafText(v, budget);
    if (typeof text !== 'string') return text;
    return regex.test(text);
  };
  leaf.listAsText = true;
  // The leaves of a shared walk that test text read it in one scan (see `SharedWalk.matchAll`).
  leaf.regex = regex;
  return leaf;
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
      // names, or holds one of its strings of 8 characters or more (a URL built around a query parameter).
      // Names and numbers match whole values only. Lazy: the inputs are read when a check first asks, once
      // per request. A coordinate that could not be read leaves a check that found nothing inconclusive.
      // With no `where`, or one that reads only the input, the answer for a value depends on the request's
      // inputs alone: kept per request (one inputs object each), for the calls that pass the same value.
      const memoised = where === null || itemOnly;
      const answers = new WeakMap();
      const search = (v, text, inputs, budget, ctx) => {
        let unknown = !inputs.complete;
        // Nothing found, and not every input read: stopped at a bound where an input was left out for one.
        const unsure = () => (inputs.limited === true ? limited(budget) : undefined);
        // Whether a request input that reached the value counts: true, false, or undefined when unknown.
        const counts = (input) => (where === null ? true : where({ ...ctx, item: input }, budget));
        if (itemOnly) {
          const found = passingOf(inputs, ctx, budget);
          if (found === null) return undefined;
          if (found.unknown) unknown = true;
          if (found.whole.has(text)) return true;
          if (typeof v === 'number') return unknown ? unsure() : false;
          for (const input of found.strings) {
            if (input.length > text.length || input.length >= MIN_FROM_REQUEST_LENGTH) continue;
            // Each string is looked for through the whole value.
            if (!spendText(budget, text)) return undefined;
            if (text.includes(input)) return true;
          }
          const inside = findInside(text, found.strings, budget, () => true);
          if (inside !== false) return inside;
          return unknown ? unsure() : false;
        }
        if (inputs.exact.has(text)) {
          const hit = counts(text);
          if (hit === true) return true;
          if (hit !== false) unknown = true;
        }
        if (typeof v === 'string' && where !== null) {
          // With `where`, shorter request strings (`x;id`, `../x`) are looked for inside the value too: only
          // those that pass `where` count, which keeps an ordinary short value from matching.
          for (const input of inputs.exact) {
            if (input.length < MIN_FROM_REQUEST_WHERE_LENGTH || input.length >= MIN_FROM_REQUEST_LENGTH || input === text) continue;
            // Each string is looked for through the whole value.
            if (!spendText(budget, text)) return undefined;
            if (!text.includes(input)) continue;
            const hit = counts(input);
            if (hit === true) return true;
            if (hit !== false) unknown = true;
          }
        }
        if (typeof v === 'string') {
          const inside = findInside(text, inputs.contained, budget, (input) => {
            const hit = counts(input);
            if (hit !== true && hit !== false) unknown = true;
            return hit;
          });
          if (inside !== false) return inside;
        }
        return unknown ? unsure() : false;
      };
      return (v, budget, ctx) => {
        if (typeof v !== 'string' && typeof v !== 'number') return false;
        const text = String(v);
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
      const leaf = (v) => tests.some((t) => t(v));
      leaf.objectsOnly = true;
      return leaf;
    }
    case 'constructorName': {
      const names = new Set(Array.isArray(value) ? value : [value]);
      const leaf = (v) => {
        const name = constructorNameOf(v);
        return name !== null && names.has(name);
      };
      leaf.objectsOnly = true;
      return leaf;
    }
    case 'count': {
      const where = hasOwn(check, 'where') ? compileNode(check.where, phase, uses) : null;
      const leaf = (v, budget, ctx) => {
        // Every element counts: a list by its length, an object by its keys, without reading them.
        if (where === null && v !== null && typeof v === 'object' && !isProxyValue(v) && collectionOf(v) === null) {
          if (isArrayLike(v)) return lengthOfList(v) > value;
          const n = keyCount(v, budget, value);
          return n === undefined ? undefined : n > value;
        }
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
      leaf.objectsOnly = true;
      return leaf;
    }

    case 'maxLength': {
      const leaf = (v) => {
        const n = lengthOf(v);
        if (n === undefined) return undefined;
        return n !== null && n > value;
      };
      leaf.scalarsFalse = true;
      return leaf;
    }
    case 'maxDepth':
      return wholeValue((v, budget) => depthExceeds(v, value, budget), 'depth', value);
    case 'callDepth':
      // More calls of this function running than `value`, this one included.
      return (v, budget) => {
        const context = budget?.context;
        if (!context || typeof context.callDepth !== 'function') return undefined;
        const depth = context.callDepth(value + 1, budget);
        return typeof depth === 'number' ? depth > value : undefined;
      };
    case 'calledFrom': {
      // The function that called the probed one is one of these, in the same package.
      const names = new Set(Array.isArray(value) ? value : [value]);
      return (v, budget) => {
        const context = budget?.context;
        if (!context || typeof context.calledFrom !== 'function') return undefined;
        return context.calledFrom(names, budget);
      };
    }
    case 'maxNodes':
      return wholeValue((v, budget) => totalExceeds(v, value, budget, () => 1), 'nodes', value);
    case 'maxBytes':
      return wholeValue((v, budget) => totalExceeds(v, value, budget, valueBytes), 'bytes', value);
    case 'maxKeys': {
      const leaf = (v, budget) => {
        if (v === null || typeof v !== 'object') return false;
        if (isArrayLike(v)) return lengthOfList(v) > value;
        if (!isProxyValue(v)) {
          const n = keyCount(v, budget, value);
          return n === undefined ? undefined : n > value;
        }
        let count = 0;
        const done = eachOwnKey(v, budget, () => ++count > value);
        return done === undefined ? undefined : done;
      };
      leaf.objectsOnly = true;
      return leaf;
    }
    case 'deniedKeys': {
      const paths = value.map((k) => k.split('.'));
      const leaf = (v, budget) => hasDeniedKey(v, paths, budget);
      leaf.anywhere = (v, budget) => deniedAnywhere(v, paths, budget, true);
      leaf.keys = keySpec(paths, true);
      return leaf;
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
    case 'textDepth':
      return textDepthLeaf(value);
    case 'marked':
      return markedLeaf(check, uses);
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
  // The canonical reading of a NO_PROXY list: fixed when the list is, else built for the last list seen.
  const constant = !hasOwn(check, 'ref') || operand.fromEnv === true;
  let fixed = type === 'noProxy' && constant ? fixedNoProxyMatcher(operand()) : null;
  let fixedFor;
  const listed = type === 'in' && !hasOwn(check, 'ref') ? new Set(value) : null;
  const listedChars = listed !== null ? operandChars(value) : 0;
  const hosts = type === 'hostIn' && !hasOwn(check, 'ref') ? hostList(value) : null;
  const leaf = (v, budget, ctx) => {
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
        // An array or binary data the target may compare as its text: whether it does is not known here.
        if (type === 'equals' && mayReadAsText(v)) return undefined;
        // Two strings differ at their length, or are compared character by character.
        if (typeof v === 'string' && typeof o === 'string' && v.length === o.length && !spendChars(budget, v.length)) return undefined;
        return type === 'equals' ? v === o : v !== o;
      case 'lessThan':
      case 'lessThanOrEqual':
      case 'greaterThan':
      case 'greaterThanOrEqual': {
        // Against the time, an ISO-8601 date or date-time is its time in milliseconds.
        // A string is read as a number or a date, at most to its end.
        if (typeof v === 'string' && !spendText(budget, v)) return undefined;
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
      case 'startsWith': {
        if (typeof o !== 'string' || o === '') return undefined;
        // Only as many characters as the prefix has are read, and paid for: a value of any length.
        const text = leafPrefix(v, budget, o.length);
        if (typeof text !== 'string') return text;
        return text.startsWith(o);
      }
      case 'within': {
        if (typeof v !== 'string') return false;
        if (typeof o !== 'string' || o === '') return undefined;
        // The path is read to its end for dot segments.
        if (!spendText(budget, v)) return undefined;
        // A path with `.` or `..` segments is not resolved yet: where it ends up is not known here.
        if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(v)) return undefined;
        // `v` is `o` or a path under it, with either separator; a trailing separator on `o` changes nothing.
        const base = o.length > 1 ? o.replace(/[\\/]+$/, '') : o;
        if (v === base || base === '/' && v.startsWith('/')) return true;
        return v.startsWith(`${base}/`) || v.startsWith(`${base}\\`);
      }
      case 'in': {
        // A string is looked up by its hash, which reads at most HASHED_CHARS of it, and compared with the
        // listed strings of its length only.
        // A string the hash reads in full is read once in an evaluation however many leaves look it up.
        if (listed !== null) {
          if (typeof v === 'string' && !(v.length <= HASHED_CHARS ? spendText(budget, v) : spendChars(budget, Math.min(v.length, HASHED_CHARS + listedChars)))) return undefined;
          return listed.has(v);
        }
        let unknown = false;
        const found = anyInList(o, budget, (item) => {
          if (typeof v === 'string' && typeof item === 'string' && item.length === v.length && !spendChars(budget, v.length)) {
            unknown = true;
            return true;
          }
          return item === v;
        });
        return unknown ? undefined : found;
      }
      case 'noProxy': {
        if (typeof v !== 'string') return false;
        if (!spendText(budget, v)) return undefined;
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
        // A host, origin or URL is read to its end.
        if (typeof v === 'string' && !spendText(budget, v)) return undefined;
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
        // A key is read to its end when it is looked up.
        if (typeof v === 'string' && !spendText(budget, v)) return undefined;
        if (o === null || (typeof o !== 'object' && typeof o !== 'function')) return undefined;
        // A proxy's keys are unknown: its traps are never asked.
        if (isProxyValue(o)) return undefined;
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
  if (type === 'startsWith') leaf.listAsText = true;
  if (type === 'within' || type === 'noProxy') leaf.stringsOnly = true;
  return leaf;
}

/**
 * Whether `fn` holds for an element of the list `o`, read as the walk reads arrays: own data only, one unit
 * of budget per element, at most `maxListItems` of them. Undefined when `o` is not a list or the walk could
 * not finish.
 */
function anyInList(o, budget, fn) {
  if (!Array.isArray(o) || isProxyValue(o)) return undefined;
  const length = lengthOfList(o);
  if (length > CHECK_LIMITS.maxListItems) return limited(budget);
  for (let k = 0; k < length; k++) {
    if (!spend(budget)) return undefined;
    const item = read(o, k, budget);
    if (item === UNREADABLE) return undefined;
    if (fn(item)) return true;
  }
  return false;
}

// Request strings of 8 characters or more looked for inside a value, indexed by a hash of their first 8
// characters: the value is read once, whatever the number of strings, and a string is compared only where
// its start is found, so neither a long value nor many long strings make the search quadratic.
const ANCHOR_BASE = 0x01000193;
const ANCHOR_SHIFT = Array.from({ length: MIN_FROM_REQUEST_LENGTH }).reduce((p) => Math.imul(p, ANCHOR_BASE), 1);
const anchorIndexes = new WeakMap();
// The characters of a request string compared before the rest of it.
const NEEDLE_HEAD = 64;
// The most request strings a value up to MAX_FROM_REQUEST_TEXT is searched for one by one; with more, it is
// read once through the index, so many strings never make a value cost more than its length and the
// comparisons where a string's start is found.
const FEW_NEEDLES = 8;

function anchorHash(text, start) {
  let h = 0;
  for (let k = 0; k < MIN_FROM_REQUEST_LENGTH; k++) h = (Math.imul(h, ANCHOR_BASE) + text.charCodeAt(start + k)) | 0;
  return h;
}

/** The strings of `needles` at least 8 characters long, by the hash of their first 8; made once per list. */
function anchorIndex(needles) {
  let index = anchorIndexes.get(needles);
  if (index !== undefined) return index;
  index = new Map();
  for (const needle of needles) {
    if (needle.length < MIN_FROM_REQUEST_LENGTH) continue;
    const h = anchorHash(needle, 0);
    // Each string with its head: compared first, so a string that differs early costs only its head.
    const entry = { needle, head: needle.slice(0, NEEDLE_HEAD) };
    const list = index.get(h);
    if (list === undefined) index.set(h, [entry]);
    else list.push(entry);
  }
  anchorIndexes.set(needles, index);
  return index;
}

/**
 * Whether one of `needles` (those of 8 characters or more, and shorter than `text`) sits inside `text` and
 * `test` holds for it: true, false, or undefined where the budget ran out. A value up to
 * `MAX_FROM_REQUEST_TEXT`, against a few strings, is searched for each, each search paying for the value's
 * characters; otherwise the value is read once through the index, paying for its characters once, and each
 * comparison where a string's start is found pays for the characters it compares.
 */
function findInside(text, needles, budget, test) {
  if (text.length <= MIN_FROM_REQUEST_LENGTH) return false;
  if (text.length <= MAX_FROM_REQUEST_TEXT && needles.length <= FEW_NEEDLES) {
    // A short value: each string searched for in turn, a search costing by the length looked in.
    for (const needle of needles) {
      if (needle.length < MIN_FROM_REQUEST_LENGTH || needle.length >= text.length) continue;
      if (!spendText(budget, text)) return undefined;
      if (text.includes(needle) && test(needle) === true) return true;
    }
    return false;
  }
  const index = anchorIndex(needles);
  if (index.size === 0) return false;
  if (!spendText(budget, text)) return undefined;
  let tried = null;
  let h = anchorHash(text, 0);
  for (let i = 0; ; i++) {
    const list = index.get(h);
    if (list !== undefined) {
      for (const { needle, head } of list) {
        if (needle.length >= text.length || i + needle.length > text.length || tried?.has(needle)) continue;
        // Compared as slices, one block comparison each (startsWith compares character by character): the
        // head, then the rest where the head is there. Each pays for the characters it compares.
        if (!spendText(budget, head)) return undefined;
        if (text.slice(i, i + head.length) !== head) continue;
        if (needle.length > head.length) {
          if (!spendChars(budget, needle.length - head.length)) return undefined;
          if (text.slice(i, i + needle.length) !== needle) continue;
        }
        (tried ??= new Set()).add(needle);
        if (test(needle) === true) return true;
      }
    }
    if (i + MIN_FROM_REQUEST_LENGTH >= text.length) return false;
    h = (Math.imul(h, ANCHOR_BASE) + text.charCodeAt(i + MIN_FROM_REQUEST_LENGTH) - Math.imul(text.charCodeAt(i), ANCHOR_SHIFT)) | 0;
  }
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
/** The object a state leaf keeps state on: `this` for `instance`, the argument for `arg:<n>`. */
function scopeOwner(scope, ctx) {
  if (scope === 'instance') return ctx.self;
  const m = SCOPE_ARG.exec(scope);
  const n = Number(m[1]);
  return ctx.args == null || n >= ctx.args.length ? undefined : ctx.args[n];
}
const storeScope = (scope) => (scope === 'request' ? 'request' : 'instance');

/**
 * How many own enumerable string keys `v` has (what `Object.keys` lists), counted up to `upTo`, a step of
 * budget each; undefined where the budget ran out or `v` is a proxy. Not an object: none.
 */
function ownKeyCount(v, upTo, budget) {
  if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return 0;
  if (isProxyValue(v)) return undefined;
  let n = 0;
  const done = eachOwnKey(v, budget, () => ++n >= upTo);
  return done === undefined ? undefined : n;
}

/** The store a state leaf keeps its state in for this call, or null where there is none. */
function stateStore(scope, ctx, context) {
  try {
    const store = context && typeof context.store === 'function' ? context.store(storeScope(scope), scope === 'request' ? undefined : scopeOwner(scope, ctx)) : null;
    return store ?? null;
  } catch {
    return null;
  }
}

function stateLeaf(check, phase, uses) {
  const { type, value, key, scope } = check;
  if (scope === 'request') uses.request = true;
  else uses.instance = true;
  const keys = check.sum === 'keys';
  if (type === 'mark') uses.marks.add(key);
  const operand = hasOwn(check, 'ref') ? compileRef(check.ref, phase, uses) : null;
  const factor = typeof check.factor === 'number' ? check.factor : 1;
  if (type === 'reset') {
    // Drops what the state leaves kept under `key` in this scope (a count, a sum, a kept value or the
    // marks), so the next one starts again: a parser's count per message, cleared where a message ends.
    // Decides nothing, and never makes a store where there is none.
    return (v, budget, ctx) => {
      const context = budget?.context;
      try {
        const store = context && typeof context.store === 'function' ? context.store(storeScope(scope), scope === 'request' ? undefined : scopeOwner(scope, ctx), false) : null;
        if (store) store.delete(key);
      } catch {
        // Keeping state never changes what the call does.
      }
      return false;
    };
  }
  return (v, budget, ctx) => {
    const store = stateStore(scope, ctx, budget?.context);
    // No request around this call, or no object to keep state on: nothing is counted. A mark decides
    // nothing, so it does not hold either way.
    if (store === null) return type === 'mark' ? false : undefined;
    if (type === 'mark') {
      if (v === undefined || v === null) return false;
      const paid = spend(budget);
      later(budget, () => {
        const marks = marksIn(store, key);
        if (!paid) {
          marks.incomplete = true;
          marks.capped = true;
        } else addMark(marks, v, budget);
      });
      return false;
    }
    if (!store.has(key) && store.size >= MAX_STATE_KEYS) return limited(budget);
    if (type === 'remember') {
      // Scalars only: a kept object would live as long as the request, and compares by identity anyway.
      if (isListScalar(v)) store.set(key, v);
      else store.delete(key);
      return false;
    }
    // A string's UTF-8 bytes are counted as its text is read.
    if (type === 'bytes' && typeof v === 'string' && !spendText(budget, v)) return undefined;
    const before = typeof store.get(key) === 'number' ? store.get(key) : 0;
    let limit = value;
    if (operand !== null) {
      const n = numberOf(operand(ctx, budget));
      limit = n === null ? null : n * factor;
    }
    // A sum only grows: a negative number from the call does not take back what was counted. Keys are
    // counted only as far as the limit: one past it decides.
    let add;
    if (type === 'calls') add = 1;
    else if (type === 'bytes') add = byteSize(v);
    else if (keys) {
      add = ownKeyCount(v, typeof limit === 'number' && limit >= before ? Math.floor(limit - before) + 1 : Infinity, budget);
      if (add === undefined) return undefined;
    } else add = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
    const now = before + add;
    store.set(key, now);
    if (limit === null) return undefined;
    return limit === undefined ? false : now > limit;
  };
}

// The platform's URL parser, taken when this module loads. A plain read, not a conditional: build-time file
// tracers evaluate top-level expressions, and some fail on a conditional they cannot decide.
const PlatformURL = globalThis.URL;

/** A view and the path read in what it gives (`jwtHeader.alg`), or why it is not one. */
function parseView(view) {
  if (typeof view !== 'string' || view.length > 512) return `view is one of ${Object.keys(VIEWS).join(', ')}, then a path`;
  const [name, ...path] = view.split('.');
  if (!hasOwn(VIEWS, name)) return `view is one of ${Object.keys(VIEWS).join(', ')}, then a path`;
  if (path.length > CHECK_LIMITS.maxPathSegments) return `path is longer than ${CHECK_LIMITS.maxPathSegments} segments`;
  if (path.some((s) => s === '' || s === '*' || s === '**' || s.length > CHECK_LIMITS.maxSegmentLength)) return 'a view path names properties: no empty segment, * or **';
  return { name, path };
}

const UTF8 = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;

// The platform's getters of a view's place in its buffer (typed arrays, then DataView), and of a buffer's
// length, taken when this module loads. Each throws on anything but a real value of its type.
const VIEW_PLACES = [Object.getPrototypeOf(Uint8Array.prototype), typeof DataView === 'function' ? DataView.prototype : null]
  .map((proto) => ['buffer', 'byteOffset', 'byteLength'].map((key) => ownOf(proto, key, 'get')))
  .filter((getters) => getters.every((get) => get !== null));
const BUFFER_LENGTHS = [typeof ArrayBuffer === 'function' ? ArrayBuffer : null, typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer : null]
  .map((ctor) => ownOf(ctor?.prototype ?? null, 'byteLength', 'get'))
  .filter((get) => get !== null);

/**
 * The bytes of binary data (a Buffer, typed array, DataView, ArrayBuffer or SharedArrayBuffer), or null.
 * Only a real value of those types counts, as the platform's own getters say, and they alone are read: a
 * look-alike with a `length` or a `byteLength` getter is not binary data, and none of its code runs.
 */
function bytesOf(v) {
  if (v === null || typeof v !== 'object' || isProxyValue(v)) return null;
  for (const [buffer, byteOffset, byteLength] of VIEW_PLACES) {
    try {
      return new Uint8Array(Reflect.apply(buffer, v, []), Reflect.apply(byteOffset, v, []), Reflect.apply(byteLength, v, []));
    } catch {
      // Not this kind of view, or its buffer is gone.
    }
  }
  for (const byteLength of BUFFER_LENGTHS) {
    try {
      Reflect.apply(byteLength, v, []);
    } catch {
      continue;
    }
    try {
      return new Uint8Array(v);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * A string, or binary data as UTF-8 text, as `String(buffer)` gives it, of any length. A string is given as
 * it is, read by nothing here: what reads it pays for it. Binary data is paid for by its bytes before it is
 * decoded, and is unreadable where the budget runs out (it stops at a bound). Another value is not text
 * (undefined); one with a `byteLength` accessor on its chain that is not binary data is unknown.
 */
function textOf(v, budget) {
  if (typeof v === 'string') return v;
  const bytes = bytesOf(v);
  // Not binary data, but made to look like it: what the function takes it for is not known.
  if (bytes === null) return isObjectLike(v) && !isProxyValue(v) && mayBeBinary(v) ? UNREADABLE : undefined;
  const kept = keptBinaryText(budget, v);
  if (kept !== undefined) return kept;
  if (UTF8 === null || !spendChars(budget, bytes.length)) return UNREADABLE;
  return keepBinaryText(budget, v, UTF8.decode(bytes));
}

const BASE64_DIGITS = (() => {
  const digits = new Int8Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 64; i++) digits[alphabet.charCodeAt(i)] = i;
  digits[43] = digits[45] = 62; // + and -
  digits[47] = digits[95] = 63; // / and _
  return digits;
})();

/**
 * Base64 or base64url text as Node's decoder reads it: characters outside both alphabets are skipped, and
 * the first `=` ends the data. Bytes as a latin1 string.
 */
function base64Text(text) {
  const out = [];
  let bits = 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 61) break;
    const d = c < 128 ? BASE64_DIGITS[c] : -1;
    if (d < 0) continue;
    bits = (bits << 6) | d;
    n += 6;
    if (n >= 8) {
      n -= 8;
      out.push((bits >> n) & 0xff);
    }
  }
  return latin1(out);
}

// Most character codes one `String.fromCharCode` call takes: well under any engine's argument limit.
const CHARS_PER_CALL = 8192;
const FROM_CHAR_CODE = String.fromCharCode;

/**
 * Bytes as a string of the same character codes, as Node's `latin1` (`binary`) encoding gives them. Not
 * `TextDecoder('latin1')`, which is windows-1252 and reads 0x80-0x9F as other characters.
 */
function latin1(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += CHARS_PER_CALL) text += Reflect.apply(FROM_CHAR_CODE, null, bytes.slice(i, i + CHARS_PER_CALL));
  return text;
}

/**
 * What a leaf may read a value as, in place of the value: `urlPath`, the path the platform's URL parser
 * gives a request target (`/a/../b%2F?q` is `/b%2F`; dot segments resolved, backslashes as slashes,
 * nothing decoded; an absolute-form target by its own URL; `*` as `/*`). Not a string: undefined. A target
 * of any length is read, paid for by its characters; one the parser refuses is unreadable.
 */
const VIEWS = {
  // A string, or binary data read as UTF-8 text.
  text: (v, budget) => textOf(v, budget),
  // The header of a JWS or JWT (text before the first "."), base64url-decoded as Node decodes it and
  // parsed as JSON: a plain object, or undefined. A token string of any length, paid for up to its first ".".
  jwtHeader(v, budget) {
    let text;
    if (typeof v === 'string') {
      const end = v.indexOf('.');
      if (!spendChars(budget, end === -1 ? v.length : end + 1)) return UNREADABLE;
      text = v;
    } else text = textOf(v, budget);
    if (typeof text !== 'string') return text === UNREADABLE ? UNREADABLE : undefined;
    const dot = text.indexOf('.');
    let header;
    try {
      header = JSON.parse(base64Text(dot === -1 ? text : text.slice(0, dot)));
    } catch {
      return undefined;
    }
    return header !== null && typeof header === 'object' && !Array.isArray(header) ? header : undefined;
  },
  urlPath(v, budget) {
    if (typeof v !== 'string') return undefined;
    if (typeof PlatformURL !== 'function') return UNREADABLE;
    if (!spendText(budget, v)) return UNREADABLE;
    if (v === '*') return '/*';
    try {
      if (v[0] === '/') {
        const q = v.indexOf('?');
        return new PlatformURL(`http://localhost${q === -1 ? v : v.slice(0, q)}`).pathname;
      }
      return new PlatformURL(v).pathname;
    } catch {
      return UNREADABLE;
    }
  },
};

/** Most values one `mark` key keeps, per request or per object; past it a `marked` that finds none is unknown. */
export const MAX_MARKS = 4096;
const MARKS = Symbol('marks');

/**
 * What a `mark` key keeps: objects by identity (held weakly), and scalars by value. `incomplete` once a
 * value that should have been kept was not: then a value not found may still have been marked. `capped`
 * where one was left out for a bound (the count, a long string, the keys or the budget), not because a
 * mark leaf could not read its value: a miss then stops at a bound.
 */
function newMarks() {
  return { [MARKS]: true, objects: new WeakSet(), scalars: new Set(), digests: new Set(), count: 0, incomplete: false, capped: false };
}
const isMarks = (m) => m !== null && typeof m === 'object' && m[MARKS] === true;

/**
 * The marks kept under `key`, made where there are none. Past `MAX_STATE_KEYS` keys a new key still gets
 * its set, incomplete and closed to values (its count at `MAX_MARKS`): a miss there is unknown, and it
 * holds nothing. Such keys are only those the rules mark under, so they stay few.
 */
function marksIn(store, key) {
  const kept = store.get(key);
  if (isMarks(kept)) return kept;
  const marks = newMarks();
  if (store.size >= MAX_STATE_KEYS) {
    marks.count = MAX_MARKS;
    marks.incomplete = true;
    marks.capped = true;
  }
  store.set(key, marks);
  return marks;
}

/**
 * Runs `keep` once the check being evaluated is done, where `compileCheck` collects such writes, else now:
 * what a `mark` leaf keeps, or records it could not keep.
 */
function later(budget, keep) {
  const pending = budget?.pending;
  if (Array.isArray(pending)) pending.push(keep);
  else keep();
}

/** Records that a `mark` leaf kept nothing this call (not run, or nothing it could read). */
function markSkipped({ key, scope }, ctx, context) {
  const store = stateStore(scope, ctx, context);
  if (store !== null) marksIn(store, key).incomplete = true;
}

/**
 * Keeps `v` in `marks`. A scalar is kept as `remember` keeps it (a short string, a finite number, a
 * boolean); a longer string by its digest, read and paid for in full: a set may outlive the request on a
 * long-lived object, and must not hold large strings there. Anything else is not kept, and the set is
 * incomplete.
 */
function addMark(marks, v, budget) {
  const object = isObjectLike(v);
  if (typeof v === 'string' && v.length > CHECK_LIMITS.maxStringValue) {
    if (!spendText(budget, v)) {
      marks.incomplete = true;
      marks.capped = true;
      return;
    }
    const digest = digestOf(v);
    if (marks.digests.has(digest)) return;
    if (marks.count >= MAX_MARKS) {
      marks.incomplete = true;
      marks.capped = true;
      return;
    }
    marks.count++;
    marks.digests.add(digest);
    return;
  }
  if (!object && !isListScalar(v)) {
    marks.incomplete = true;
    return;
  }
  if (object ? marks.objects.has(v) : marks.scalars.has(v)) return;
  if (marks.count >= MAX_MARKS) {
    marks.incomplete = true;
    marks.capped = true;
    return;
  }
  marks.count++;
  if (object) marks.objects.add(v);
  else marks.scalars.add(v);
}

/**
 * `marked`: whether a `mark` leaf kept the value under `key`, by identity for an object. Nothing kept is a
 * definite no only where a rule that marks under `key` is applied to a probe; otherwise, and outside a
 * request, it is unknown. Where a value was not kept (past `MAX_MARKS`, out of budget, or a mark leaf that
 * did not run), a value not found is unknown.
 */
function markedLeaf({ key, scope }, uses) {
  if (scope === 'request') uses.request = true;
  else uses.instance = true;
  return (v, budget, ctx) => {
    const context = budget?.context;
    if (!context || typeof context.marks !== 'function') return undefined;
    let marks;
    try {
      marks = context.marks(storeScope(scope), scope === 'request' ? undefined : scopeOwner(scope, ctx), key);
    } catch {
      return undefined;
    }
    if (marks === UNRESOLVED) return undefined;
    if (!spend(budget)) return undefined;
    if (!isMarks(marks)) return false;
    if (typeof v === 'string' && v.length > CHECK_LIMITS.maxStringValue) {
      if (!spendText(budget, v)) return undefined;
      if (marks.digests.has(digestOf(v))) return true;
    } else if (v !== undefined && v !== null && (isObjectLike(v) ? marks.objects.has(v) : marks.scalars.has(v))) return true;
    if (!marks.incomplete) return false;
    return marks.capped ? limited(budget) : undefined;
  };
}

/**
 * A long string's digest: its length and two independent 32-bit hashes of its characters, so a mark keeps
 * a few dozen bytes for it whatever its length. A set keyed by long strings themselves would also compare
 * every kept string of the same length on each lookup, as the platform hashes a long string by its length.
 */
function digestOf(text) {
  let a = 0x811c9dc5;
  let b = 0x2545f491;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0xcc9e2d51);
    b = (b << 15) | (b >>> 17);
  }
  return `${text.length}:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}`;
}

/**
 * `lookup`: the leaf applied to the entry of the collection at `lookup` whose key is the value read at
 * `on`: a `Map` entry by a string or number key, or an own data property by its string form. A collection
 * that cannot be read leaves the leaf inconclusive; a missing entry reads as `undefined`.
 */
function lookupLeaf(lookup, leaf, phase) {
  const target = parseTarget(lookup, true);
  if (target.source === 'return') phase.exit = true;
  else if (target.source !== 'item' && target.source !== 'this') phase.entry = true;
  return (v, budget, ctx) => {
    if (!spend(budget)) return undefined;
    const table = readPath(rootOf(target, ctx), target.path, budget);
    if (table === UNREADABLE_VALUE) return undefined;
    const entry = entryOf(table, v, budget);
    if (entry === UNREADABLE) return undefined;
    return leaf(entry, budget, ctx);
  };
}

/**
 * The entry of `table` under `key`, or UNREADABLE. Walking the table's prototype chain can reach a proxy
 * there, whose trap may throw: that leaves this leaf unknown, not the whole check failed.
 */
function entryOf(table, key, budget) {
  if (table === null || typeof table !== 'object') return undefined;
  if (isProxyValue(table)) return UNREADABLE;
  if (typeof key !== 'string' && typeof key !== 'number') return undefined;
  let isMap;
  try {
    isMap = MAP_GET !== null && Reflect.apply(inChain, Map.prototype, [table]);
  } catch {
    return UNREADABLE;
  }
  if (isMap) {
    try {
      return Reflect.apply(MAP_GET, table, [key]);
    } catch {
      // Not a Map: an object below.
    }
  }
  return read(table, String(key), budget);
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
  if (v === null || typeof v !== 'object' || isProxyValue(v) || Array.isArray(v)) return 0;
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
/** A brand test through a getter that reads state kept on the value: only on a value the platform made. */
function shapedBrand(ctor, key, shapes) {
  const get = ownOf(typeof ctor === 'function' ? ctor.prototype : null, key, 'get');
  return get === null ? () => false : (v) => brandable(v) && platformShaped(v, shapes) && tryApply(get, v, []);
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
  // `method`, not `url`: the url getter serializes a URL through its prototype.
  Request: getterBrand(globalThis.Request, 'method'),
  Response: getterBrand(globalThis.Response, 'status'),
  Headers: methodBrand(globalThis.Headers, 'has', ['a']),
  URL: getterBrand(globalThis.URL, 'href'),
  URLSearchParams: methodBrand(globalThis.URLSearchParams, 'has', ['a']),
  FormData: methodBrand(globalThis.FormData, 'has', ['a']),
  Blob: shapedBrand(globalThis.Blob, 'size', BLOB_SHAPES),
  ReadableStream: shapedBrand(globalThis.ReadableStream, 'locked', STREAM_SHAPES),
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
  // A proxy's length is unknown: neither its traps nor a getter it reaches are run.
  if (isProxyValue(v)) return undefined;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return lengthOfList(v);
  // An ArrayBuffer's by the platform's own getter, never one the value or its prototype carries.
  return binaryLength(v);
}

/**
 * Whether a structure nests deeper than `limit` containers. Stops as soon as it knows. Each container is
 * counted once, so a cycle or a shared child never reads as depth. A proxy is a container at its depth, but
 * what it holds is not read: what is under it could nest any deeper, so the answer is true where what was
 * read is deeper than `limit` anyway, and inconclusive otherwise.
 */
function depthExceeds(root, limit, budget) {
  if (root === null || typeof root !== 'object') return false;
  let unknown = false;
  const seen = new Set([root]);
  // Values and their depths side by side: no pair to build for each value.
  const stack = [root];
  const depths = [1];
  const push = (child, depth) => {
    if (child === null || typeof child !== 'object' || !firstVisit(seen, child)) return;
    stack.push(child);
    depths.push(depth);
  };
  const listed = (done) => {
    if (done !== undefined) return true;
    if (budget.left < 0) return false;
    unknown = true;
    return true;
  };
  while (stack.length > 0) {
    const node = stack.pop();
    const depth = depths.pop();
    if (depth > limit) return true;
    if (isProxyValue(node)) {
      unknown = true;
      continue;
    }
    if (isArrayLike(node)) {
      if (ArrayBuffer.isView(node)) continue;
      if (!listed(eachListItem(node, budget, (item) => (push(item, depth + 1), false)))) return undefined;
      continue;
    }
    if (!listed(eachOwnKey(node, budget, (key) => (push(read(node, key), depth + 1), false)))) return undefined;
  }
  return unknown ? undefined : false;
}

/** What a value adds to a total in bytes: a string's UTF-8 bytes, a binary value's bytes, else 8. */
function valueBytes(v, key, budget, room, texts) {
  let own = 8;
  if (typeof v === 'string') {
    // A string has at least as many UTF-8 bytes as it has characters: one longer than the room left is
    // past the total unread. Otherwise its bytes are counted, as text is read, once for a long string
    // however many references reach it.
    if (v.length > room) return Infinity;
    const kept = v.length >= MEMO_TEXT ? texts.get(v) : NOT_KEPT;
    if (kept !== NOT_KEPT) return kept + (typeof key === 'string' ? byteSize(key) : 0);
    if (!spendText(budget, v)) return undefined;
    own = byteSize(v);
    if (v.length >= MEMO_TEXT) texts.set(v, own);
  } else if (v !== null && typeof v === 'object') own = byteSize(v);
  return own + (typeof key === 'string' ? byteSize(key) : 0);
}

/**
 * Whether the values in a whole tree, each counted once with `measure` (and its key, where it has one),
 * add up to more than `limit`. Every value read is charged to the budget, so a tree past it is
 * inconclusive, never passed. What cannot be read (a value behind a getter, a proxy's contents, a list
 * that cannot be listed) could hold any amount: the walk goes on past it, and the answer is true where
 * what was read is past `limit` anyway, and inconclusive otherwise. The answer does not depend on the order
 * the values are read in, so a walk shared with other leaves (see `walkWhole`) gives the same one.
 */
function totalExceeds(root, limit, budget, measure) {
  let total = 0;
  let unknown = false;
  const seen = new Set();
  const texts = textAnswers();
  // Values and their keys side by side: no pair to build for each value. Each value was paid for as it was
  // read; the one the walk starts from is paid for here.
  const stack = [root];
  const keys = [undefined];
  if (!spendNode(budget)) return undefined;
  const listed = (done) => {
    if (done !== undefined) return true;
    if (budget.left < 0) return false;
    unknown = true;
    return true;
  };
  while (stack.length > 0) {
    const node = stack.pop();
    const key = keys.pop();
    if (node === UNREADABLE) {
      unknown = true;
      continue;
    }
    const size = measure(node, key, budget, limit - total, texts);
    if (size === undefined) return undefined;
    total += size;
    if (total > limit) return true;
    if (node === null || typeof node !== 'object' || !firstVisit(seen, node)) continue;
    if (isProxyValue(node)) {
      unknown = true;
      continue;
    }
    if (IS_VIEW(node) || mayBeBinary(node)) continue;
    const collection = collectionOf(node);
    if (collection !== null) {
      const done = eachEntry(collection, budget, (k, child) => {
        stack.push(child);
        keys.push(typeof k === 'string' ? k : undefined);
        return false;
      });
      if (!listed(done)) return undefined;
      continue;
    }
    if (isArrayLike(node)) {
      if (!listed(eachListItem(node, budget, (item) => (stack.push(item), keys.push(undefined), false)))) return undefined;
      continue;
    }
    if (!listed(eachOwnKey(node, budget, (k) => (stack.push(readItem(node, k)), keys.push(k), false)))) return undefined;
  }
  return unknown ? undefined : false;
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
    if (!spendText(budget, v)) return undefined;
    return pathsInSegments(segmentsOf(v), paths);
  }
  if (v === null || typeof v !== 'object') return false;
  // Binary data's own keys are its byte indices: none is a key a rule names, unless it names an index.
  // Listing them would only spend the budget on an upload, and stop a block rule at its bound.
  if (isBinaryWithoutNamedKeys(v, paths)) return false;
  // A list is also read as a path of its strings, in the same pass as its keys.
  return walkKeys(v, paths, budget, Array.isArray(v));
}

/** A list read as a path: its strings as segments, anything else as a segment no path holds. */
function listSegments(list) {
  const segments = [];
  const length = lengthOfList(list);
  for (let k = 0; k < length; k++) {
    const item = read(list, k);
    segments.push(typeof item === 'string' && item.length <= CHECK_LIMITS.maxSegmentLength ? item : '\u0000');
  }
  return segments;
}

/**
 * `**` with deniedKeys: what reading it at `root` and at every value under it finds, in one pass that
 * reads each container once. The keys of every object and the values of every collection; with `values`,
 * each string read as a path and each list read as a path of its strings, as deniedKeys reads them.
 */
function deniedAnywhere(root, paths, budget, values) {
  if (root === null || typeof root !== 'object') return values ? hasDeniedKey(root, paths, budget) : false;
  const firsts = new Set(paths.map((path) => path[0]));
  const namesIndex = paths.some((path) => /^\d+$/.test(path[0]));
  // A string holds a path only where it holds the path's first segment: most never get further.
  // A long string reached again (through another reference) is answered as it was the first time.
  let texts = null;
  const pathIn = (text) => {
    if (text.length < MEMO_TEXT) return pathInText(text);
    texts ??= textAnswers();
    const kept = texts.get(text);
    if (kept !== NOT_KEPT) return kept;
    const answer = pathInText(text);
    texts.set(text, answer);
    return answer;
  };
  const pathInText = (text) => {
    if (!spendText(budget, text)) return undefined;
    // A few first segments are looked for in the text before it is split; with more, it is split at once,
    // so the work stays a few readings of the text whatever the number of keys.
    if (firsts.size <= FIRSTS_SEARCHED && ![...firsts].some((first) => text.includes(first))) return false;
    return pathsInSegments(segmentsOf(text), paths);
  };
  const seen = new Set([root]);
  const nodes = [root];
  let unknown = false;
  const push = (child) => {
    if (child === UNREADABLE) {
      unknown = true;
      return false;
    }
    if (typeof child === 'string') return values ? pathIn(child) : false;
    // A container costs nothing more to walk: it was paid for as the value it is.
    if (child === null || typeof child !== 'object' || !firstVisit(seen, child)) return false;
    if (!namesIndex && binaryLength(child) !== null && !isProxyValue(child)) return false;
    nodes.push(child);
    return false;
  };
  let hit = false;
  let stopped = false;
  // True to stop: where a child holds a path, or where reading it stopped at a bound.
  const take = (child) => {
    const held = push(child);
    if (held === true) hit = true;
    else if (held !== false) stopped = true;
    return held !== false;
  };
  // The value the walk starts from is a node too; every other is paid for as it is read.
  if (!spendNode(budget)) return undefined;
  for (let next = 0; next < nodes.length; next++) {
    const node = nodes[next];
    nodes[next] = undefined;
    if (isProxyValue(node)) {
      unknown = true;
      continue;
    }
    let found;
    const collection = collectionOf(node);
    if (collection !== null) {
      found = eachEntry(collection, budget, (key, child) => take(child));
    } else if (Array.isArray(node)) {
      // A list is a path of its strings only where one of them is a path's first segment.
      let startsPath = false;
      found = eachListItem(node, budget, (item) => {
        if (values && typeof item === 'string' && firsts.has(item)) startsPath = true;
        return take(item);
      });
      if (found === false && startsPath) {
        const segments = listSegments(node);
        found = paths.some((path) => runIn(segments, path));
      }
    } else {
      found = eachOwnKey(node, budget, (key) => {
        const child = readItem(node, key);
        if (keyMayStart(key, firsts) && paths.some((path) => keyStarts(key, child, path, budget))) return (hit = true);
        return take(child);
      });
    }
    if (hit) return true;
    if (stopped || found === undefined) return undefined;
    if (found === true) return true;
  }
  return unknown ? undefined : false;
}

/** Whether `path` appears as a consecutive run in `segments`. */
// Most first segments a string is searched for before it is split (see `deniedAnywhere`), and most paths
// run one by one through a string's segments (see `pathsInSegments`).
const FIRSTS_SEARCHED = 4;
const pathIndexes = new WeakMap();

/**
 * Whether one of `paths` runs in `segments`: one pass over the segments, where each segment that starts a
 * path is followed up, so the work grows with the segments, not with the segments times the paths.
 */
function pathsInSegments(segments, paths) {
  // A few paths are run one by one; more through an index of their first segments, made once per list.
  if (paths.length <= FIRSTS_SEARCHED) return paths.some((path) => runIn(segments, path));
  let byFirst = pathIndexes.get(paths);
  if (byFirst === undefined) {
    byFirst = new Map();
    for (const path of paths) {
      const list = byFirst.get(path[0]);
      if (list === undefined) byFirst.set(path[0], [path]);
      else list.push(path);
    }
    pathIndexes.set(paths, byFirst);
  }
  for (let i = 0; i < segments.length; i++) {
    const starting = byFirst.get(segments[i]);
    if (starting === undefined) continue;
    for (const path of starting) {
      if (i + path.length > segments.length) continue;
      let j = 1;
      while (j < path.length && segments[i + j] === path[j]) j++;
      if (j === path.length) return true;
    }
  }
  return false;
}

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
/** Binary data, where no path starts with an index: its own keys can hold none of `paths`. */
function isBinaryWithoutNamedKeys(v, paths) {
  return binaryLength(v) !== null && !isProxyValue(v) && !paths.some((path) => /^\d+$/.test(path[0]));
}

const KEY_SEPARATORS = /[.[\]'"]/;

/** Whether `key` can start one of the paths: it names a first segment, or is itself a path to split. */
function keyMayStart(key, firsts) {
  return firsts.has(key) || KEY_SEPARATORS.test(key);
}

function walkKeys(root, paths, budget, rootIsPath = false) {
  const firsts = new Set(paths.map((path) => path[0]));
  // Binary data's keys are byte indices, which only a path starting with an index can name.
  const namesIndex = paths.some((path) => /^\d+$/.test(path[0]));
  const seen = new Set([root]);
  const nodes = [root];
  // A proxy under the root holds keys that are unknown: a key found elsewhere still decides.
  let unknown = false;
  for (let next = 0; next < nodes.length; next++) {
    const node = nodes[next];
    nodes[next] = undefined;
    const children = [];
    let found = false;
    if (isProxyValue(node)) {
      unknown = true;
      continue;
    }
    if (Array.isArray(node)) {
      // Only an object item can hold a key: the rest are passed over. The list the walk starts from is a path
      // too where one of its strings is a path's first segment, which most lists never hold.
      const asPath = rootIsPath && node === root;
      let startsPath = false;
      const listed = eachListItem(node, budget, (item) => {
        if (item !== null && typeof item === 'object') children.push(item);
        else if (asPath && typeof item === 'string' && firsts.has(item)) startsPath = true;
        return false;
      });
      if (listed === undefined) return undefined;
      if (startsPath) {
        const segments = listSegments(node);
        if (paths.some((path) => runIn(segments, path))) return true;
      }
    } else {
      const done = eachOwnKey(node, budget, (key) => {
        const child = readItem(node, key);
        if (keyMayStart(key, firsts) && paths.some((path) => keyStarts(key, child, path, budget))) return (found = true);
        if (child !== null && typeof child === 'object') children.push(child);
        return false;
      });
      if (found) return true;
      if (done === undefined) return undefined;
    }
    for (const child of children) {
      if (child === null || typeof child !== 'object' || !firstVisit(seen, child)) continue;
      if (!namesIndex && binaryLength(child) !== null && !isProxyValue(child)) continue;
      nodes.push(child);
    }
  }
  return unknown ? undefined : false;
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
