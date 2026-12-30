import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { runInThisContext } from 'node:vm';
import { transformProbes } from '../../src/probes/transform.js';
import { activateProbeRules, configureProbes, deactivateProbeRules, runInProbeRequest } from '../../src/protect/probes/runtime.js';
import { checkProblem, compileCheck } from '../../src/protect/probes/checks.js';
import { resetProbeGlobals } from './helpers.js';

// Every check type and match type, on the text a 10 MiB body holds, through the transformer and the runtime
// with a block rule: one, three or ten leaves per rule, on the value, under `**`, and on a field. Nothing a
// server accepts stops at a bound; a value that matches still blocks, wherever in the text the match is; and
// what no body parses to (tens of millions of values, more text than a body holds) still stops. The budget
// is the whole evaluation's: the leaves that read the same value share one walk of it, each value read once
// for all of them, so the number of leaves never brings a body to the bound, nor does the shape a body
// parses to, and the time a rule takes grows far slower than its number of leaves.
//
// The matrix takes minutes, so it runs only with PATCHSTACK_TEXT_MATRIX set: `1` for all of it, or one of its
// parts, `1/4` to `4/4`, which CI runs side by side. The two body shapes that take longest have a part each,
// every other shape is in the third, and everything else is in the fourth.
const SETTING = process.env.PATCHSTACK_TEXT_MATRIX ?? '';
if (!/^(?:|0|1|[1-4]\/4)$/.test(SETTING)) throw new Error(`PATCHSTACK_TEXT_MATRIX=${SETTING} names no part of the matrix: use 1, or 1/4 to 4/4`);
const inPart = (part: number) => SETTING === '1' || SETTING === `${part}/4`;
const shapePart = (shape: string) => (shape === 'deep nesting' ? 1 : shape === 'coordinate pairs' ? 2 : 3);

const MiB = 1024 * 1024;
const END = 'ZQXEND';

type Leaf = (on: string, i: number) => Record<string, unknown>;
interface Operator {
  name: string;
  leaf: Leaf;
  // The leaf that matches `hit` (the 10 MiB text with END after it, unless `hit` is given).
  match: Leaf;
  hit?: () => unknown;
  // The whole argument that matches, where it is not `hit` at the target.
  hitArg?: () => unknown;
  // Reads every string it meets: text behind many references stops it under `**` ('walk'), and at the
  // value too where a list is read as its text ('text').
  scans?: 'text' | 'walk';
  // Answers at the first value under `**` (the list itself holds), with no need to read on.
  early?: boolean;
  // Never holds on a probe: it reads a value as text, where the engine compares lists or keys.
  inert?: boolean;
  state?: boolean;
}

const plain = (type: string, value?: (i: number) => unknown, hit?: unknown) => ({
  leaf: (on: string, i: number) => ({ on, type, ...(value ? { value: value(i) } : {}) }),
  match: (on: string) => ({ on, type, ...(hit !== undefined ? { value: hit } : {}) }),
});
const match = (type: string, extra: (i: number) => Record<string, unknown>, hit: Record<string, unknown>) => ({
  leaf: (on: string, i: number) => ({ on, match: { type, ...extra(i) } }),
  match: (on: string) => ({ on, match: { type, ...hit } }),
});
// A leaf that holds on every value: it is the match, and its negation the benign leaf.
const negated = (leaf: Leaf): { leaf: Leaf; match: Leaf; early: true } => ({ leaf: (on, i) => ({ not: leaf(on, i) }), match: leaf, early: true });
const state = (type: string, value: number | undefined, hit: number | undefined) => ({
  leaf: (on: string, i: number) => ({ on, type, key: `k${i}`, scope: 'request', ...(value !== undefined ? { value } : {}) }),
  match: (on: string) => ({ on, type, key: 'hit', scope: 'request', ...(hit !== undefined ? { value: hit } : {}) }),
  state: true,
});

let text10: string;
const big = () => `${text10}.${END}`;
const jwt = (claims: object) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`;

const OPERATORS: Operator[] = [
  { name: 'maxLength', ...plain('maxLength', (i) => 20 * MiB + i, 1000) },
  { name: 'maxDepth', ...plain('maxDepth', (i) => 30 + i, 0), hit: () => ({ a: { b: 1 } }) },
  { name: 'maxKeys', ...plain('maxKeys', (i) => 20 * MiB + i, 2), hit: () => ({ a: 1, b: 2, c: 3 }) },
  { name: 'maxNodes', ...plain('maxNodes', (i) => 1_000_000 + i, 2), hit: () => [1, 2, 3, 4] },
  { name: 'maxBytes', ...plain('maxBytes', (i) => 64 * MiB + i, 1000) },
  { name: 'deniedKeys', ...plain('deniedKeys', (i) => [`k${i}q`], [END]), scans: 'walk' },
  // A type the leaf does not allow is the match.
  { name: 'typeof', ...plain('typeof', () => ['string', 'object'], 'number') },
  { name: 'absent', ...negated((on) => ({ not: { on, type: 'absent' } })) },
  { name: 'present', ...negated((on) => ({ on, type: 'present' })) },
  { name: 'falsy', ...negated((on) => ({ not: { on, type: 'falsy' } })) },
  { name: 'truthy', ...negated((on) => ({ on, type: 'truthy' })) },
  { name: 'equals', ...plain('equals', (i) => `nope${i}`, 'nope'), hit: () => 'nope' },
  { name: 'notEquals', ...negated((on, i) => ({ on, type: 'notEquals', value: `nope${i}` })) },
  { name: 'regex', ...plain('regex', (i) => `/qz${i}w/`, `/${END}/`), scans: 'text' },
  { name: 'countMatches', ...plain('countMatches', (i) => ({ pattern: `/qz${i}w/`, max: 0 }), { pattern: `/${END}/`, max: 0 }), scans: 'walk' },
  { name: 'lessThan', ...plain('lessThan', (i) => -1 - i, 5), hit: () => '3' },
  { name: 'lessThanOrEqual', ...plain('lessThanOrEqual', (i) => -1 - i, 5), hit: () => '3' },
  { name: 'greaterThan', ...plain('greaterThan', (i) => 1e12 + i, 5), hit: () => '30' },
  { name: 'greaterThanOrEqual', ...plain('greaterThanOrEqual', (i) => 1e12 + i, 5), hit: () => '30' },
  { name: 'startsWith', ...plain('startsWith', (i) => `pfx${i}:`, 'pfx:'), hit: () => `pfx:${text10}` },
  { name: 'within', ...plain('within', (i) => `/srv/app${i}`, '/srv/app'), hit: () => '/srv/app/uploads/a.png' },
  { name: 'in', ...plain('in', (i) => [`a${i}`, 'b'], ['a', 'b']), hit: () => 'a' },
  { name: 'hostIn', ...plain('hostIn', (i) => [`h${i}.example.com`], ['example.com']), hit: () => 'https://example.com/a' },
  {
    name: 'ownKeyOf',
    leaf: (on, i) => ({ on, type: 'ownKeyOf', ref: i % 2 ? 'arg:1' : 'arg:1.inner' }),
    match: (on) => ({ on, type: 'ownKeyOf', ref: 'arg:1' }),
    hit: () => 'known',
  },
  { name: 'brand', ...plain('brand', () => 'Promise', 'URL'), hit: () => new URL('https://example.com/') },
  { name: 'constructorName', ...plain('constructorName', (i) => `Thing${i}`, 'Date'), hit: () => new Date(0) },
  { name: 'count', ...plain('count', (i) => 20 * MiB + i, 2), hit: () => [1, 2, 3] },
  { name: 'calls', ...state('calls', 1_000_000, 0) },
  { name: 'total', ...state('total', 1e15, 1), hit: () => 5 },
  { name: 'bytes', ...state('bytes', 1e12, 1000) },
  { name: 'fromRequest', ...plain('fromRequest'), hit: () => `${text10} request-value-0042` },
  // What a changed Object.prototype supplies: a key found as data at the end of the prototype chain.
  { name: 'inherited', ...plain('inherited'), hitArg: () => Object.create(Object.assign(Object.create(null), { field: 'x' })) },
  { name: 'noProxy', ...plain('noProxy', (i) => `h${i}.internal,localhost`, 'localhost'), hit: () => 'http://localhost:8080/' },
  { name: 'match isset', ...negated((on) => ({ on, match: { type: 'isset' } })) },
  { name: 'match quotes', ...match('quotes', () => ({}), {}), hit: () => `${text10} it's` },
  { name: 'match is_numeric', ...match('is_numeric', () => ({}), {}), hit: () => '12345' },
  { name: 'match ctype_alnum', ...match('ctype_alnum', () => ({}), {}), hit: () => 'abc123' },
  { name: 'match ctype_digit', ...match('ctype_digit', () => ({}), {}), hit: () => '12345' },
  // Holds on text with nothing but letters, digits, spaces and `_-,`.
  { name: 'match ctype_special', ...match('ctype_special', () => ({}), {}), hit: () => 'plain words, only' },
  { name: 'match inline_xss', ...match('inline_xss', () => ({}), {}), hit: () => `${text10} a="b">` },
  { name: 'match inline_js_xss', ...match('inline_js_xss', () => ({}), {}), hit: () => `${text10} it's` },
  { name: 'match internal_host', ...match('internal_host', () => ({}), {}), hit: () => 'http://127.0.0.1/' },
  { name: 'match contains', ...match('contains', (i) => ({ value: `qz${i}w` }), { value: END }), scans: 'text' },
  { name: 'match stripos', ...match('stripos', (i) => ({ value: `qz${i}w` }), { value: END.toLowerCase() }), scans: 'text' },
  { name: 'match not_contains', ...negated((on, i) => ({ on, match: { type: 'not_contains', value: `qz${i}w` } })), scans: 'text' },
  { name: 'match hostname', ...match('hostname', (i) => ({ value: `h${i}.example.com` }), { value: 'example.com' }), hit: () => 'https://example.com/' },
  { name: 'match in_array', ...match('in_array', (i) => ({ value: [`a${i}`] }), { value: ['a'] }), hit: () => 'a' },
  { name: 'match not_in_array', ...negated((on, i) => ({ on, match: { type: 'not_in_array', value: [`a${i}`] } })) },
  { name: 'match array_in_array', ...match('array_in_array', (i) => ({ value: [`a${i}`] }), { value: ['a'] }), inert: true },
  { name: 'match equals', ...match('equals', (i) => ({ value: `nope${i}` }), { value: 'nope' }), hit: () => 'nope' },
  { name: 'match equals_strict', ...match('equals_strict', (i) => ({ value: `nope${i}` }), { value: 'nope' }), hit: () => 'nope' },
  { name: 'match less_than', ...match('less_than', (i) => ({ value: -1 - i }), { value: 5 }), hit: () => '3' },
  { name: 'match more_than', ...match('more_than', (i) => ({ value: 1e12 + i }), { value: 5 }), hit: () => '30' },
  { name: 'match regex', ...match('regex', (i) => ({ value: `/qz${i}w/` }), { value: `/${END}/` }), scans: 'text' },
  { name: 'match jwt_claim_equals', ...match('jwt_claim_equals', (i) => ({ claim: 'role', value: `r${i}` }), { claim: 'role', value: 'admin' }), hit: () => jwt({ role: 'admin' }) },
  { name: 'match deep_key', ...match('deep_key', (i) => ({ key: `k${i}q` }), { key: END }), hit: () => ({ [END]: 1 }) },
  {
    name: 'textDepth',
    leaf: (on, i) => ({ on, type: 'textDepth', value: { open: '[', close: ']', max: 64 + i } }),
    match: (on) => ({ on, type: 'textDepth', value: { open: '[', close: ']', max: 3 } }),
    hit: () => `${text10}[[[[x`,
    scans: 'text',
  },
  {
    name: 'view text',
    leaf: (on, i) => ({ on, view: 'text', type: 'regex', value: `/qz${i}w/` }),
    match: (on) => ({ on, view: 'text', type: 'regex', value: `/${END}/` }),
    scans: 'walk',
  },
  {
    name: 'view urlPath',
    leaf: (on, i) => ({ on, view: 'urlPath', type: 'startsWith', value: `/pfx${i}` }),
    match: (on) => ({ on, view: 'urlPath', type: 'startsWith', value: '/admin' }),
    hit: () => `/admin/${text10}`,
  },
  {
    name: 'view jwtHeader',
    leaf: (on, i) => ({ on, view: 'jwtHeader.alg', type: 'equals', value: `a${i}` }),
    match: (on) => ({ on, view: 'jwtHeader.alg', type: 'equals', value: 'none' }),
    hit: () => `${jwt({ role: 'admin' })}${text10}`,
  },
  // Keeps a long string by its digest: never holds, and reads the whole string.
  { name: 'mark', ...state('mark', undefined, undefined), inert: true },
  {
    name: 'match array_key_value',
    ...match('array_key_value', (i) => ({ key: `k${i}q`, match: { type: 'contains', value: 'x' } }), { key: 'a', match: { type: 'contains', value: 'x' } }),
    inert: true,
  },
];

// The shapes a 10 MiB body parses to. Text with no match for any leaf: words, digits and punctuation.
let INPUTS: Record<string, () => unknown>;
const PATHS = ['arg:0', 'arg:0.**', 'arg:0.field'] as const;
const LEAVES = [1, 3, 10] as const;
const at = (path: (typeof PATHS)[number], value: unknown) => (path === 'arg:0' ? value : path === 'arg:0.field' ? { field: value } : { field: value, meta: { kind: 'a note; see.' } });

let lib: any;
const call = (check: Record<string, unknown>, arg: unknown, request: object) => {
  activateProbeRules([{ id: 'r', probe: { package: 'text-budget', function: 'exports.parse' }, check, action: 'block', mode: 'block' }]);
  try {
    runInProbeRequest(request, () => lib.parse(arg, { known: 1, inner: {} }));
    return 'ran';
  } catch (error: any) {
    if (error?.code === 'PATCHSTACK_PROBE_BLOCKED') return 'blocked';
    throw error;
  }
};

// The shapes a 10 MiB JSON body parses to, as a server reads it back, with the most values a body holds.
function body(size: number, item: (i: number) => string, open = '{"a":[', close = ']}'): unknown {
  const parts: string[] = [];
  let length = open.length + close.length;
  for (let i = 0; length < size; i++) {
    const text = item(i);
    parts.push(text);
    length += text.length + 1;
  }
  return JSON.parse(open + parts.join(',') + close);
}
const nested = (depth: number) => '{"d":'.repeat(depth) + '0' + '}'.repeat(depth);
const SHAPES: Record<string, () => unknown> = {
  numbers: () => body(10 * MiB, (i) => String(i % 10)),
  'small objects': () => body(10 * MiB, (i) => `{"id":${i % 10}}`),
  'coordinate pairs': () => body(10 * MiB, (i) => `[${i % 10},${i % 7}]`, '{"type":"Feature","geometry":{"type":"LineString","coordinates":[', ']}}'),
  'deep nesting': () => body(10 * MiB, () => nested(30)),
  'wide object': () => body(10 * MiB, (i) => `"k${i}":${i % 10}`, '{', '}'),
};

// The request: a form of short fields and 2 MiB of text, none of it in the inputs above (they are words
// of another alphabet); `request-value-0042` is one of its fields.
let request: object;
const rule = (op: Operator, on: string, n: number) => {
  const leaves = Array.from({ length: n }, (_, i) => op.leaf(on, i));
  return n === 1 ? leaves[0] : { any: leaves };
};

describe.runIf(SETTING !== '' && SETTING !== '0')('text a body holds, under every check', () => {
  let events: any[];
  beforeAll(() => {
    const words = ['lorem ', 'ipsum, ', 'dolor ', 'sit. ', 'amet ', '42 ', 'tempor; ', 'magna\n', 'aliqua ', '-ut- '];
    const parts: string[] = [];
    let length = 0;
    for (let i = 0; length < 10 * MiB; i++) {
      const word = words[(i * 7 + (i >> 3)) % words.length];
      parts.push(word);
      length += word.length;
    }
    text10 = parts.join('').slice(0, 10 * MiB);
    const medium = Array.from({ length: 10_000 }, (_, i) => `${i} ${text10.slice(i * 500, i * 500 + 512)}`);
    const binary = Buffer.from(text10);
    const batch = Array.from({ length: 9 * 1024 }, (_, i) => ({ id: `entry #${i + 1}`, text: `${i} ${text10.slice(i * 1000, i * 1000 + 1024)}` }));
    INPUTS = {
      '1 MiB string': () => text10.slice(0, MiB),
      '5 MiB string': () => text10.slice(0, 5 * MiB),
      '10 MiB string': () => text10,
      '10k strings of 512': () => medium,
      '9 MiB batch': () => batch,
      '10 MiB of binary data': () => binary,
    };
    const form = Array.from({ length: 2048 }, (_, i) => `ÄÖÜ-${i.toString(36)}-${'ÿ'.repeat(1000)}`);
    const fields = { name: 'request-value-0042', page: 'page-two', form };
    request = { method: 'POST', path: '/', inputs: (c: string) => (c === 'body' ? [fields] : c === 'query' ? [{ page: 'page-two' }] : null) };
    resetProbeGlobals();
    const name = 'text-budget';
    const dir = `/app/node_modules/${name}`;
    const out = transformProbes('exports.parse = function parse(input, options) { return input; };', {
      file: `${dir}/index.js`, package: { name, version: '1.0.0', dir }, prelude: 'inline', trivialFunctions: true,
    })!;
    const mod = { exports: {} as any };
    runInThisContext(`(function (module, exports) {${out.code}\n})`)(mod, mod.exports);
    lib = mod.exports;
  });
  beforeEach(() => {
    deactivateProbeRules();
    events = [];
    configureProbes({ report: (e: any) => events.push(e), blockOutsideRequests: true });
  });

  it.runIf(inPart(4))('never stops benign text at a bound, under any operator, leaf count or target', () => {
    const blocked: string[] = [];
    const unsure = new Set<string>();
    let run = 0;
    let skipped = 0;
    for (const op of OPERATORS) {
      for (const path of PATHS) {
        for (const n of LEAVES) {
          const check = rule(op, path, n);
          if (checkProblem(check) !== null) {
            skipped++;
            continue;
          }
          for (const [input, value] of Object.entries(INPUTS)) {
            run++;
            const seen = events.length;
            const outcome = call(check, at(path, value()), request);
            if (outcome === 'blocked') blocked.push(`${op.name} ${path} ×${n} ${input}`);
            if (events.slice(seen).some((e) => e.inconclusive)) unsure.add(op.name);
          }
        }
      }
    }
    expect(blocked).toEqual([]);
    // Unknown whatever the length, and not blocked: a list `equals` may compare as its text, and text that is
    // no host for NO_PROXY or no request target for the URL parser.
    expect([...unsure].sort()).toEqual(['equals', 'noProxy', 'view urlPath']);
    expect(run).toBeGreaterThan(2000);
    expect(skipped).toBeLessThan(40);
  }, 600_000);

  it.each(Object.keys(SHAPES).filter((shape) => inPart(shapePart(shape))))('never stops a body of any shape at a bound, under any operator, leaf count or target: %s', (shape) => {
    // Every operator alone, and every operator among two or nine others in one rule (the operators taken in
    // order, three or ten at a time): the leaves share the evaluation's budget and one walk. Blocked here only
    // where a leaf holds (a type the leaf does not allow, a depth past its maximum), never at a bound.
    const usable = (path: string) => OPERATORS.filter((op) => checkProblem(op.leaf(path, 0)) === null);
    const bound: string[] = [];
    let run = 0;
    const value = SHAPES[shape]();
    for (const path of ['arg:0', 'arg:0.**'] as const) {
      const ops = usable(path);
      for (const n of LEAVES) {
        for (let first = 0; first < ops.length; first += n) {
          const leaves = ops.slice(first, first + n).map((op, i) => op.leaf(path, i));
          const check = leaves.length === 1 ? leaves[0] : { any: leaves };
          if (checkProblem(check) !== null) continue;
          run++;
          const seen = events.length;
          call(check, value, request);
          if (events.slice(seen).some((e) => e.blocked && e.inconclusive)) bound.push(`${ops.slice(first, first + n).map((op) => op.name).join(' + ')} ${path} ${shape}`);
        }
      }
    }
    expect(bound).toEqual([]);
    expect(run).toBeGreaterThan(140);
    // Minutes alone; room for a machine running other suites beside it.
  }, 2_400_000);

  it.runIf(inPart(4))('still blocks a value that matches, past any length the text has', () => {
    const missed: string[] = [];
    for (const op of OPERATORS) {
      if (op.inert) continue;
      for (const path of PATHS) {
        for (const n of [1, 3]) {
          // The matching leaf last, after leaves that read all of the text and match none of it.
          const leaves = [...Array.from({ length: n - 1 }, (_, i) => op.leaf(path, i)), op.match(path, 0)];
          const check = leaves.length === 1 ? leaves[0] : { any: leaves };
          if (checkProblem(check) !== null) continue;
          const arg = op.hitArg ? op.hitArg() : at(path, op.hit ? op.hit() : big());
          if (call(check, arg, request) !== 'blocked') missed.push(`${op.name} ${path} ×${n}`);
        }
      }
    }
    expect(missed).toEqual([]);
  }, 600_000);

  it.runIf(inPart(4))('stops, so a block rule blocks, on what no body parses to', () => {
    // Seventeen million values, past the most a 10 MiB body holds (about 5.3 million) three times over.
    const many = Array.from({ length: 3400 }, () => new Array(5000).fill(0));
    // One text behind every item: 3 billion characters through 10,000 references, which a leaf reads once
    // under `**`; written out as one text (a list read as text at the value), past the budget.
    const shared = new Array(10_000).fill('a'.repeat(300_000));
    // More distinct text than any body holds: 36 million characters.
    const distinct = Array.from({ length: 120 }, (_, i) => `${i}${'a'.repeat(300_000)}`);
    const ran: string[] = [];
    const slow: string[] = [];
    for (const op of OPERATORS) {
      if (op.state) continue;
      if (op.early) continue;
      const walk = op.leaf('arg:0.**', 0);
      if (checkProblem(walk) === null && call(walk, many, request) !== 'blocked') ran.push(`${op.name} ** many`);
      if (!op.scans) continue;
      for (const path of op.scans === 'text' ? (['arg:0', 'arg:0.**'] as const) : (['arg:0.**'] as const)) {
        const check = op.leaf(path, 0);
        if (checkProblem(check) !== null) continue;
        if (call(check, distinct, request) !== 'blocked') ran.push(`${op.name} ${path} distinct`);
        if (path === 'arg:0' && call(check, shared, request) !== 'blocked') ran.push(`${op.name} ${path} shared`);
        if (path === 'arg:0.**') {
          const started = performance.now();
          if (call(check, shared, request) !== 'ran') ran.push(`${op.name} ${path} shared, read once`);
          // Bounded by the 10,000 references, not by their 3 billion characters.
          if (performance.now() - started > 1000) slow.push(`${op.name} ${path} shared`);
        }
      }
    }
    expect(ran).toEqual([]);
    expect(slow).toEqual([]);
  }, 600_000);
});

describe.runIf(inPart(4))('the time a rule takes, by its number of leaves', () => {
  // Leaves of the kinds that read every value under `**`: text, keys, counts, prefixes, totals, sets.
  const KINDS: ((i: number) => Record<string, unknown>)[] = [
    (i) => ({ on: 'arg:0.**', type: 'regex', value: `/qz${i}w/` }),
    (i) => ({ on: 'arg:0.**', type: 'deniedKeys', value: [`k${i}q`] }),
    (i) => ({ on: 'arg:0.**', type: 'count', value: 100_000_000 + i }),
    (i) => ({ on: 'arg:0.**', type: 'startsWith', value: `pfx${i}:` }),
    (i) => ({ on: 'arg:0.**', type: 'maxBytes', value: 64 * MiB + i }),
    (i) => ({ on: 'arg:0.**', match: { type: 'contains', value: `qz${i}w` } }),
    (i) => ({ on: 'arg:0.**', type: 'in', value: [`a${i}`, 'b'] }),
    (i) => ({ on: 'arg:0.**', type: 'maxDepth', value: 40 + i }),
  ];
  const mixed = (n: number) => {
    const leaves = Array.from({ length: n }, (_, i) => KINDS[i % KINDS.length](i));
    return n === 1 ? leaves[0] : { any: leaves };
  };
  // CPU time, the least of two runs; the budget is unbounded, so the time is the reading, not a bound.
  const cpu = (check: Record<string, unknown>, value: unknown) => {
    const compiled = compileCheck(check);
    let least = Infinity;
    for (let run = 0; run < 2; run++) {
      const started = process.cpuUsage();
      const verdict = compiled.test([value], undefined, undefined, { left: Infinity });
      const used = process.cpuUsage(started);
      expect(verdict).toBe(false);
      least = Math.min(least, (used.user + used.system) / 1000);
    }
    return least;
  };

  it('reads a body once for all of a rule\'s leaves: 32 take at most (1 + log2 32) times what one does', () => {
    const text = 'lorem ipsum, dolor sit. amet 42 tempor; magna aliqua -ut- '.repeat(20);
    const shapes: Record<string, () => unknown> = {
      numbers: SHAPES.numbers,
      'small objects': SHAPES['small objects'],
      'coordinate pairs': SHAPES['coordinate pairs'],
      'batch of text': () => Array.from({ length: 9 * 1024 }, (_, i) => ({ id: `entry #${i + 1}`, text: `${i} ${text}` })),
    };
    const slow: string[] = [];
    const times: string[] = [];
    for (const [shape, make] of Object.entries(shapes)) {
      const value = make();
      const base = cpu(mixed(1), value);
      for (const n of [3, 10, 32]) {
        const used = cpu(mixed(n), value);
        // Room for a busy machine: a tenth more, and 40 ms.
        const ceiling = base * (1 + Math.log2(n)) * 1.1 + 40;
        times.push(`${shape} ×${n}: ${used.toFixed(0)} ms (1 leaf ${base.toFixed(0)} ms, ceiling ${ceiling.toFixed(0)} ms)`);
        if (used > ceiling) slow.push(times[times.length - 1]);
      }
    }
    expect(slow, times.join('\n')).toEqual([]);
  }, 600_000);
});
