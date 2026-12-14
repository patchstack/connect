import { buildSchema, execute, parse, validate } from 'graphql';
import { describe, expect, it, vi } from 'vitest';
import { createGraphQLBudget } from '../../src/protect/runtime.js';

const options = { maxCost: 10, maxDepth: 3, maxOperations: 2 };
const op = (query: string, operationName?: string) => ({ document: parse(query), operationName });

function guard(overrides = {}) {
  return createGraphQLBudget({ ...options, ...overrides });
}

describe('GraphQL execution budgets', () => {
  it('lets validated GraphQL.js operations execute up to the exact weighted cost', async () => {
    const schema = buildSchema('type Book { title: String } type Query { books: [Book!]! }');
    const books = vi.fn(() => [{ title: 'A book' }]);
    const budget = guard({ maxCost: 4, fieldWeights: { books: { cost: 2, childMultiplier: 2 } } });
    const run = async (input: ReturnType<typeof op>) => {
      expect(validate(schema, input.document)).toEqual([]);
      const decision = budget([input]);
      if (!decision.allowed) return decision;
      return execute({ schema, ...input, rootValue: { books } });
    };

    expect(await run(op('{ books { title } }'))).toEqual({ data: { books: [{ title: 'A book' }] } });
    expect(await run(op('{ first: books { title } second: books { title } }'))).toEqual({ allowed: false, reason: 'cost' });
    expect(books).toHaveBeenCalledOnce();
  });

  it('chooses the named operation from the parsed document', () => {
    const input = op('query Left { left } query Right { parent { child } }', 'Right');
    expect(guard()([input])).toEqual({ allowed: true, cost: 2, depth: 2, operations: 1 });
    expect(guard()([{ ...input, operationName: null }])).toEqual({ allowed: false, reason: 'invalid-document' });
    expect(guard()([{ ...input, operationName: 'Missing' }])).toEqual({ allowed: false, reason: 'invalid-document' });
  });

  it('uses the schema field name for weights and shares the cost budget across the batch', () => {
    const inspect = guard({ maxCost: 5, fieldWeights: { books: { cost: 3 } } });
    const input = op('{ readingList: books }');
    expect(inspect([input])).toEqual({ allowed: true, cost: 3, depth: 1, operations: 1 });
    expect(inspect([input, input])).toEqual({ allowed: false, reason: 'cost' });
    expect(inspect([input, input, input])).toEqual({ allowed: false, reason: 'operations' });
  });

  it('visits repeated spreads and inline fragments without adding field depth', () => {
    const input = op(`{
      first: book { ...Details }
      second: book { ... on Book { ...Details } }
    }
    fragment Details on Book { title }`);
    expect(guard()([input])).toEqual({ allowed: true, cost: 4, depth: 2, operations: 1 });
    expect(guard({ maxDepth: 1 })([input])).toEqual({ allowed: false, reason: 'depth' });
    expect(guard({ maxCost: 3 })([input])).toEqual({ allowed: false, reason: 'cost' });
  });

  it('bounds fragment and definition visits separately from estimated execution cost', () => {
    const input = op('{ ...Details } fragment Details on Query { title }');
    expect(guard({ maxAnalysisNodes: 3 })([input])).toEqual({ allowed: false, reason: 'analysis-nodes' });
    expect(guard({ maxAnalysisNodes: 4 })([input])).toEqual({ allowed: true, cost: 1, depth: 1, operations: 1 });
  });

  it('returns an invalid document verdict for an unresolved fragment or a cycle', () => {
    expect(guard()([op('{ ...Unresolved }')])).toEqual({ allowed: false, reason: 'invalid-document' });
    expect(guard()([op('{ ...One } fragment One on Query { ...Two } fragment Two on Query { ...One }')]))
      .toEqual({ allowed: false, reason: 'invalid-document' });
  });

  it('handles large configured multipliers without rounding into an allowed estimate', () => {
    const inspect = guard({ maxCost: Number.MAX_SAFE_INTEGER, fieldWeights: { books: { childMultiplier: Number.MAX_SAFE_INTEGER } } });
    expect(inspect([op('{ books { title } }')])).toEqual({ allowed: false, reason: 'cost' });
  });

  it('counts conditional selections conservatively', () => {
    const inspect = guard({ maxCost: 1 });
    expect(inspect([op('query ($include: Boolean!) { title isbn @include(if: $include) }')]))
      .toEqual({ allowed: false, reason: 'cost' });
  });

  it('rejects invalid limits when creating a guard', () => {
    expect(() => guard({ maxCost: 0 })).toThrow(/maxCost/);
    expect(() => guard({ maxAnalysisNodes: 0 })).toThrow(/maxAnalysisNodes/);
    expect(() => guard({ fieldWeights: { books: { childMultiplier: 0 } } })).toThrow(/books\.childMultiplier/);
  });

  it('carries a list multiplier through fragment spreads and inline fragments', () => {
    const inspect = guard({ maxCost: 100, fieldWeights: { catalog: { childMultiplier: 10 } } });
    const direct = { allowed: true, cost: 21, depth: 2, operations: 1 };
    expect(inspect([op('{ catalog { a b } }')])).toEqual(direct);
    expect(inspect([op('{ catalog { ...F } } fragment F on Catalog { a b }')])).toEqual(direct);
    expect(inspect([op('{ catalog { ... on Catalog { a b } } }')])).toEqual(direct);
  });

  it('compounds nested list multipliers', () => {
    const inspect = guard({ maxCost: 100, fieldWeights: { catalog: { childMultiplier: 10 }, items: { childMultiplier: 5 } } });
    // 1 for catalog, then 10 × (1 for items + 5 × 1 for a).
    expect(inspect([op('{ catalog { items { a } } }')])).toEqual({ allowed: true, cost: 61, depth: 3, operations: 1 });
    expect(guard({ maxCost: 60, fieldWeights: { catalog: { childMultiplier: 10 }, items: { childMultiplier: 5 } } })([op('{ catalog { items { a } } }')]))
      .toEqual({ allowed: false, reason: 'cost' });
  });

  it('caps analysis nodes across the whole batch, not per operation', () => {
    const input = op('{ a b c }');
    const inspect = guard({ maxAnalysisNodes: 6 });
    expect(inspect([input])).toMatchObject({ allowed: true });
    expect(inspect([input, input])).toEqual({ allowed: false, reason: 'analysis-nodes' });
  });
});
