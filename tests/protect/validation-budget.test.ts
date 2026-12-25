import { describe, expect, it } from 'vitest';
import {
  ValidationBudgetError,
  assertFormFieldBudget,
  assertJsonValidationBudget,
} from '../../src/protect/runtime.js';

const jsonLimits = { maxDepth: 3, maxEntries: 8, maxCollectionEntries: 4 };
const formLimits = { maxDepth: 3, maxFields: 4, maxPathSegments: 8 };

function rejects(check: () => void, reason: ValidationBudgetError['reason']) {
  expect(check).toThrow(expect.objectContaining({ name: 'ValidationBudgetError', reason, status: 413 }));
}

describe('JSON validation budget', () => {
  it('accepts inputs on the limits and preserves the parsed value', () => {
    const value = JSON.parse('{"rows":[{"id":1},{"id":2},{"id":3},{"id":4}]}');
    assertJsonValidationBudget(value, { ...jsonLimits, maxEntries: 9 });
    expect(value).toEqual({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] });
    for (const scalar of [null, 1, true, 'text']) assertJsonValidationBudget(scalar, jsonLimits);
  });

  it('caps array elements and object fields within each container', () => {
    rejects(() => assertJsonValidationBudget({ items: [1, 2, 3, 4, 5] }, jsonLimits), 'collection-entries');
    rejects(() => assertJsonValidationBudget({ a: 1, b: 2, c: 3, d: 4, e: 5 }, jsonLimits), 'collection-entries');
  });

  it('bounds total entries over several individually admissible collections', () => {
    rejects(() => assertJsonValidationBudget({ a: [1, 2, 3, 4], b: [5, 6, 7] }, jsonLimits), 'entries');
  });

  it('counts nested containers without recursing on the JavaScript stack', () => {
    rejects(() => assertJsonValidationBudget({ a: [[{}]] }, jsonLimits), 'depth');
    let value: unknown = null;
    for (let index = 0; index < 12_000; index++) value = [value];
    expect(() => assertJsonValidationBudget(value, { maxDepth: 12_000, maxEntries: 12_000, maxCollectionEntries: 1 }))
      .not.toThrow();
  });

  it('rejects invalid limits before visiting the value', () => {
    for (const value of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => assertJsonValidationBudget(null, { ...jsonLimits, maxEntries: value })).toThrow(TypeError);
    }
  });
});

describe('form field budget', () => {
  it('accepts valid nesting, repeated names and literal bracket suffixes without consuming values', () => {
    const form = new FormData();
    form.append('profile.name', 'Ada');
    form.append('profile.contact.city', 'Oslo');
    form.append('profile.tags[]', 'reader');
    form.append('profile.tags[]', 'writer');
    assertFormFieldBudget(form.keys(), { ...formLimits, maxPathSegments: 9 });
    expect(form.getAll('profile.tags[]')).toEqual(['reader', 'writer']);
    expect(form.get('profile.contact.city')).toBe('Oslo');
  });

  it('counts repeated fields and separates the depth and total work limits', () => {
    rejects(() => assertFormFieldBudget(['tag', 'tag', 'tag', 'tag', 'tag'], formLimits), 'fields');
    rejects(() => assertFormFieldBudget(['profile.contact.home.city'], formLimits), 'depth');
    rejects(() => assertFormFieldBudget(['a.b.c', 'a.b.d', 'a.b.e'], formLimits), 'path-segments');
    rejects(() => assertFormFieldBudget(['a..b'], { ...formLimits, maxDepth: 2 }), 'depth');
  });

  it('rejects a scalar string in place of decoded form keys', () => {
    expect(() => assertFormFieldBudget('profile.name', formLimits)).toThrow(TypeError);
  });

  it('stops pulling field names once the configured limit has been reached', () => {
    let calls = 0;
    function* fields() {
      while (true) {
        calls++;
        yield 'name';
      }
    }
    rejects(() => assertFormFieldBudget(fields(), formLimits), 'fields');
    expect(calls).toBe(5);
    expect(() => assertFormFieldBudget([], { ...formLimits, maxPathSegments: 0 })).toThrow(TypeError);
  });
});
