function positiveLimit(name, value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

const deny = reason => ({ allowed: false, reason });
const fieldDefaults = { cost: 1, childMultiplier: 1 };
const graphQLName = /^[_A-Za-z][_0-9A-Za-z]*$/;

function fieldWeights(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('fieldWeights must be a record of field weights');
  }
  const weights = new Map();
  for (const [field, weight] of Object.entries(config)) {
    if (!graphQLName.test(field) || weight === null || typeof weight !== 'object' || Array.isArray(weight)) {
      throw new TypeError('fieldWeights must map GraphQL field names to weight objects');
    }
    weights.set(field, {
      cost: positiveLimit(`${field}.cost`, weight.cost === undefined ? 1 : weight.cost),
      childMultiplier: positiveLimit(`${field}.childMultiplier`, weight.childMultiplier === undefined ? 1 : weight.childMultiplier),
    });
  }
  return weights;
}

function indexOperation(document, name, consumeNode) {
  if (document?.kind !== 'Document' || !Array.isArray(document.definitions) ||
      (name != null && typeof name !== 'string')) return 'invalid-document';

  const fragments = new Map();
  let operation;
  for (const definition of document.definitions) {
    if (!consumeNode()) return 'analysis-nodes';
    if (definition?.kind === 'OperationDefinition') {
      if (name == null || definition.name?.value === name) {
        if (operation) return 'invalid-document';
        operation = definition;
      }
    } else if (definition?.kind === 'FragmentDefinition') {
      const fragmentName = definition.name?.value;
      if (typeof fragmentName !== 'string' || fragments.has(fragmentName)) return 'invalid-document';
      fragments.set(fragmentName, definition.selectionSet);
    } else {
      return 'invalid-document';
    }
  }
  return operation ? { operation, fragments } : 'invalid-document';
}

function frame(selectionSet, depth, multiplier, fragmentName) {
  const selections = selectionSet?.selections;
  if (!Array.isArray(selections) || selections.length === 0) return null;
  return { selections, index: 0, depth, multiplier, fragmentName };
}

/** Inspect the executable operations in one request before handing them to the GraphQL executor. */
export function createGraphQLBudget(options) {
  const maxCost = positiveLimit('maxCost', options?.maxCost);
  const maxDepth = positiveLimit('maxDepth', options?.maxDepth);
  const maxOperations = positiveLimit('maxOperations', options?.maxOperations);
  const maxAnalysisNodes = positiveLimit('maxAnalysisNodes', options.maxAnalysisNodes === undefined ? 10_000 : options.maxAnalysisNodes);
  const weights = fieldWeights(options.fieldWeights === undefined ? {} : options.fieldWeights);

  return function inspectGraphQLOperations(operations) {
    if (!Array.isArray(operations) || operations.length === 0) return deny('invalid-document');
    if (operations.length > maxOperations) return deny('operations');

    let cost = 0;
    let depth = 0;
    let analysisNodes = 0;
    const consumeNode = () => ++analysisNodes <= maxAnalysisNodes;
    for (const entry of operations) {
      const indexed = indexOperation(entry?.document, entry?.operationName, consumeNode);
      if (typeof indexed === 'string') return deny(indexed);
      const root = frame(indexed.operation.selectionSet, 1, 1);
      if (!root) return deny('invalid-document');
      const stack = [root];
      const activeFragments = new Set();

      // Iterating one child at a time bounds scratch space by nesting, even for wide selection sets.
      while (stack.length) {
        const current = stack[stack.length - 1];
        if (current.index === current.selections.length) {
          if (current.fragmentName !== undefined) activeFragments.delete(current.fragmentName);
          stack.pop();
          continue;
        }
        if (!consumeNode()) return deny('analysis-nodes');

        const selection = current.selections[current.index++];
        let child;
        switch (selection?.kind) {
          case 'Field': {
            if (typeof selection.name?.value !== 'string') return deny('invalid-document');
            if (current.depth > maxDepth) return deny('depth');
            depth = Math.max(depth, current.depth);
            const weight = weights.get(selection.name.value) ?? fieldDefaults;
            const fieldCost = weight.cost * current.multiplier;
            if (!Number.isSafeInteger(fieldCost) || fieldCost > maxCost - cost) return deny('cost');
            cost += fieldCost;
            if (selection.selectionSet === undefined) continue;
            child = frame(selection.selectionSet, current.depth + 1, weight.childMultiplier * current.multiplier);
            break;
          }
          case 'InlineFragment':
            child = frame(selection.selectionSet, current.depth, current.multiplier);
            break;
          case 'FragmentSpread': {
            const fragmentName = selection.name?.value;
            if (typeof fragmentName !== 'string' || activeFragments.has(fragmentName)) return deny('invalid-document');
            child = frame(indexed.fragments.get(fragmentName), current.depth, current.multiplier, fragmentName);
            activeFragments.add(fragmentName);
            break;
          }
          default:
            return deny('invalid-document');
        }
        if (!child) return deny('invalid-document');
        stack.push(child);
      }
    }
    return { allowed: true, cost, depth, operations: operations.length };
  };
}
