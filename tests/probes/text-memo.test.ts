import { describe, it, expect } from 'vitest';
import { CHECK_LIMITS, compileCheck } from '../../src/protect/probes/checks.js';

// A leaf keeps its answer for each long string it reads, by the string's text. Records made from one
// template (invoices, rendered emails) look alike almost everywhere: each still has a place of its own, and
// finding it costs the evaluation nothing, so a body of many of them reads once, in a budget linear in its
// size, and never stops at the bound.

// An invoice rendered from one template: the same length every time, with numbers that differ inside it.
function invoice(i: number, pad = 110): string {
  const lines = Array.from(
    { length: 40 },
    (_, j) => `<tr><td>Item ${String((i * 7 + j) % 1000).padStart(3, '0')}</td><td>${String((i * 13 + j * 3) % 10000).padStart(5, '0')}.00</td></tr>`,
  ).join('');
  return `<html><body><h1>Invoice</h1><table>${lines}</table><p>${'Thank you for your business. '.repeat(pad)}</p></body></html>`;
}

// As a server parses a body: every string its own copy.
const parsed = (value: unknown) => JSON.parse(JSON.stringify(value));

const run = (check: Record<string, unknown>, value: unknown) => {
  const budget: Record<string, any> = { left: CHECK_LIMITS.budget };
  const verdict = compileCheck(check).test([value], undefined, undefined, budget);
  return { verdict, limited: budget.limited === true, spent: CHECK_LIMITS.budget - budget.left };
};

// What reading `chars` characters of text costs, in steps, and as many values again in nodes, with room for rounding.
const linear = (chars: number, values: number) => Math.ceil(chars / 256) + Math.ceil(values / 160) + 64;

describe('kept answers for long strings', () => {
  it('120 similar invoices at ~610 kB read to the end, in a budget linear in their size', () => {
    const invoices = Array.from({ length: 120 }, (_, i) => ({ id: i, customer: `customer ${i}`, note: 'paid by card', html: invoice(i) }));
    const body = parsed({ invoices });
    const size = JSON.stringify(body).length;
    expect(size).toBeGreaterThan(600_000);
    expect(size).toBeLessThan(620_000);
    // Alike: one length, and the same characters at the start, middle and end.
    expect(new Set(invoices.map((x) => x.html.length)).size).toBe(1);
    const chars = invoices.reduce((n, x) => n + x.html.length, 0);
    for (const check of [
      { on: 'arg:0.invoices.*.html', type: 'regex', value: '/<script/i' },
      { any: [{ on: 'arg:0.invoices.*.html', type: 'regex', value: '/<script/i' }, { on: 'arg:0.invoices.*.html', type: 'startsWith', value: 'javascript:' }] },
      { all: [{ on: 'arg:0.invoices.*.html', match: { type: 'contains', value: 'onerror=' } }, { on: 'arg:0.invoices.*.html', type: 'regex', value: '/<iframe/i' }] },
    ]) {
      const { verdict, limited, spent } = run(check, body);
      expect(verdict).toBe(false);
      expect(limited).toBe(false);
      expect(spent).toBeLessThanOrEqual(linear(chars, 1000));
    }
  });

  it('finds the one invoice of 120 alike that holds, and only that one', () => {
    const invoices = Array.from({ length: 120 }, (_, i) => invoice(i));
    const marked = invoices.map((x, i) => (i === 97 ? x.replace('Item 679', '<script>') : x));
    expect(marked[97]).toContain('<script>');
    expect(marked[97].length).toBe(marked[0].length);
    const check = { on: 'arg:0.*', type: 'regex', value: '/<script/i' };
    expect(run(check, parsed(marked)).verdict).toBe(true);
    expect(run(check, parsed(invoices)).verdict).toBe(false);
    // Each answer is the one its own text gives, through every copy of it.
    const copies = parsed([...invoices, ...invoices, marked[97], ...invoices]);
    expect(run(check, copies).verdict).toBe(true);
  });

  it('keeps longer strings alike (past the length hashed in full) apart, at a cost linear in their size', () => {
    // 600 strings of 17 kB, alike everywhere but for a number in the middle: 10 MiB.
    const base = 'lorem ipsum dolor sit amet, '.repeat(300);
    const texts = Array.from({ length: 600 }, (_, i) => `${base}${String(i).padStart(6, '0')}${base}`);
    expect(texts[0].length).toBeGreaterThan(16_384);
    const chars = texts.reduce((n, x) => n + x.length, 0);
    const leaves = Array.from({ length: 8 }, (_, k) => ({ on: 'arg:0.*', type: 'regex', value: `/zz${k}q/` }));
    const started = performance.now();
    const { verdict, limited, spent } = run({ any: leaves }, parsed(texts));
    expect(verdict).toBe(false);
    expect(limited).toBe(false);
    expect(spent).toBeLessThanOrEqual(linear(chars, texts.length * leaves.length));
    // Comparing them one with another, for every leaf, took seconds.
    expect(performance.now() - started).toBeLessThan(2_000);

    const marked = texts.map((x, i) => (i === 555 ? x.replace('000555', 'zz3q55') : x));
    expect(run({ any: leaves }, parsed(marked)).verdict).toBe(true);
    // The same string through many references is read once.
    const shared = Array.from({ length: 2_000 }, (_, i) => texts[i % 20]);
    const many = run({ any: leaves }, shared);
    expect(many.verdict).toBe(false);
    expect(many.spent).toBeLessThanOrEqual(linear(20 * texts[0].length, shared.length * leaves.length));
  });
});
