import { describe, it, expect } from 'vitest';
import { checkProblem, compileCheck } from '../../src/protect/probes/checks.js';

// The leaves of a check that read the same target share one walk of it. What a check answers is what it
// answers with every leaf walking alone: the same true, false or inconclusive, for every combination of
// leaves, paths, all/any/not and values tried here (shared objects, cycles, collections, binary data,
// proxies, getters, nesting past the depth `**` reads to, text long enough to be kept).

let seed = 42;
const random = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)];

const long = (marker: string) => `${'lorem ipsum, dolor sit. '.repeat(400)}${marker}${' amet'.repeat(100)}`;
function values(): unknown[] {
  const shared = { k1q: 1, inner: { x: 'k2q' } };
  const cycle: any = { name: 'cycle', list: ['a'] };
  cycle.self = cycle;
  cycle.list.push(cycle);
  let deep: any = { leaf: 'k1q' };
  for (let i = 0; i < 70; i++) deep = { d: deep, n: i };
  let deepArrays: any = ['<script'];
  for (let i = 0; i < 66; i++) deepArrays = [deepArrays];
  const getter = Object.defineProperty({ plain: 'x' }, 'hidden', { get: () => 'k1q', enumerable: true });
  const proxy = new Proxy({ a: 1 }, {});
  return [
    0, 7, -3, 1e15, true, false, null, undefined, '', 'k1q', 'pfx1:rest', 'qz1w', 'nope2', '<script', '../etc', 'a.k1q.b',
    long('qz3w'), long('<SCRIPT'), long('plain'),
    ['a', 'b'], ['k1q', 'x'], ['pfx1:', 'z'], [1, [2, [3]]], [['qz1w']], ['__proto__', 'polluted'],
    { a: 1, b: 'two' }, { a: { k1q: 1 } }, JSON.parse('{"__proto__": {"polluted": 1}}'), { 'a.k1q': 1 }, { x: { y: { z: 'qz1w' } } },
    { list: Array.from({ length: 300 }, (_, i) => (i === 250 ? 'qz2w' : i)) },
    { one: shared, two: shared, three: [shared, shared] },
    cycle, deep, deepArrays, getter, { wrap: getter }, proxy, { p: proxy },
    new Map<unknown, unknown>([['k1q', 1], ['v', { k2q: 2 }]]), new Set(['qz1w', 3]), { m: new Map([['a', [1, 2, 3]]]) },
    Buffer.from('qz1w <script'), new Uint8Array(70_000), { bin: new Uint16Array(3) },
    { a: [1, 2, 3, 4, 5], b: { c: [{ d: 1 }, { e: 'pfx2:' }] } },
    Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`key${i}`, i % 3 === 0 ? 'qz1w' : i])),
  ];
}

const LEAVES: ((on: string) => Record<string, unknown>)[] = [
  (on) => ({ on, type: 'regex', value: pick(['/qz1w/', '/qz2w/', '/<script/i', '/^k1q$/', '/q{2,}/', '/z9z/', '/^$/']) }),
  (on) => ({ on, match: { type: 'regex', value: pick(['/qz3w/', '/script/', '/k\\dq/']) } }),
  (on) => ({ on, type: 'deniedKeys', value: pick([['k1q'], ['__proto__'], ['k2q', 'inner.x'], ['a.k1q'], ['0.x']]) }),
  (on) => ({ on, match: { type: 'deep_key', key: pick(['k1q', '__proto__.polluted', 'zz']) } }),
  (on) => ({ on, type: 'count', value: pick([0, 1, 2, 3, 100]) }),
  (on) => ({ on, type: 'maxKeys', value: pick([0, 1, 2, 70]) }),
  (on) => ({ on, type: 'maxLength', value: pick([0, 2, 5, 1000]) }),
  (on) => ({ on, type: 'maxDepth', value: pick([0, 1, 2, 3, 40, 68]) }),
  (on) => ({ on, type: 'maxNodes', value: pick([0, 1, 5, 50, 1000]) }),
  (on) => ({ on, type: 'maxBytes', value: pick([0, 8, 40, 1000, 100_000]) }),
  (on) => ({ on, type: 'startsWith', value: pick(['pfx1:', 'pfx2:', 'a', 'lorem']) }),
  (on) => ({ on, type: 'equals', value: pick(['nope2', 'k1q', 7, true]) }),
  (on) => ({ on, type: 'notEquals', value: pick(['nope2', 0]) }),
  (on) => ({ on, type: 'in', value: pick([['k1q', 'qz1w'], ['a', 'b'], [7, 'x']]) }),
  (on) => ({ on, type: 'lessThan', value: pick([0, 5, 1e16]) }),
  (on) => ({ on, type: 'greaterThan', value: pick([0, 6]) }),
  (on) => ({ on, type: 'typeof', value: pick([['string'], ['number', 'object'], ['array'], ['boolean', 'string', 'number']]) }),
  (on) => ({ on, type: pick(['absent', 'present', 'truthy', 'falsy']) }),
  (on) => ({ on, match: { type: pick(['contains', 'stripos']), value: pick(['qz1w', 'script', 'k1q']) } }),
  (on) => ({ on, match: { type: pick(['is_numeric', 'ctype_digit', 'quotes', 'inline_xss']) } }),
  (on) => ({ on, type: 'countMatches', value: { pattern: '/q/', max: pick([0, 1, 3]) } }),
  (on) => ({ on, type: 'textDepth', value: { open: '[', close: ']', max: pick([0, 1, 2]) } }),
  (on) => ({ on, type: 'brand', value: pick(['Map', 'Array', 'Uint8Array']) }),
  (on) => ({ on, type: 'constructorName', value: pick(['Object', 'Map', 'Buffer']) }),
  (on) => ({ on, type: 'within', value: '/srv' }),
  (on) => ({ on, view: 'text', type: 'regex', value: '/qz1w/' }),
];
const PATHS = ['arg:0', 'arg:0.**', 'arg:0.a', 'arg:0.*', 'arg:0.**.x', 'arg:0.*.**', 'arg:1', 'arg:1.**'];

// A leaf of a kind this runtime reads: tried again until one is.
function leaf(paths: string[]): Record<string, unknown> {
  for (;;) {
    const made = pick(LEAVES)(pick(paths));
    if (checkProblem(made) === null) return made;
  }
}

function tree(paths: string[], depth: number): Record<string, unknown> {
  if (depth > 2 || random() < 0.45) return leaf(paths);
  const n = 2 + Math.floor(random() * 4);
  const kind = random();
  const parts = Array.from({ length: n }, () => tree(paths, depth + 1));
  if (kind < 0.15) return { not: parts[0] };
  return kind < 0.55 ? { all: parts } : { any: parts };
}

const outcome = (check: Record<string, unknown>, shareWalks: boolean, args: unknown[]) => {
  const budget: Record<string, unknown> = { left: 10_000_000 };
  try {
    return String(compileCheck(check, { shareWalks }).test(args, undefined, undefined, budget));
  } catch (error: any) {
    return `throws ${error?.name}`;
  }
};

describe('a shared walk', () => {
  it('answers as every leaf walking alone, for any leaves, paths, all/any/not and values', () => {
    const inputs = values();
    const differ: string[] = [];
    let compared = 0;
    for (let r = 0; r < 1800; r++) {
      // Few paths per check, so its leaves share targets.
      const paths = Array.from({ length: 1 + Math.floor(random() * 2) }, () => pick(PATHS));
      const check = tree(paths, 0);
      if (checkProblem(check) !== null) continue;
      for (let v = 0; v < inputs.length; v++) {
        const args = [inputs[v], inputs[(v * 7 + r) % inputs.length]];
        compared++;
        const alone = outcome(check, false, args);
        const shared = outcome(check, true, args);
        if (alone !== shared) differ.push(`${JSON.stringify(check)} on #${v}: alone ${alone}, shared ${shared}`);
      }
    }
    expect(differ.slice(0, 10)).toEqual([]);
    expect(compared).toBeGreaterThan(30_000);
  }, 300_000);
});
