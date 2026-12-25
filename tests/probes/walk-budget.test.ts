import { describe, it, expect } from 'vitest';
import { checkProblem, compileCheck } from '../../src/protect/probes/checks.js';

// Bodies as a server parses them: JSON text of about `size` bytes, read back with JSON.parse.
const MiB = 1024 * 1024;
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
const shapes: Record<string, (size: number) => unknown> = {
  numbers: (size) => body(size, (i) => String(i % 10)),
  strings: (size) => body(size, (i) => `"t${i % 997}"`),
  'small objects': (size) => body(size, (i) => `{"id":${i % 10}}`),
  'coordinate pairs': (size) => body(size, (i) => `[${i % 10},${i % 7}]`, '{"type":"Feature","geometry":{"type":"LineString","coordinates":[', ']}}'),
  rows: (size) => body(size, (i) => `{"id":${i},"name":"row ${i}","email":"u${i}@example.test","tags":["a","b"],"meta":{"a":{"b":{"c":${i}}}},"vals":[1,2,3,4]}`),
  'deep nesting': (size) => body(size, () => nested(30)),
  'wide object': (size) => body(size, (i) => `"k${i}":${i % 10}`, '{', '}'),
};

// Every check that walks a value, with a value no benign body reaches.
const walking: Array<Record<string, unknown>> = [
  { type: 'deniedKeys', value: ['__proto__', 'constructor.prototype'] },
  { match: { type: 'deep_key', key: '__proto__' } },
  { type: 'regex', value: '/\\.\\.\\//' },
  { type: 'startsWith', value: 'javascript:' },
  { type: 'countMatches', value: { pattern: '/%00/', max: 1000 } },
  { type: 'textDepth', value: { open: '([{', close: ')]}', max: 64 } },
  { type: 'maxDepth', value: 64 },
  { type: 'maxNodes', value: 100_000_000 },
  { type: 'maxBytes', value: 1_000_000_000 },
  { type: 'count', value: 100_000_000, where: { on: 'item.key', type: 'regex', value: '/[^a-z_0-9]/' } },
];
const checks = walking
  .flatMap((check) => ['arg:0', 'arg:0.**'].map((on) => ({ on, ...check })))
  // A layer that does not have a check type yet, or a type that does not read at a path, leaves it out.
  .filter((check) => checkProblem(check) === null);

const run = (check: Record<string, unknown>, value: unknown) => {
  const budget: any = { left: 100_000 };
  const verdict = compileCheck(check).test([value], undefined, undefined, budget);
  return { verdict, bound: budget.limited === true };
};
const name = (check: Record<string, unknown>) => `${check.on} ${(check.type as string) ?? (check.match as any).type}`;

describe('the walk budget', () => {
  it('has every walking check type to try', () => {
    expect(checks.map(name)).toEqual(expect.arrayContaining(['arg:0 deniedKeys', 'arg:0.** deniedKeys', 'arg:0.** deep_key', 'arg:0.** regex', 'arg:0 maxDepth', 'arg:0.** maxNodes', 'arg:0 count']));
  });

  for (const size of [1, 10]) {
    it(`reads ${size} MiB bodies of every shape to the end, under every walking check`, () => {
      for (const [shape, make] of Object.entries(shapes)) {
        const value = make(size * MiB);
        for (const check of checks) {
          expect({ shape, check: name(check), ...run(check, value) }).toEqual({ shape, check: name(check), verdict: false, bound: false });
        }
      }
    }, 600_000);
  }

  it('still finds a denied key or a traversal inside a megabyte body', () => {
    const denied = checks.filter((check) => check.type === 'deniedKeys' || (check.match as any)?.type === 'deep_key');
    const traversal = checks.filter((check) => check.type === 'regex');
    for (const [shape, make] of Object.entries(shapes)) {
      const value: any = make(MiB);
      const bad = { ...value, extra: [{ rows: [JSON.parse('{"__proto__":{"x":1}}')] }] };
      for (const check of denied) {
        // At arg:0 a deniedKeys or deep_key leaf reads every key under the value; so does `**`.
        expect({ shape, check: name(check), verdict: run(check, bad).verdict }).toEqual({ shape, check: name(check), verdict: true });
      }
      const path = { ...value, extra: [{ file: '../../etc/passwd' }] };
      // A text leaf at arg:0 reads the value itself; under `**`, every value under it.
      for (const check of traversal.filter((c) => c.on === 'arg:0.**')) {
        expect({ shape, check: name(check), verdict: run(check, path).verdict }).toEqual({ shape, check: name(check), verdict: true });
      }
    }
    // Paths as strings, as lists, and inside collections.
    const deniedAt = { on: 'arg:0.**', type: 'deniedKeys', value: ['__proto__', 'constructor.prototype'] };
    expect(run(deniedAt, { a: { path: 'b.__proto__.x' } }).verdict).toBe(true);
    expect(run(deniedAt, { a: [['x', '__proto__', 'y']] }).verdict).toBe(true);
    expect(run(deniedAt, { a: new Map([['k', JSON.parse('{"constructor":{"prototype":{}}}')]]) }).verdict).toBe(true);
    // Each shape is built and read under every check: seconds on a busy runner.
  }, 60_000);

  it('stops at the bound, so a block rule blocks, on what no body a server accepts parses to', () => {
    // Twenty million values, far past the most a 10 MiB body holds (about 5.3 million).
    const many = Array.from({ length: 4000 }, () => new Array(5000).fill(0));
    // A count at arg:0 counts the 4000 lists, not what is in them; under `**` it reads them all.
    for (const check of checks.filter((c) => ['deniedKeys', 'maxNodes'].includes(c.type as string) || (c.match as any)?.type === 'deep_key' || (c.type === 'count' && c.on === 'arg:0.**'))) {
      expect({ check: name(check), ...run(check, many) }).toEqual({ check: name(check), verdict: undefined, bound: true });
    }
    // One long text behind every item is read once by each leaf, whatever the references to it; more
    // distinct text than any body holds stops at the bound.
    const shared = new Array(10_000).fill('a'.repeat(300_000));
    const distinct = Array.from({ length: 120 }, (_, i) => `${i}${'a'.repeat(300_000)}`);
    for (const check of checks.filter((c) => c.on === 'arg:0.**' && ['regex', 'countMatches', 'deniedKeys'].includes(c.type as string))) {
      expect({ check: name(check), ...run(check, shared) }).toEqual({ check: name(check), verdict: false, bound: false });
      expect({ check: name(check), ...run(check, distinct) }).toEqual({ check: name(check), verdict: undefined, bound: true });
    }
    // A prefix reads only its own length of each, so the same items cost it little and it answers.
    for (const check of checks.filter((c) => c.on === 'arg:0.**' && c.type === 'startsWith')) {
      expect({ check: name(check), ...run(check, shared) }).toEqual({ check: name(check), verdict: false, bound: false });
    }
  }, 120_000);
});
