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
// A path segment `*` stands for every element of an array (or every own value of an object, or of a `Map`,
// `Set`, `Headers`, `URLSearchParams` or `FormData`), and the leaf is a violation when any of them is.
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
import { isProxyValue } from './core.js';

export const CHECK_TYPES = PROBE_CONTRACT.check_types;

const TYPEOF_VALUES = new Set(PROBE_CONTRACT.typeof_values);
// Leaves with a second operand.
const OPERAND_TYPES = new Set(['equals', 'notEquals']);
/** The shortest request string that counts as having reached a longer value inside it. */
export const MIN_FROM_REQUEST_LENGTH = 8;
/** Most keys a state leaf keeps per request or per `this`. */
export const MAX_STATE_KEYS = 64;
/** What a variable that is not resolved reads as: a check that needs it is inconclusive. */
export const UNRESOLVED = Symbol('unresolved');
const NUMERIC_TYPES = new Set(['maxLength', 'maxDepth', 'maxKeys']);
const VALUELESS_TYPES = new Set(['absent', 'present', 'falsy', 'truthy']);
// Whole-request match types have no meaning on a function argument.
const UNUSABLE_MATCH_TYPES = new Set(PROBE_CONTRACT.unusable_match_types);

/**
 * `budget`: what one evaluation of a check may read, values and characters (see NODES_PER_STEP and
 * TEXT_CHARS_PER_STEP); past it the check stops at a bound (inconclusive). Its leaves share it, and text is
 * paid for once however many leaves read it (see `spendText`). Text has no length limit of its own: a leaf
 * reads a string of any length, and the evaluation pays for the characters.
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
    for (const entry of list) {
      const problem = checkProblem(entry, phase, depth + 1, count);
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
  const marked = markPhase(target, phase);
  if (marked) return marked;
  if (hasOwn(check, 'match')) {
    if (hasOwn(check, 'type') || hasOwn(check, 'value')) return 'a leaf has either type/value or match, not both';
    return matchProblem(check.match);
  }
  return leafProblem(check.type, check.value);
}

/** Records which phase a target reads; why it cannot, when it mixes arguments with the return value. */
function markPhase(target, phase) {
  if (target.source === 'return') phase.exit = true;
  else phase.entry = true;
  return phase.entry && phase.exit ? 'a check cannot read both the arguments and the return value' : null;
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
  if (VALUELESS_TYPES.has(type)) return value === undefined ? null : `${type} takes no value`;
  if (type === 'regex') {
    const why = probePatternProblem(value);
    return why === null ? null : `regex value ${why}`;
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
    return isListScalar(value) ? null : `${type} needs a scalar value`;
  }
  return null;
}

function isListScalar(value) {
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
    || (typeof value === 'string' && value.length <= CHECK_LIMITS.maxStringValue);
}

function parseTarget(on) {
  if (typeof on !== 'string' || on.length > 512) return 'on must name arg:<n>, args, this or return';
  const m = TARGET.exec(on);
  if (!m) return `on "${on.slice(0, 64)}" must name arg:<n>, args, this or return`;
  const source = m[1] !== undefined ? 'arg' : on.startsWith('args') ? 'args' : on.startsWith('this') ? 'this' : 'return';
  const path = m[2] === undefined ? [] : m[2].split('.');
  if (path.length > CHECK_LIMITS.maxPathSegments) return `path is longer than ${CHECK_LIMITS.maxPathSegments} segments`;
  if (path.some((s) => s === '' || s.length > CHECK_LIMITS.maxSegmentLength)) return 'path has an empty or oversized segment';
  if (path.includes('**')) return 'a path cannot hold ** in this version';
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
  const target = parseTarget(check.on);
  if (target.source === 'return') phase.exit = true;
  else phase.entry = true;
  let leaf = hasOwn(check, 'match') ? engineLeaf(check.match) : nativeLeaf(check, phase, uses);
  leaf = memoised(leaf);
  const { path } = target;
  return (ctx, budget) => anyAt(rootOf(target, ctx), path, 0, leaf, budget, ctx);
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
    if (memo === undefined) memos.set(budget, (memo = { objects: new WeakMap(), texts: new TextStore(), walks: new WeakMap() }));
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
  for (const key of ['anywhere', 'listAsText']) if (key in leaf) run[key] = leaf[key];
  return run;
}

/** The value a target starts from. */
function rootOf({ source, index }, ctx) {
  // `args` is the hook's own array, or the function's `arguments` read before its body runs: indexes are
  // plain data on both, so they are read directly rather than through a property descriptor.
  if (source === 'arg') return ctx.args == null || index >= ctx.args.length ? undefined : ctx.args[index];
  if (source === 'args') return ctx.args;
  if (source === 'this') return ctx.self;
  return ctx.ret;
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
// them three times over (a check that counts a list's items and walks on reads them twice), whatever the
// other leaves of the check read. What reaches the bound is a structure no body a server accepts parses
// to: tens of millions of values, or one value reached through many references to it.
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
 * Takes the characters of `text`, read in full; false, as `spend`, where there are not that many left. A
 * long string (MEMO_TEXT characters or more) is paid for once in an evaluation however many leaves read it.
 */
function spendText(budget, text) {
  if (budget === null || typeof budget !== 'object' || text.length < MEMO_TEXT) return spendChars(budget, text.length);
  const paid = (budget.paidTexts ??= new TextStore());
  if (paid.get(text) === true) return true;
  if (!spendChars(budget, text.length)) return false;
  paid.set(text, true);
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
  return budget !== null && typeof budget === 'object' && budget.limited === true;
}

/** Walk `path` from `value`; `*` fans out. True when the leaf flags any value reached. */
function anyAt(value, path, i, leaf, budget, ctx) {
  // A value behind an accessor this file cannot read is unknown, never absent or empty.
  if (value === UNREADABLE) return undefined;
  if (i === path.length) return leaf(value, budget, ctx);
  const segment = path[i];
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

/** Objects with at least this many keys have their key list kept, for the probe hit or the evaluation. */
const KEPT_KEY_LIST = 4096;

/**
 * Calls `fn` with each own enumerable string key, a node of budget each (the key and the value under it),
 * stopping when `fn` returns true. True if it did, false once every key was seen, undefined if the budget
 * ran out first.
 *
 * Listing an object's keys costs as many nodes as it has keys, whatever the budget left (`for…in` lists
 * them all before its first step too). A large object's list is therefore made once and kept, for the
 * rules checked at the same probe hit (`budget.context.keyLists()`) or, without one, the evaluation: no
 * application code runs while they are checked, so the list is the object's. It is never kept from one
 * call to the next: the application can add a key in between.
 */
function eachOwnKey(value, budget, fn) {
  // A proxy's keys are unknown: its `ownKeys` trap is never asked.
  if (isProxyValue(value)) return undefined;
  try {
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
      if (!spendNode(budget)) return undefined;
      const entry = step.value;
      if (keyed ? fn(entry[0], entry[1]) : fn(undefined, entry)) return true;
    }
  } catch {
    return undefined;
  }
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
    return (v, budget) => (v !== null && typeof v === 'object' ? hasDeniedKey(v, paths, budget) : false);
  }
  const compared = EQUALITY_MATCH_TYPES.has(type) ? operandChars(value) : null;
  return (v, budget) => {
    if (compared !== null && typeof v === 'string') {
      if (!spendChars(budget, Math.min(v.length, compared))) return undefined;
      return matchValue(type, v, value, match);
    }
    const text = leafText(v, budget);
    if (typeof text !== 'string') return text;
    return matchValue(type, text, value, match);
  };
}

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
function listText(list, budget) {
  const open = new Set();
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
        parts.push(part);
        continue;
      } else if (typeof item === 'object' && !isProxyValue(item)) part = '[object Object]';
      else return undefined;
      if (!spendChars(budget, part.length + 1)) return undefined;
      parts.push(part);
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
 * Compiled once per rule. `g` and `y` are dropped: one instance serves every call, and either would carry
 * `lastIndex` over. The pattern is in the linear-time subset (checked when the rule is read), so it reads
 * the whole value in time proportional to its length, and costs by it.
 */
function regexLeaf(pattern) {
  // Compiled to run on text of any length a body holds: the leaf asks only whether it matches.
  const compiled = probeRegExp(pattern, { test: true });
  if (compiled === null) return () => undefined;
  const regex = new RegExp(compiled.source, compiled.flags.replace(/[gy]/g, ''));
  return (v, budget) => {
    const text = leafText(v, budget);
    if (typeof text !== 'string') return text;
    return regex.test(text);
  };
}

function nativeLeaf(check, phase, uses) {
  const { type, value } = check;
  if (OPERAND_TYPES.has(type)) return operandLeaf(check, phase, uses);
  switch (type) {
    case 'maxLength':
      return (v) => {
        const n = lengthOf(v);
        if (n === undefined) return undefined;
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
    case 'regex':
      return regexLeaf(value);
    default:
      return () => false;
  }
}

/** A leaf with a second operand. */
function operandLeaf(check) {
  const { type, value } = check;
  return (v) => {
    switch (type) {
      case 'equals':
      case 'notEquals':
        // An array or binary data the target may compare as its text: whether it does is not known here.
        if (type === 'equals' && mayReadAsText(v)) return undefined;
        return type === 'equals' ? v === value : v !== value;
      default:
        return false;
    }
  };
}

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

const isObjectLike = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');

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
 * counted once, so a cycle or a shared child never reads as depth.
 */
function depthExceeds(root, limit, budget) {
  if (root === null || typeof root !== 'object') return false;
  const seen = new Set([root]);
  // Values and their depths side by side: no pair to build for each value.
  const stack = [root];
  const depths = [1];
  const push = (child, depth) => {
    if (child === null || typeof child !== 'object' || !firstVisit(seen, child)) return;
    stack.push(child);
    depths.push(depth);
  };
  while (stack.length > 0) {
    const node = stack.pop();
    const depth = depths.pop();
    if (depth > limit) return true;
    if (isArrayLike(node)) {
      if (ArrayBuffer.isView(node)) continue;
      if (eachListItem(node, budget, (item) => (push(item, depth + 1), false)) === undefined) return undefined;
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
    if (!spendText(budget, v)) return undefined;
    const segments = segmentsOf(v);
    return paths.some((path) => runIn(segments, path));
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
