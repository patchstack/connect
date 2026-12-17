// Only application hooks can attach this verdict to an engine request.
export const VALIDATION_BUDGET = Symbol('patchstack.validationBudget');
export const VALIDATION_BUDGET_SOURCES = Object.freeze({
  json: 'server.JSON_VALIDATION_BUDGET',
  form: 'server.FORM_FIELD_BUDGET',
  body: 'server.REQUEST_BODY_BUDGET',
});

export function usesValidationBudget(conditions, source) {
  return Array.isArray(conditions) && conditions.some((condition) =>
    [condition?.parameter].flat().includes(source) || usesValidationBudget(condition?.rules, source));
}

export class ValidationBudgetError extends Error {
  constructor(reason) {
    super('Input exceeds the configured validation budget');
    this.name = 'ValidationBudgetError';
    this.reason = reason;
    this.status = 413;
  }
}

function positiveLimit(name, value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function isContainer(value) {
  return value !== null && typeof value === 'object';
}

/** Check parsed JSON before handing it to a schema validator. */
export function assertJsonValidationBudget(value, limits) {
  const maxDepth = positiveLimit('maxDepth', limits?.maxDepth);
  const maxEntries = positiveLimit('maxEntries', limits?.maxEntries);
  const maxCollectionEntries = positiveLimit('maxCollectionEntries', limits?.maxCollectionEntries);
  if (!isContainer(value)) return;

  const pending = [{ value, depth: 1 }];
  let remaining = maxEntries;
  while (pending.length > 0) {
    const { value: container, depth } = pending.pop();
    if (depth > maxDepth) throw new ValidationBudgetError('depth');

    const keys = Array.isArray(container) ? null : Object.keys(container);
    const entries = keys === null ? container.length : keys.length;
    if (entries > maxCollectionEntries) throw new ValidationBudgetError('collection-entries');
    if (entries > remaining) throw new ValidationBudgetError('entries');
    remaining -= entries;

    for (let index = 0; index < entries; index++) {
      const child = container[keys === null ? index : keys[index]];
      if (isContainer(child)) pending.push({ value: child, depth: depth + 1 });
    }
  }
}

/** Check decoded form names before their dotted paths are expanded into objects. */
export function assertFormFieldBudget(fieldNames, limits) {
  const maxFields = positiveLimit('maxFields', limits?.maxFields);
  const maxDepth = positiveLimit('maxDepth', limits?.maxDepth);
  let remaining = positiveLimit('maxPathSegments', limits?.maxPathSegments);
  let fields = 0;

  if (typeof fieldNames === 'string') throw new TypeError('Pass an iterable of form field names, such as form.keys()');
  for (const name of fieldNames) {
    if (++fields > maxFields) throw new ValidationBudgetError('fields');
    if (typeof name !== 'string') throw new TypeError('Form field names must be strings');

    let depth = 1;
    if (--remaining < 0) throw new ValidationBudgetError('path-segments');
    for (let index = 0; index < name.length; index++) {
      if (name[index] !== '.') continue;
      if (++depth > maxDepth) throw new ValidationBudgetError('depth');
      if (--remaining < 0) throw new ValidationBudgetError('path-segments');
    }
  }
}
