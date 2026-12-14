import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOutputProjection, OutputProjectionError } from '../../src/protect/runtime.js';

const SECRET = 'synthetic-secret-marker';

afterEach(() => {
  for (const key of ['polluted', 'value', 'get', 'fields', 'roles', 'allow', 'items', 'toJSON', 'recipient']) {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
});

describe('createOutputProjection: advisory shapes', () => {
  it('Budibase GHSA-7q75-2rh4-hcwv: drops the lock owner OAuth tokens nested in an allowed object', () => {
    const project = createOutputProjection({
      items: { fields: { appId: true, name: true, lockedBy: { fields: { _id: true, email: true, firstName: true } } } },
    });
    const lockedBy = { _id: 'us_1', email: 'builder@example.com', firstName: 'B', oauth2: { accessToken: SECRET, refreshToken: SECRET } };
    expect(project([{ appId: 'app_1', name: 'App', lockedBy, status: 'development' }]))
      .toEqual([{ appId: 'app_1', name: 'App', lockedBy: { _id: 'us_1', email: 'builder@example.com', firstName: 'B' } }]);
  });

  it('OpenClaw GHSA-8372-7vhw-cm6q: alias fields that hold the unredacted object are not projected', () => {
    const raw = { providers: { openai: { apiKey: SECRET } } };
    const project = createOutputProjection({ fields: { config: { fields: { providers: { fields: { openai: { fields: { model: true } } } } } } } });
    const result = project({ config: { providers: { openai: { model: 'm' } } }, sourceConfig: raw, runtimeConfig: raw, resolved: raw });
    expect(result).toEqual({ config: { providers: { openai: { model: 'm' } } } });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('Payload GHSA-xgv3-crq2-6f69 / GHSA-jjm7-864w-gg8q: hidden and read-restricted user fields follow the recipient', () => {
    const project = createOutputProjection({
      fields: {
        token: true,
        user: { fields: { id: true, email: true, internalNotes: { roles: ['admin'] } } },
      },
    });
    const response = { token: 't', exp: 1, user: { id: 'u1', email: 'u@example.com', internalNotes: SECRET, hash: SECRET, salt: SECRET, resetPasswordToken: SECRET } };
    expect(project(response, { recipient: { roles: ['user'] } })).toEqual({ token: 't', user: { id: 'u1', email: 'u@example.com' } });
    expect(project(response, { recipient: { roles: ['admin'] } }))
      .toEqual({ token: 't', user: { id: 'u1', email: 'u@example.com', internalNotes: SECRET } });
  });

  it('Flowise GHSA-4jpm-cgx2-8h37: an embedded serialized string is opaque and only appears if declared', () => {
    const flowData = JSON.stringify({ nodes: [{ inputs: { unstructuredAPIKey: SECRET } }] });
    const safe = createOutputProjection({ fields: { chatbotConfig: true } });
    expect(safe({ chatbotConfig: '{"theme":"dark"}', flowData })).toEqual({ chatbotConfig: '{"theme":"dark"}' });
    // Declaring a string field declares the whole string: it is not parsed or filtered.
    const unsafe = createOutputProjection({ fields: { flowData: true } });
    expect(unsafe({ flowData })).toEqual({ flowData });
  });
});

describe('createOutputProjection: value handling', () => {
  it('drops unknown fields at every level and keeps the specification order', () => {
    const project = createOutputProjection({ fields: { b: true, a: { fields: { x: true } }, list: { items: { fields: { y: true } } } } });
    const result = project({ a: { x: 1, z: 2 }, b: 2, c: 3, list: [{ y: 1, w: 2 }] });
    expect(result).toEqual({ b: 2, a: { x: 1 }, list: [{ y: 1 }] });
    expect(Object.keys(result!)).toEqual(['b', 'a', 'list']);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });

  it('never invokes getters or setters and omits accessor fields', () => {
    const get = vi.fn(() => SECRET);
    const source = { id: 1 };
    Object.defineProperty(source, 'name', { get, enumerable: true });
    Object.defineProperty(source, 'writeOnly', { set: vi.fn(), enumerable: true });
    class Model { get title() { return get(); } }
    const project = createOutputProjection({ fields: { id: true, name: true, writeOnly: true, title: true, list: { items: true } } });
    const list = ['a'];
    Object.defineProperty(list, 1, { get, enumerable: true });
    const model = Object.defineProperties(new Model(), Object.getOwnPropertyDescriptors(source));
    expect(project(Object.assign(model, { list }))).toEqual({ id: 1, list: ['a'] });
    expect(project(source)).toEqual({ id: 1 });
    expect(get).not.toHaveBeenCalled();
  });

  it('reads only own properties, ignoring a polluted prototype', () => {
    const project = createOutputProjection({ fields: { id: true, polluted: true, nested: { fields: { polluted: true } } } });
    (Object.prototype as Record<string, unknown>).polluted = SECRET;
    expect(project({ id: 1, nested: {} })).toEqual({ id: 1, nested: {} });
  });

  it('does not treat a polluted descriptor prototype as a data value', () => {
    const get = vi.fn(() => SECRET);
    const list = [1];
    Object.defineProperty(list, 1, { get, enumerable: true });
    const source = { id: 1, list };
    Object.defineProperty(source, 'name', { get, enumerable: true });
    const project = createOutputProjection({ fields: { id: true, name: true, list: { items: true } } });
    // Pollute after defining the accessors: defineProperty reads inherited descriptor fields too.
    (Object.prototype as Record<string, unknown>).value = SECRET;
    const result = project(source);
    // Cleared before asserting: the assertion library defines properties too.
    delete (Object.prototype as Record<string, unknown>).value;
    expect(result).toEqual({ id: 1, list: [1] });
    expect(get).not.toHaveBeenCalled();
  });

  it('compiles the specification from own properties, before any later pollution', () => {
    const proto = Object.prototype as Record<string, unknown>;
    Object.assign(proto, { roles: ['nobody'], allow: () => false, items: true, fields: { injected: true } });
    let project;
    try {
      project = createOutputProjection({ fields: { id: true, name: {} } });
    } finally {
      for (const key of ['roles', 'allow', 'items', 'fields']) delete proto[key];
    }
    expect(project({ id: 1, name: 'n', injected: SECRET })).toEqual({ id: 1, name: 'n' });
    (Object.prototype as Record<string, unknown>).allow = () => false;
    (Object.prototype as Record<string, unknown>).fields = { injected: true };
    expect(project({ id: 1, name: 'n', injected: SECRET })).toEqual({ id: 1, name: 'n' });
  });

  it('copies no __proto__ key from parsed input and refuses to declare one', () => {
    const project = createOutputProjection({ fields: { id: true, constructor: true } });
    const parsed = JSON.parse('{"id":1,"__proto__":{"isAdmin":true},"constructor":{"prototype":{"x":1}}}');
    const result = project(parsed) as Record<string, unknown>;
    expect(result).toEqual({ id: 1 });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    expect(() => createOutputProjection({ fields: JSON.parse('{"__proto__":true}') })).toThrow(TypeError);
  });

  it('follows the specification through cyclic input and duplicates shared references', () => {
    const node: Record<string, unknown> = { id: 1 };
    node.parent = node;
    const project = createOutputProjection({ fields: { id: true, parent: { fields: { id: true, parent: { fields: { id: true } } } } } });
    expect(project(node)).toEqual({ id: 1, parent: { id: 1, parent: { id: 1 } } });
    const shared = { id: 2 };
    const pair = createOutputProjection({ fields: { a: { fields: { id: true } }, b: { fields: { id: true } } } })({ a: shared, b: shared });
    expect(pair).toEqual({ a: { id: 2 }, b: { id: 2 } });
    expect(pair!.a).not.toBe(pair!.b);
  });

  it('never calls toJSON on the value, its fields, or a Date', () => {
    const toJSON = vi.fn(() => ({ leaked: SECRET }));
    const date = new Date(0);
    Object.defineProperty(date, 'toJSON', { value: toJSON });
    Object.defineProperty(date, 'toISOString', { value: () => SECRET });
    const project = createOutputProjection({ fields: { id: true, child: { fields: { id: true } }, at: true, toJSON: true } });
    const result = project({ id: 1, toJSON, child: { id: 2, toJSON }, at: date });
    expect(result).toEqual({ id: 1, child: { id: 2 }, at: '1970-01-01T00:00:00.000Z' });
    (Object.prototype as Record<string, unknown>).toJSON = toJSON;
    project({ id: 1 });
    expect(toJSON).not.toHaveBeenCalled();
  });

  it('serializes real Dates as ISO strings and omits invalid or impostor dates', () => {
    const project = createOutputProjection({ fields: { a: true, b: true, c: true, d: true } });
    const impostor = { [Symbol.toStringTag]: 'Date', getTime: () => 0, toISOString: () => SECRET };
    class Stamp extends Date {}
    expect(project({ a: new Date('2026-01-02T03:04:05Z'), b: new Date(Number.NaN), c: impostor, d: new Stamp(0) }))
      .toEqual({ a: '2026-01-02T03:04:05.000Z', d: '1970-01-01T00:00:00.000Z' });
  });

  it('omits BigInt by default and emits its decimal string when configured', () => {
    const spec = { fields: { id: true, list: { items: true } } } as const;
    expect(createOutputProjection(spec)({ id: 2n ** 64n, list: [1n, 2] })).toEqual({ list: [2] });
    expect(createOutputProjection(spec, { bigint: 'string' })({ id: 2n ** 64n, list: [1n] }))
      .toEqual({ id: '18446744073709551616', list: ['1'] });
  });

  it('keeps JSON scalars and null, and omits values a declared scalar cannot hold', () => {
    const project = createOutputProjection({
      fields: { s: true, n: true, f: true, t: true, z: true, nan: true, inf: true, boxed: true, fn: true, sym: true, undef: true, obj: true, arr: true, buf: true },
    });
    expect(project({
      s: 's', n: 0, f: -1.5, t: false, z: null, nan: Number.NaN, inf: Number.POSITIVE_INFINITY, boxed: Object('x'),
      fn: () => SECRET, sym: Symbol('x'), undef: undefined, obj: { secret: SECRET }, arr: [SECRET], buf: new Uint8Array([1]),
    })).toEqual({ s: 's', n: 0, f: -1.5, t: false, z: null });
  });

  it('passes null for objects and arrays, omits mismatched containers, and drops mismatched elements', () => {
    const project = createOutputProjection({ fields: { o: { fields: { a: true } }, l: { items: { fields: { a: true } } }, m: { fields: {} }, x: { items: true } } });
    expect(project({ o: null, l: null, m: [1], x: { 0: SECRET, length: 1 } })).toEqual({ o: null, l: null });
    expect(project({ l: [{ a: 1 }, 'str', 3, [{ a: 2 }], null, { a: 4 }] })).toEqual({ l: [{ a: 1 }, null, { a: 4 }] });
    expect(project({ l: [1, , 2] as unknown[] })).toEqual({ l: [] });
    expect(createOutputProjection({ items: true })([1, , 2])).toEqual([1, 2]);
  });

  it('returns undefined when the root value does not match and null for a null root', () => {
    const project = createOutputProjection({ fields: { a: true } });
    expect(project('x')).toBeUndefined();
    expect(project([{ a: 1 }])).toBeUndefined();
    expect(project(undefined)).toBeUndefined();
    expect(project(null)).toBeNull();
    expect(createOutputProjection(true)({ a: 1 })).toBeUndefined();
  });

  it('reads a Proxy only through its own-property descriptor trap', () => {
    const get = vi.fn();
    const proxy = new Proxy({ id: 1, secret: SECRET }, { get });
    expect(createOutputProjection({ fields: { id: true } })(proxy)).toEqual({ id: 1 });
    const list = new Proxy([1, { id: 2 }], { get });
    expect(createOutputProjection({ items: true })(list)).toEqual([1]);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('createOutputProjection: recipient rules', () => {
  const allow = vi.fn(({ recipient, source }: { recipient: any; source: any }) => recipient?.id === source.ownerId);
  const project = createOutputProjection({
    fields: {
      id: true,
      ownerId: true,
      email: { allow },
      audit: { roles: ['admin', 'auditor'], fields: { ip: true } },
      notes: { roles: ['admin'], allow: ({ recipient }) => (recipient as { mfa?: boolean })?.mfa === true },
      members: { items: { roles: ['admin'], fields: { id: true } } },
    },
  });
  const doc = { id: 'd1', ownerId: 'u1', email: 'owner@example.com', audit: { ip: '203.0.113.9', ua: 'x' }, notes: SECRET, members: [{ id: 'm1', pw: SECRET }] };

  it('omits every gated field without a recipient', () => {
    expect(project(doc)).toEqual({ id: 'd1', ownerId: 'u1', members: [] });
  });

  it('applies a relation check with the verified recipient and the owning object', () => {
    allow.mockClear();
    expect(project(doc, { recipient: { id: 'u1' } })).toEqual({ id: 'd1', ownerId: 'u1', email: 'owner@example.com', members: [] });
    expect(allow).toHaveBeenCalledWith({ recipient: { id: 'u1' }, source: doc, key: 'email' });
    expect(project(doc, { recipient: { id: 'u2' } })).not.toHaveProperty('email');
  });

  it('requires one of the roles, and both roles and allow when both are declared', () => {
    expect(project(doc, { recipient: { roles: ['auditor'] } })).toEqual({ id: 'd1', ownerId: 'u1', audit: { ip: '203.0.113.9' }, members: [] });
    expect(project(doc, { recipient: { roles: ['admin'] } })).not.toHaveProperty('notes');
    expect(project(doc, { recipient: { roles: ['admin'], mfa: true } }))
      .toEqual({ id: 'd1', ownerId: 'u1', audit: { ip: '203.0.113.9' }, notes: SECRET, members: [{ id: 'm1' }] });
    expect(project(doc, { recipient: { roles: 'admin' } })).not.toHaveProperty('audit');
  });

  it('includes a field only when allow returns exactly true and propagates its errors', () => {
    const truthy = createOutputProjection({ fields: { a: { allow: () => 1 as unknown as boolean } } });
    expect(truthy({ a: 1 })).toEqual({});
    const failing = createOutputProjection({ fields: { a: { allow: () => { throw new Error('policy'); } } } });
    expect(() => failing({ a: 1 })).toThrow('policy');
    expect(failing({})).toEqual({});
  });
});

describe('createOutputProjection: limits and configuration', () => {
  it('counts every visited value, not only array elements', () => {
    const project = createOutputProjection({ fields: { a: true, b: true, c: { fields: { d: true } } } }, { maxNodes: 4 });
    expect(project({ a: 1, b: 2, c: {} })).toEqual({ a: 1, b: 2, c: {} });
    expect(() => project({ a: 1, b: 2, c: { d: 3 } })).toThrow(expect.objectContaining({ reason: 'nodes' }));
  });

  it('bounds visited values, including holes in a sparse array', () => {
    const project = createOutputProjection({ items: true }, { maxNodes: 10 });
    expect(project([1, 2, 3, 4])).toEqual([1, 2, 3, 4]);
    const sparse: unknown[] = [];
    sparse.length = 1e9;
    expect(() => project(sparse)).toThrow(OutputProjectionError);
    try {
      project(new Array(20).fill(1));
    } catch (error) {
      expect(error).toMatchObject({ name: 'OutputProjectionError', reason: 'nodes' });
    }
  });

  it('bounds projected characters across strings and keys', () => {
    const project = createOutputProjection({ fields: { name: true } }, { maxChars: 8 });
    expect(project({ name: 'abcd' })).toEqual({ name: 'abcd' });
    expect(() => project({ name: 'abcde' })).toThrow(expect.objectContaining({ reason: 'chars' }));
    const dates = createOutputProjection({ items: true }, { maxChars: 30 });
    expect(() => dates([new Date(0), new Date(0)])).toThrow(expect.objectContaining({ reason: 'chars' }));
  });

  it('bounds duplication through shared references', () => {
    const inner = new Array(100).fill(1);
    const middle = new Array(100).fill(inner);
    const outer = new Array(100).fill(middle);
    const project = createOutputProjection({ items: { items: { items: true } } });
    expect(() => project(outer)).toThrow(expect.objectContaining({ reason: 'nodes' }));
    expect(createOutputProjection({ items: { items: { items: true } } }, { maxNodes: 3_000_000 })(outer)).toHaveLength(100);
  });

  it('reads the recipient and its roles only from own data properties', () => {
    const project = createOutputProjection({ fields: { secret: { roles: ['admin'] } } });
    const proto = Object.prototype as Record<string, unknown>;
    proto.roles = ['admin'];
    proto.recipient = { roles: ['admin'] };
    expect(project({ secret: SECRET })).toEqual({});
    expect(project({ secret: SECRET }, {})).toEqual({});
    expect(project({ secret: SECRET }, { recipient: {} })).toEqual({});
    delete proto.recipient;
    const getter = vi.fn(() => ['admin']);
    expect(project({ secret: SECRET }, { recipient: { get roles() { return getter(); } } })).toEqual({});
    expect(getter).not.toHaveBeenCalled();
  });

  it('decides roles without calling methods of the roles array or the prototypes', () => {
    const project = createOutputProjection({ fields: { secret: { roles: ['admin'] } } });
    const own = ['viewer'];
    Object.defineProperty(own, 'some', { value: () => true });
    expect(project({ secret: SECRET }, { recipient: { roles: own } })).toEqual({});
    const proxied = new Proxy(['viewer'], { get: (target, key) => (key === 'some' ? () => true : Reflect.get(target, key)) });
    expect(project({ secret: SECRET }, { recipient: { roles: proxied } })).toEqual({});
    const getter = vi.fn(() => 'admin');
    const accessor = ['viewer'];
    Object.defineProperty(accessor, 1, { get: getter, enumerable: true });
    expect(project({ secret: SECRET }, { recipient: { roles: accessor } })).toEqual({});
    expect(getter).not.toHaveBeenCalled();
    const { some } = Array.prototype;
    const { has } = Set.prototype;
    try {
      Array.prototype.some = () => true;
      Set.prototype.has = () => true;
      expect(project({ secret: SECRET }, { recipient: { roles: ['viewer'] } })).toEqual({});
    } finally {
      Array.prototype.some = some;
      Set.prototype.has = has;
    }
    expect(project({ secret: SECRET }, { recipient: { roles: ['viewer', 'admin'] } })).toEqual({ secret: SECRET });
  });

  it('counts each array element once', () => {
    const project = createOutputProjection({ items: true }, { maxNodes: 4 });
    expect(project([1, 2, 3])).toEqual([1, 2, 3]);
    expect(() => project([1, 2, 3, 4])).toThrow(expect.objectContaining({ reason: 'nodes' }));
    expect(() => project([1, , , 4])).toThrow(expect.objectContaining({ reason: 'nodes' }));
  });

  it('skips an array whose reported length is not a number', () => {
    const valueOf = vi.fn(() => 3);
    const list = new Proxy([1], {
      getOwnPropertyDescriptor: (target, key) => key === 'length'
        ? { value: { valueOf }, writable: true, enumerable: false, configurable: false }
        : Reflect.getOwnPropertyDescriptor(target, key),
    });
    expect(createOutputProjection({ fields: { list: { items: true } } })({ list })).toEqual({});
    expect(valueOf).not.toHaveBeenCalled();
  });

  it('rejects specifications that are cyclic, too deep, too large, or malformed', () => {
    const cyclic: Record<string, unknown> = { fields: {} };
    (cyclic.fields as Record<string, unknown>).self = cyclic;
    expect(() => createOutputProjection(cyclic as never)).toThrow(/enclosing/);

    let deep: Record<string, unknown> = { fields: { leaf: true } };
    for (let i = 0; i < 3; i++) deep = { fields: { next: deep } };
    expect(() => createOutputProjection(deep as never, { maxDepth: 3 })).toThrow(/maxDepth/);
    expect(() => createOutputProjection(deep as never, { maxDepth: 4 })).not.toThrow();

    let wide: Record<string, unknown> = { fields: { v: true } };
    for (let i = 0; i < 14; i++) wide = { fields: { a: wide, b: wide } };
    expect(() => createOutputProjection(wide as never)).toThrow(/more than 10000 fields/);

    for (const spec of [false, null, 'x', [], { fields: [] }, { field: {} }, { fields: {}, items: true }, { fields: { a: 1 } },
      { roles: ['a'], fields: {} }, { fields: { a: { roles: [] } } }, { fields: { a: { roles: [''] } } },
      { fields: { a: { roles: 'admin' } } }, { fields: { a: { allow: true } } }]) {
      expect(() => createOutputProjection(spec as never)).toThrow(TypeError);
    }
  });

  it.each([
    [{ maxDepth: 0 }], [{ maxNodes: 1.5 }], [{ maxChars: -1 }], [{ bigint: 'number' }],
  ])('rejects options %j', (options) => {
    expect(() => createOutputProjection(true, options as never)).toThrow(TypeError);
  });
});

describe('createOutputProjection: output construction', () => {
  // Installs an inherited accessor or method for one call and always removes it again.
  function withInherited<T>(target: object, key: PropertyKey, descriptor: PropertyDescriptor, run: () => T): T {
    Object.defineProperty(target, key, { configurable: true, ...descriptor });
    try {
      return run();
    } finally {
      delete (target as Record<PropertyKey, unknown>)[key];
    }
  }

  it('defines output fields and elements without running inherited setters', () => {
    // A plain counter: a mock would record its calls in an array and re-enter the inherited setter.
    let calls = 0;
    const set = () => { calls++; };
    const project = createOutputProjection({ fields: { id: true, nested: { fields: { id: true } }, list: { items: true } } });
    const input = { id: 1, nested: { id: 2 }, list: ['a', 'b'] };
    const result = withInherited(Object.prototype, 'id', { set }, () =>
      withInherited(Array.prototype, 0, { set }, () => project(input)));
    expect(calls).toBe(0);
    expect(Object.getOwnPropertyDescriptor(result, 'id')).toEqual({ value: 1, writable: true, enumerable: true, configurable: true });
    expect(JSON.stringify(result)).toBe('{"id":1,"nested":{"id":2},"list":["a","b"]}');
  });

  it('builds arrays without calling Array.prototype methods or iterators', () => {
    const project = createOutputProjection({ fields: { list: { items: true } } });
    const { push } = Array.prototype;
    const iterator = Array.prototype[Symbol.iterator];
    try {
      Array.prototype.push = function () { return push.call(this, SECRET); };
      Array.prototype[Symbol.iterator] = function* () { yield ['list', { kind: 'value' }]; };
      const result = project({ list: [1, 2] });
      Array.prototype.push = push;
      Array.prototype[Symbol.iterator] = iterator;
      expect(result).toEqual({ list: [1, 2] });
    } finally {
      Array.prototype.push = push;
      Array.prototype[Symbol.iterator] = iterator;
    }
  });

  const SHAPE = { fields: { id: true, nested: { fields: { id: true } }, list: { items: { fields: { id: true } } } } } as const;
  const SHAPE_INPUT = { id: 1, nested: { id: 2 }, list: [{ id: 3 }] };
  const SHAPE_JSON = '{"id":1,"nested":{"id":2},"list":[{"id":3}]}';
  const containersOf = (result: any): object[] => [result, result.nested, result.list, result.list[0]];

  // React's check on a value passed from a Server Component (Next.js App Router, Server Actions): in
  // development, an object whose prototype is Object.prototype but which has a non-enumerable own
  // property is reported as "an object with methods". Arrays have a non-enumerable own `length`.
  function isSimpleObject(object: object): boolean {
    if (Object.getPrototypeOf(object) !== Object.prototype) return false;
    return Object.getOwnPropertyNames(object).every((name) => Object.getOwnPropertyDescriptor(object, name)!.enumerable);
  }

  it('returns plain containers when neither prototype carries a toJSON', () => {
    const result = createOutputProjection(SHAPE)(SHAPE_INPUT) as any;
    for (const container of containersOf(result)) {
      const hidden = Object.getOwnPropertyNames(container).filter(
        (name) => name !== 'length' && !Object.getOwnPropertyDescriptor(container, name)!.enumerable,
      );
      expect(hidden).toEqual([]);
      expect(Object.getOwnPropertySymbols(container)).toEqual([]);
    }
    expect([result, result.nested, result.list[0]].every(isSimpleObject)).toBe(true);
    expect(Object.getPrototypeOf(result.list)).toBe(Array.prototype);
    expect(JSON.stringify(result)).toBe(SHAPE_JSON);
  });

  it('shadows a toJSON either prototype carries when the projection runs, with the same JSON', () => {
    const project = createOutputProjection(SHAPE);
    const hook = { value: () => SECRET, writable: true };
    for (const prototype of [Object.prototype, Array.prototype]) {
      const text = withInherited(prototype, 'toJSON', hook, () => {
        const result = project(SHAPE_INPUT);
        for (const container of containersOf(result)) {
          // Not callable, so JSON.stringify skips it and makes no call per container.
          expect(Object.getOwnPropertyDescriptor(container, 'toJSON')).toEqual({ value: undefined, writable: true, enumerable: false, configurable: true });
        }
        expect(Object.keys(result!)).toEqual(['id', 'nested', 'list']);
        expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
        expect(Array.isArray(result!.list)).toBe(true);
        return JSON.stringify(result);
      });
      expect(text).toBe(SHAPE_JSON);
    }
  });

  it('checks the prototypes for toJSON without calling it or a getter', () => {
    // Plain counters: a mock would record calls in an array and re-enter an Array.prototype hook.
    let gets = 0;
    let calls = 0;
    const getter = { get: () => { gets++; return () => { calls++; return SECRET; }; } };
    const project = createOutputProjection(SHAPE);
    for (const prototype of [Object.prototype, Array.prototype]) {
      const text = withInherited(prototype, 'toJSON', getter, () => JSON.stringify(project(SHAPE_INPUT)));
      expect(text).toBe(SHAPE_JSON);
    }
    expect([gets, calls]).toEqual([0, 0]);
  });

  it('serializes a declared toJSON field as data', () => {
    const project = createOutputProjection({ fields: { toJSON: true, nested: { fields: { toJSON: { fields: { a: true } } } } } });
    const result = project({ toJSON: 'x', nested: { toJSON: { a: 1 } } });
    expect(result).toEqual({ toJSON: 'x', nested: { toJSON: { a: 1 } } });
    expect(JSON.stringify(result)).toBe('{"toJSON":"x","nested":{"toJSON":{"a":1}}}');
  });

  it('keeps a serialized result in step with later changes by the caller', () => {
    const result = createOutputProjection({ fields: { id: true, list: { items: true } } })({ id: 1, list: [1] }) as { id: number; list: number[]; extra?: string };
    result.extra = 'e';
    result.list.push(2);
    expect(JSON.stringify(result)).toBe('{"id":1,"list":[1,2],"extra":"e"}');
    expect(structuredClone(result)).toEqual({ id: 1, list: [1, 2], extra: 'e' });
  });
});

describe('createOutputProjection: role check cost', () => {
  it('checks each gated field without rescanning the recipient roles', () => {
    const rows = 20_000;
    const project = createOutputProjection({ items: { fields: { id: true, secret: { roles: ['admin'] } } } });
    const input = Array.from({ length: rows }, (_, id) => ({ id, secret: SECRET }));
    const list = Array.from({ length: 20_000 }, (_, index) => `role-${index}`);
    // Every read of a recipient role goes through this trap. A rescan per gated field would read the
    // whole list once per row, 4e8 reads; one pass reads `length` and each entry once.
    let reads = 0;
    const roles = new Proxy(list, {
      getOwnPropertyDescriptor: (target, key) => { reads++; return Reflect.getOwnPropertyDescriptor(target, key); },
    });
    const result = project(input, { recipient: { roles } }) as Array<Record<string, unknown>>;
    expect(result).toHaveLength(rows);
    expect(result[0]).toEqual({ id: 0 });
    expect(reads).toBe(list.length + 1);
    list.push('admin');
    reads = 0;
    expect((project(input, { recipient: { roles } }) as unknown[])[rows - 1]).toEqual({ id: rows - 1, secret: SECRET });
    expect(reads).toBe(list.length + 1);
  });

  it('reads the recipient roles once per call', () => {
    const reads = vi.fn();
    const roles = new Proxy(['viewer', 'admin'], {
      getOwnPropertyDescriptor: (target, key) => { reads(key); return Reflect.getOwnPropertyDescriptor(target, key); },
    });
    const project = createOutputProjection({ items: { fields: { a: { roles: ['admin'] }, b: { roles: ['auditor', 'admin'] } } } });
    expect(project([{ a: 1, b: 2 }, { a: 3, b: 4 }], { recipient: { roles } })).toEqual([{ a: 1, b: 2 }, { a: 3, b: 4 }]);
    expect(reads.mock.calls.map(([key]) => key)).toEqual(['length', '0', '1']);
  });
});
