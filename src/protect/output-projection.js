// Captured once so a later change to the prototypes cannot alter how values are read.
const ownDescriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const defineProperty = Object.defineProperty;
const setPrototypeOf = Object.setPrototypeOf;
const ObjectPrototype = Object.prototype;
const ArrayPrototype = Array.prototype;
const isArray = Array.isArray;
const dateTime = Date.prototype.getTime;
const dateISOString = Date.prototype.toISOString;

const SKIP = Symbol('skip');
const SPEC_KEYS = new Set(['fields', 'items', 'roles', 'allow']);
// Bounds construction when one specification object is shared by many fields.
const MAX_SPEC_NODES = 10_000;
const BIGINT_MODES = new Set(['omit', 'string']);

// When Object.prototype or Array.prototype carries a toJSON as a projection runs, its output
// containers carry this as an own, non-enumerable toJSON holding `undefined`. JSON.stringify finds it
// before the inherited one and, since it is not callable, serializes the container's own enumerable
// fields as they stand, with no call per container. Otherwise the containers get no own toJSON at all:
// a non-enumerable own property is what makes React's development check report a value passed from a
// Server Component as an object with methods. The descriptor has no prototype, so a polluted `get` or
// `set` cannot join it.
const serializeHook = {
  __proto__: null,
  value: undefined,
  writable: true,
  enumerable: false,
  configurable: true,
};

// Output containers are filled while they have no prototype, so writing a field is a plain own
// write: no inherited setter can run, whatever Object.prototype or Array.prototype holds. Their
// usual prototype is restored once they are complete.
//
// Does either prototype an output container receives carry a toJSON? Read as an own descriptor, so
// neither a getter nor the toJSON itself runs. Whatever it holds, data or accessor, JSON.stringify
// would read it, so any toJSON there counts.
function prototypesCarryToJSON() {
  return ownDescriptor(ObjectPrototype, 'toJSON') !== undefined || ownDescriptor(ArrayPrototype, 'toJSON') !== undefined;
}
function openContainer(container) {
  setPrototypeOf(container, null);
  return container;
}

function closeContainer(container, prototype, shadowToJSON) {
  if (shadowToJSON && !hasOwn(container, 'toJSON')) defineProperty(container, 'toJSON', serializeHook);
  setPrototypeOf(container, prototype);
  return container;
}

export class OutputProjectionError extends Error {
  constructor(reason) {
    super(reason === 'nodes' ? 'Projected output exceeds the configured value limit' :
      'Projected output exceeds the configured character limit');
    this.name = 'OutputProjectionError';
    this.reason = reason;
  }
}

// A data property the object itself holds, or undefined: never an inherited or accessor value.
function ownValue(object, key) {
  if (object === null || (typeof object !== 'object' && typeof object !== 'function')) return undefined;
  const descriptor = ownDescriptor(object, key);
  return descriptor !== undefined && hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

// Compiled nodes have no prototype, so a polluted Object.prototype cannot supply roles or allow.
function newNode(kind) {
  return { __proto__: null, kind, roles: undefined, allow: undefined, entries: undefined, items: undefined };
}

function positiveLimit(name, value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function compile(spec, path, depth, state) {
  if (++state.specNodes > MAX_SPEC_NODES) throw new TypeError(`spec declares more than ${MAX_SPEC_NODES} fields`);
  if (depth > state.maxDepth) throw new TypeError(`${path} nests deeper than maxDepth`);
  if (spec === true) return newNode('value');
  if (spec === null || typeof spec !== 'object' || isArray(spec)) {
    throw new TypeError(`${path} must be true or a field specification object`);
  }
  const { ancestors } = state;
  if (ancestors.has(spec)) throw new TypeError(`${path} refers back to an enclosing specification`);
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.has(key)) throw new TypeError(`${path} has unknown specification key ${key}`);
  }

  // Own properties only: a polluted Object.prototype must not add fields, roles or callbacks.
  const fields = hasOwn(spec, 'fields') ? spec.fields : undefined;
  const items = hasOwn(spec, 'items') ? spec.items : undefined;
  const roles = hasOwn(spec, 'roles') ? spec.roles : undefined;
  const allow = hasOwn(spec, 'allow') ? spec.allow : undefined;
  if (fields !== undefined && items !== undefined) throw new TypeError(`${path} cannot declare both fields and items`);
  if (depth === 0 && (roles !== undefined || allow !== undefined)) {
    throw new TypeError('The root specification cannot declare roles or allow');
  }

  const node = newNode('value');
  if (roles !== undefined) {
    if (!isArray(roles) || roles.length === 0 || !roles.every(role => typeof role === 'string' && role !== '')) {
      throw new TypeError(`${path}.roles must be a non-empty array of role names`);
    }
    // The distinct names, in a list the projection walks by index. Each check costs at most this
    // many lookups in the recipient's table, however many roles the recipient holds.
    const seen = { __proto__: null };
    node.roles = [];
    for (let index = 0; index < roles.length; index++) {
      const role = roles[index];
      if (seen[role] === true) continue;
      seen[role] = true;
      defineProperty(node.roles, node.roles.length, { __proto__: null, value: role, enumerable: true });
    }
    Object.freeze(node.roles);
  }
  if (allow !== undefined) {
    if (typeof allow !== 'function') throw new TypeError(`${path}.allow must be a function`);
    node.allow = allow;
  }

  ancestors.add(spec);
  if (fields !== undefined) {
    if (fields === null || typeof fields !== 'object' || isArray(fields)) {
      throw new TypeError(`${path}.fields must be a record of field specifications`);
    }
    node.kind = 'object';
    node.entries = Object.keys(fields).map(key => {
      // A consumer that copies the result by assignment would set the prototype from such a field.
      if (key === '__proto__') throw new TypeError(`${path}.fields cannot declare __proto__`);
      return [key, compile(fields[key], `${path}.${key}`, depth + 1, state)];
    });
  } else if (items !== undefined) {
    node.kind = 'array';
    node.items = compile(items, `${path}[]`, depth + 1, state);
  }
  ancestors.delete(spec);
  return node;
}

/** Build a bounded plain result that holds only the declared own data fields of a value. */
export function createOutputProjection(spec, options) {
  const {
    maxDepth = 32,
    maxNodes = 200_000,
    maxChars = 16 * 1024 * 1024,
    bigint = 'omit',
  } = options ?? {};
  positiveLimit('maxDepth', maxDepth);
  positiveLimit('maxNodes', maxNodes);
  positiveLimit('maxChars', maxChars);
  if (!BIGINT_MODES.has(bigint)) throw new TypeError('bigint must be "omit" or "string"');
  const root = compile(spec, 'spec', 0, { maxDepth, ancestors: new Set(), specNodes: 0 });

  return function projectOutput(value, context) {
    const recipient = ownValue(context, 'recipient');
    // Checked once per call, before any container is built. A toJSON added to either prototype after
    // this point, by an allow callback or once the result is returned, is not shadowed.
    const shadowToJSON = prototypesCarryToJSON();
    let nodes = 0;
    let chars = 0;
    let held;
    let heldCount = 0;
    const countNode = () => {
      if (++nodes > maxNodes) throw new OutputProjectionError('nodes');
    };

    // The recipient's roles as a prototype-free lookup table, built on the first role check of a
    // call. Entries are read from own data properties by index: no method of the roles array or of
    // a prototype runs, and each entry counts toward maxNodes.
    function heldRoles() {
      if (held !== undefined) return held;
      held = { __proto__: null };
      const roles = ownValue(recipient, 'roles');
      if (!isArray(roles)) return held;
      const length = ownValue(roles, 'length');
      if (typeof length !== 'number') return held;
      for (let index = 0; index < length; index++) {
        countNode();
        const role = ownValue(roles, index);
        if (typeof role === 'string' && held[role] !== true) {
          held[role] = true;
          heldCount++;
        }
      }
      return held;
    }

    // Bounded by the field's own role list, not by how many roles the recipient holds.
    function holdsRole(wanted) {
      const table = heldRoles();
      if (heldCount === 0) return false;
      for (let index = 0; index < wanted.length; index++) {
        if (table[wanted[index]] === true) return true;
      }
      return false;
    }
    const countChars = length => {
      chars += length;
      if (chars > maxChars) throw new OutputProjectionError('chars');
    };

    function permitted(node, source, key) {
      if (node.roles !== undefined && !holdsRole(node.roles)) return false;
      return node.allow === undefined || node.allow({ recipient, source, key }) === true;
    }

    function leaf(input) {
      switch (typeof input) {
        case 'string':
          countChars(input.length);
          return input;
        case 'number':
          return Number.isFinite(input) ? input : SKIP;
        case 'boolean':
          return input;
        case 'bigint':
          if (bigint === 'omit') return SKIP;
          return leaf(String(input));
        case 'object': {
          if (input === null) return null;
          // A brand check: only a real Date passes, and neither its own nor an inherited toJSON runs.
          let time;
          try {
            time = dateTime.call(input);
          } catch {
            return SKIP;
          }
          return Number.isFinite(time) ? leaf(dateISOString.call(input)) : SKIP;
        }
        default:
          return SKIP;
      }
    }

    function project(node, input) {
      countNode();
      if (node.kind === 'value') return leaf(input);
      if (input === null) return null;
      if (typeof input !== 'object') return SKIP;

      if (node.kind === 'array') {
        if (!isArray(input)) return SKIP;
        const output = openContainer([]);
        let count = 0;
        // An array's length is an own data property; reading the descriptor keeps a Proxy's get
        // trap out of it as well.
        // A Proxy can report any value; a non-number is never coerced, which would run its valueOf.
        const length = ownValue(input, 'length');
        if (typeof length !== 'number') return SKIP;
        for (let index = 0; index < length; index++) {
          const descriptor = ownDescriptor(input, index);
          if (descriptor === undefined || !hasOwn(descriptor, 'value') || !permitted(node.items, input, index)) {
            // Holes and omitted elements count too, so a sparse array with a huge length is still bounded.
            countNode();
            continue;
          }
          // An element that is projected is counted once, by project.
          const projected = project(node.items, descriptor.value);
          if (projected !== SKIP) output[count++] = projected;
        }
        return closeContainer(output, ArrayPrototype, shadowToJSON);
      }

      if (isArray(input)) return SKIP;
      const output = openContainer({});
      const { entries } = node;
      // Indexed, so a replaced array iterator cannot change which fields are visited.
      for (let index = 0; index < entries.length; index++) {
        const key = entries[index][0];
        const child = entries[index][1];
        // A data property of the object itself: accessors are never invoked and inherited
        // properties are never read. A Proxy is consulted only through its descriptor trap.
        const descriptor = ownDescriptor(input, key);
        if (descriptor === undefined || !hasOwn(descriptor, 'value')) continue;
        if (!permitted(child, input, key)) continue;
        const projected = project(child, descriptor.value);
        if (projected === SKIP) continue;
        countChars(key.length);
        // A declared toJSON field takes the hook's place, and JSON.stringify serializes it as data.
        output[key] = projected;
      }
      return closeContainer(output, ObjectPrototype, shadowToJSON);
    }

    const projected = project(root, value);
    return projected === SKIP ? undefined : projected;
  };
}
