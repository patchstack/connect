import { describe, it, expect } from 'vitest';
import { CHECK_LIMITS, checkProblem, compileCheck } from '../../src/protect/probes/checks.js';

// What a check answers, and what it costs, do not depend on the order its `all`, `any` and nested
// conditions are written in: the leaves on one target share one walk of it, which goes on until every one
// of them is decided, so none walks the value again. On a benign body (1 to 10 MiB, records and strings
// that look alike included) every arrangement answers the same, true or false, and none stops at the bound.
// The conditions of an `all` or `any` also run in an order of their own (see `runOrder`), so a rule that
// reads several targets costs the same, and answers the same when the budget runs out, in any order.

let seed = 20_261_225;
const random = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
const shuffle = <T,>(list: readonly T[]): T[] => {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const MiB = 1024 * 1024;

// An invoice rendered from one template: alike in every record but for a few numbers inside it.
const invoice = (i: number) =>
  `<html><body><h1>Invoice</h1><table>${Array.from({ length: 30 }, (_, j) => `<tr><td>Item ${String((i * 7 + j) % 1000).padStart(3, '0')}</td><td>${String((i * 13 + j) % 10000).padStart(5, '0')}.00</td></tr>`).join('')}</table><p>${'Thank you for your business. '.repeat(100)}</p></body></html>`;
const longBase = 'lorem ipsum dolor sit amet, '.repeat(300);

// Items of the kinds a server's bodies hold, as JSON text.
const ITEMS: Record<string, (i: number) => string> = {
  invoices: (i) => JSON.stringify({ id: i, name: `customer ${i % 500}`, total: (i * 37) % 10_000, html: invoice(i) }),
  'near-duplicate strings': (i) => JSON.stringify(`status: shipped, order ${String(i % 1000).padStart(4, '0')}, carrier one, tracked`),
  'near-duplicate long strings': (i) => JSON.stringify(`${longBase}${String(i).padStart(6, '0')}${longBase}`),
  rows: (i) => JSON.stringify({ id: i, name: `row ${i}`, email: `u${i}@example.test`, tags: ['a', 'b'], meta: { a: { b: { c: i } } }, vals: [1, 2, 3, 4] }),
  numbers: (i) => String(i % 10),
  'small objects': (i) => `{"id":${i % 10}}`,
  'coordinate pairs': (i) => `[${i % 10},${i % 7}]`,
  'deep nesting': () => '{"d":'.repeat(30) + '0' + '}'.repeat(30),
};

/** A body of about `size` bytes, as a server parses it: items of two kinds, mixed. */
function body(size: number, kinds: string[]): { value: unknown; label: string } {
  const parts: string[] = [];
  let length = 0;
  for (let i = 0; length < size; i++) {
    const text = ITEMS[kinds[i % kinds.length]](i);
    parts.push(text);
    length += text.length + 1;
  }
  return { value: JSON.parse(`{"meta":{"page":1,"note":"benign"},"items":[${parts.join(',')}]}`), label: `${(size / MiB).toFixed(1)} MiB of ${kinds.join(' + ')}` };
}

// Leaves no benign body reaches the bound under; some hold on these bodies, most do not.
const LEAVES: Array<(on: string) => Record<string, unknown>> = [
  (on) => ({ on, type: 'regex', value: pick(['/<script/i', '/\\.\\.\\//', '/Item 00[0-4]/', '/order 09\\d\\d/', '/^row 1\\d{3}$/', '/amet, 000123/']) }),
  (on) => ({ on, match: { type: 'regex', value: pick(['/onerror=/', '/u\\d+@example/', '/zz\\dq/']) } }),
  (on) => ({ on, match: { type: pick(['contains', 'stripos']), value: pick(['onerror=', 'business', 'carrier two', 'javascript:']) } }),
  (on) => ({ on, type: 'startsWith', value: pick(['javascript:', 'u12', 'status: lost', 'customer 4']) }),
  (on) => ({ on, type: 'deniedKeys', value: pick([['__proto__', 'constructor.prototype'], ['meta.a.b'], ['secret']]) }),
  (on) => ({ on, match: { type: 'deep_key', key: pick(['__proto__', 'password']) } }),
  (on) => ({ on, type: 'maxDepth', value: pick([64, 40, 3]) }),
  (on) => ({ on, type: 'maxNodes', value: pick([100_000_000, 1_000]) }),
  (on) => ({ on, type: 'maxBytes', value: pick([1_000_000_000, 100_000]) }),
  (on) => ({ on, type: 'countMatches', value: { pattern: pick(['/%00/', '/\\.\\.\\//', '/Item/', '/e/']), max: pick([1000, 100_000_000]) } }),
  (on) => ({ on, type: 'textDepth', value: { open: '([{', close: ')]}', max: 64 } }),
];
// Leaves on one value, which a list read as one is inconclusive for: on the narrower targets only.
const SCALAR_LEAVES: Array<(on: string) => Record<string, unknown>> = [
  (on) => ({ on, type: 'equals', value: pick(['row 5', 'customer 7', 42]) }),
  (on) => ({ on, type: 'in', value: pick([['row 1', 'row 2'], ['customer 3', 'nobody']]) }),
  (on) => ({ on, type: 'typeof', value: pick([['string'], ['number'], ['object']]) }),
];
// The target most leaves share, and a few narrower ones a rule may name besides.
const WIDE = 'arg:0.**';
const NARROW = ['arg:0', 'arg:0.items.*.name', 'arg:0.items.*.html', 'arg:0.meta.**'];

function leaf(on: string): Record<string, unknown> {
  for (;;) {
    const made = pick(on === WIDE ? LEAVES : [...LEAVES, ...SCALAR_LEAVES])(on);
    if (checkProblem(made) === null) return made;
  }
}

type Tree = Record<string, unknown>;

/** A rule of `leaves`, in `all`, `any`, `not` and nesting of them. */
function arrange(leaves: Tree[]): Tree {
  if (leaves.length === 1) return random() < 0.2 ? { not: leaves[0] } : leaves[0];
  const kind = random() < 0.5 ? 'all' : 'any';
  if (leaves.length >= 3 && random() < 0.6) {
    const cut = 1 + Math.floor(random() * (leaves.length - 1));
    return { [kind]: [arrange(leaves.slice(0, cut)), arrange(leaves.slice(cut))] };
  }
  return { [kind]: leaves.map((l) => (random() < 0.1 ? { not: l } : l)) };
}

/** The same rule with the conditions of every `all` and `any` in it in another order. */
function reorder(tree: Tree): Tree {
  if (Array.isArray(tree.all)) return { all: shuffle((tree.all as Tree[]).map(reorder)) };
  if (Array.isArray(tree.any)) return { any: shuffle((tree.any as Tree[]).map(reorder)) };
  if (tree.not !== undefined) return { not: reorder(tree.not as Tree) };
  return tree;
}

const run = (check: Tree, value: unknown, args: unknown[] = [value], left = CHECK_LIMITS.budget) => {
  const budget: Record<string, any> = { left };
  const verdict = compileCheck(check).test(args, undefined, undefined, budget);
  return { verdict, limited: budget.limited === true, spent: left - budget.left };
};

describe('the order of a check\'s conditions', () => {
  it('reordered, the same rule gives the same answer at the same cost (regression)', () => {
    // A list of short strings, three of them each held by one leaf late in it, and a leaf no item holds.
    // Walking again from the start for each leaf left undecided when the one asked held cost about four
    // walks in one order, one in another, and stopped at the bound in the first.
    const items: string[] = [];
    for (let i = 0, length = 0; length < 8 * MiB; i++) {
      const text = `entry ${i} of the list`;
      items.push(text);
      length += text.length + 3;
    }
    items[Math.floor(items.length * 0.6)] = 'tail-one';
    items[Math.floor(items.length * 0.7)] = 'tail-two';
    items[Math.floor(items.length * 0.8)] = 'tail-three';
    const value = JSON.parse(JSON.stringify({ list: items }));
    const leaves = [
      { on: 'arg:0.**', type: 'regex', value: '/^tail-one$/' },
      { on: 'arg:0.**', type: 'startsWith', value: 'tail-two' },
      { on: 'arg:0.**', match: { type: 'contains', value: 'tail-three' } },
      { on: 'arg:0.**', type: 'regex', value: '/<script/i' },
    ];
    const orders = [[0, 1, 2, 3], [3, 0, 1, 2], [2, 1, 0, 3], [1, 3, 2, 0]];
    for (const kind of ['all', 'any'] as const) {
      const results = orders.map((order) => run({ [kind]: order.map((k) => leaves[k]) }, value));
      for (const r of results) expect(r).toEqual({ ...results[0], verdict: kind === 'any' });
      expect(results[0].limited).toBe(false);
    }
    // Nested: the same leaves, grouped and reordered.
    const nested = [
      { all: [{ any: [leaves[0], leaves[3]] }, { all: [leaves[1], leaves[2]] }] },
      { all: [{ all: [leaves[2], leaves[1]] }, { any: [leaves[3], leaves[0]] }] },
    ].map((check) => run(check, value));
    expect(nested[1]).toEqual(nested[0]);
    expect(nested[0]).toMatchObject({ verdict: true, limited: false });
  }, 60_000);

  it('gives the same answer when the budget runs out on one of two targets, in either order (regression)', () => {
    // `any` stops at the first condition that holds and `all` at the first that does not; with the budget
    // shared, whichever ran first used to decide whether the other could run at all.
    const big = Array.from({ length: 1_000_000 }, (_, i) => i % 10);
    const small = { list: ['a', 'b', 'needle'] };
    const walkBig = { on: 'arg:0.**', type: 'equals', value: 'needle' };
    const holds = { on: 'arg:1.list.*', type: 'equals', value: 'needle' };
    const holdsDeep = { on: 'arg:1.**', match: { type: 'contains', value: 'needle' } };
    const fails = { on: 'arg:1.list.*', type: 'equals', value: 'nothing' };
    for (const [kind, other] of [['any', holds], ['any', holdsDeep], ['all', fails]] as const) {
      const results = [[walkBig, other], [other, walkBig]].map((list) => run({ [kind]: list }, undefined, [big, small], 3_000));
      expect(results[1]).toEqual(results[0]);
      // Neither order stops at the bound: the condition that decides runs first.
      expect(results[0]).toMatchObject({ verdict: kind === 'any', limited: false });
    }
    // Two walks, one that runs out: the same answer, and the same cost, in either order.
    const pair = [[walkBig, holdsDeep], [holdsDeep, walkBig]].map((list) => run({ any: list }, undefined, [big, small], 3_000));
    expect(pair[1]).toEqual(pair[0]);
  }, 60_000);

  it('never changes what a rule answers on benign bodies of 1 to 10 MiB, and never stops it at the bound', () => {
    const kinds = Object.keys(ITEMS);
    const failures: string[] = [];
    let rules = 0;
    let arrangements = 0;
    const answers = new Set<string>();
    for (let b = 0; b < 6; b++) {
      // Every kind of item in some body, the near-duplicate ones in the first few.
      const pair = b < kinds.length ? [kinds[b], pick(kinds)] : [pick(kinds), pick(kinds)];
      // One body at the largest size a server accepts, one in the middle, the rest smaller: CI time.
      const size = Math.round((b === 0 ? 10 : b === 1 ? 5 : 1 + random() * 3) * MiB);
      const { value, label } = body(size, pair);
      for (let r = 0; r < 3; r++) {
        const count = 1 + Math.floor(random() * 8);
        const leaves = Array.from({ length: count }, () => leaf(random() < 0.75 ? WIDE : pick(NARROW)));
        const rule = arrange(leaves);
        if (checkProblem(rule) !== null) continue;
        rules++;
        const first = run(rule, value);
        answers.add(String(first.verdict));
        if (first.verdict === undefined || first.limited) failures.push(`${label}: ${JSON.stringify(rule)} stopped (${first.spent} steps)`);
        // The conditions run in an order of their own, whatever order the rule gives: the same answer at the
        // same cost, on one target or several.
        for (let p = 0; p < 24; p++) {
          const again = reorder(rule);
          const got = run(again, value);
          arrangements++;
          if (got.verdict !== first.verdict || got.limited) failures.push(`${label}: ${JSON.stringify(rule)} answers ${first.verdict}, reordered ${JSON.stringify(again)} answers ${got.verdict}`);
          else if (got.spent !== first.spent) failures.push(`${label}: ${JSON.stringify(rule)} costs ${first.spent} steps, reordered ${got.spent}`);
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    expect(rules).toBeGreaterThanOrEqual(15);
    expect(arrangements).toBeGreaterThanOrEqual(360);
    // Rules that hold and rules that do not were both tried.
    expect([...answers].sort()).toEqual(['false', 'true']);
  }, 180_000);
});
