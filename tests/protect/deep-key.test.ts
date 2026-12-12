import { describe, expect, it } from 'vitest';
import { deepKeyMatch, RuleEngine } from '../../src/protect/engine/engine.js';
import { fromFetchRequest } from '../../src/protect/engine/fetch.js';
import { fromNodeRequest } from '../../src/protect/engine/node.js';
import { validateBundle } from '../../src/protect/rules/validate.js';
import { matchProblem, parameterProblem } from '../../src/protect/rules/contract.js';
import { POLLUTION_RULE } from './fixtures/capability-rules.js';

const paths = (...keys: string[]) => keys.map((key) => key.split('.'));
const match = (value: unknown, ...keys: string[]) => deepKeyMatch(value, paths(...keys));

describe('deepKeyMatch', () => {
  it('finds an own __proto__ key at any depth, as JSON.parse creates it', () => {
    expect(match(JSON.parse('{"__proto__":{"isAdmin":true}}'), '__proto__').matched).toBe(true);
    expect(match(JSON.parse('{"a":{"b":[{"c":{"__proto__":{"x":1}}}]}}'), '__proto__').matched).toBe(true);
  });

  it('finds the key however the JSON spelled it', () => {
    // JSON escapes decode before the key exists, so a raw-text signature misses these and the key does not.
    for (const text of [
      '{"\\u005f\\u005fproto\\u005f\\u005f":{"x":1}}',
      '{"__pro\\u0074o__":{"x":1}}',
      '{"a":{"\\u0063onstructor":{"prototype":{"x":1}}}}',
    ]) {
      expect(text.includes('__proto__') && text.includes('constructor')).toBe(false);
      expect(match(JSON.parse(text), '__proto__', 'constructor.prototype').matched, text).toBe(true);
    }
  });

  it('matches constructor only when a prototype follows it', () => {
    expect(match({ constructor: { prototype: { polluted: 1 } } }, 'constructor.prototype').matched).toBe(true);
    // Legitimate shapes: a field called constructor holding a value, or an object without a prototype.
    expect(match({ constructor: 'Volvo' }, 'constructor.prototype').matched).toBe(false);
    expect(match({ constructor: { name: 'Ada', year: 1843 } }, 'constructor.prototype').matched).toBe(false);
    expect(match({ prototype: { constructor: 1 } }, 'constructor.prototype').matched).toBe(false);
    expect(match({ constructor: {}, other: { prototype: 1 } }, 'constructor.prototype').matched).toBe(false);
    // An array between the two is not that path.
    expect(match({ constructor: [{ prototype: 1 }] }, 'constructor.prototype').matched).toBe(false);
  });

  it('reads bracket and dot notation inside one field name', () => {
    for (const name of [
      'a[__proto__][x]', '__proto__[x]', 'a.__proto__.x', '[__proto__]',
      'constructor[prototype][x]', 'a[constructor][prototype]', 'a.constructor.prototype.x',
    ]) {
      expect(match({ [name]: '1' }, '__proto__', 'constructor.prototype').matched, name).toBe(true);
    }
    for (const name of ['a[constructor]', 'constructor[name]', 'a.constructor', 'proto', '__proto', 'x__proto__x']) {
      expect(match({ [name]: '1' }, '__proto__', 'constructor.prototype').matched, name).toBe(false);
    }
  });

  it('continues a path from a field name into its value', () => {
    expect(match({ 'a[constructor]': { prototype: {} } }, 'constructor.prototype').matched).toBe(true);
    expect(match({ constructor: { 'prototype[x]': 1 } }, 'constructor.prototype').matched).toBe(true);
    expect(match({ 'a[constructor]': { name: 1 } }, 'constructor.prototype').matched).toBe(false);
  });

  it('compares names exactly', () => {
    expect(match({ __PROTO__: 1, Constructor: { prototype: 1 } }, '__proto__', 'constructor.prototype').matched).toBe(false);
  });

  it('never consults a prototype chain', () => {
    // Every object inherits `constructor` and `__proto__`; neither is a key the request carried.
    expect(match({}, '__proto__', 'constructor.prototype').matched).toBe(false);
    expect(match(Object.create({ __proto_like: 1, constructor: { prototype: {} } }), 'constructor.prototype').matched).toBe(false);
    const inherited = Object.create(null);
    expect(match(inherited, '__proto__').matched).toBe(false);
    // An enumerable key on a prototype is still not the request's own.
    const proto = {};
    Object.defineProperty(proto, '__proto__', { value: { x: 1 }, enumerable: true });
    expect(match({ nested: Object.create(proto) }, '__proto__').matched).toBe(false);
  });

  it('does not read an array hole through its prototype', () => {
    const holey: any[] = [, {}];
    Object.setPrototypeOf(holey, Object.assign(Object.create(Array.prototype), { 0: JSON.parse('{"__proto__":{"x":1}}') }));
    expect(Array.isArray(holey)).toBe(true);
    expect(match(holey, '__proto__').matched).toBe(false);
  });

  it('does not run a getter', () => {
    let ran = false;
    const value = {};
    Object.defineProperty(value, 'constructor', { enumerable: true, get() { ran = true; return { prototype: {} }; } });
    expect(match(value, 'constructor.prototype').matched).toBe(false);
    expect(ran).toBe(false);
  });

  it('has no depth bound', () => {
    let deep: any = { __proto__x: 0 };
    let tail = deep;
    for (let i = 0; i < 1500; i++) {
      tail.n = {};
      tail = tail.n;
    }
    Object.defineProperty(tail, '__proto__', { value: 1, enumerable: true });
    expect(match(deep, '__proto__')).toEqual({ matched: true, truncated: false });

    let shallow: any = {};
    let at = shallow;
    for (let i = 0; i < 900; i++) {
      at.n = {};
      at = at.n;
    }
    Object.defineProperty(at, '__proto__', { value: 1, enumerable: true });
    expect(match(shallow, '__proto__')).toEqual({ matched: true, truncated: false });
  });

  it('scans the key names past its budget, and says so', () => {
    const body = JSON.parse('[{"a":{"__proto__":{"x":1}}},{},{},{},{}]');
    expect(deepKeyMatch(body, paths('__proto__'), 3)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch(JSON.parse('[{"a":{"constructor":{"prototype":1}}},{},{}]'), paths('constructor.prototype'), 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch(JSON.parse('[{"a":{"b":"__proto"}},{},{},{}]'), paths('__proto__'), 3)).toEqual({ matched: false, truncated: true });
    // Every segment has to appear, read as a bracket-quoting path parser reads it.
    expect(deepKeyMatch(JSON.parse('[{"a":{"b":"constructor"}},{},{}]'), paths('constructor.prototype'), 2).matched).toBe(false);
    expect(deepKeyMatch([{ 'a["__pro\\to__"]': 1 }, {}, {}], paths('__proto__'), 2)).toEqual({ matched: true, truncated: true });
    // The budget a path continuation spends counts as well.
    expect(deepKeyMatch({ constructor: { a: 1, b: 2, c: 3 } }, paths('constructor.prototype'), 3).truncated).toBe(true);
  });

  it('past its budget, still finds a path segment that holds a quote or a backslash', () => {
    // Outside brackets a name is compared as written, so the scan has to read it as written too.
    const quoted = [['a"b'], ["c'd"], ['e\\f']];
    for (const [segment] of quoted) {
      const body = [{ [`x.${segment}`]: 1 }, {}, {}, {}];
      expect(deepKeyMatch(body, [[segment]]), segment).toEqual({ matched: true, truncated: false });
      expect(deepKeyMatch(body, [[segment]], 2), segment).toEqual({ matched: true, truncated: true });
    }
  });

  it('runs no getter in an array', () => {
    let ran = false;
    const list: any[] = [{}, {}];
    Object.defineProperty(list, 0, { enumerable: true, get() { ran = true; return { __proto__x: 1 }; } });
    expect(match(list, '__proto__')).toEqual({ matched: false, truncated: false });
    expect(ran).toBe(false);
  });

  it('runs no getter, toJSON or inherited method past its budget, and still finds the key', () => {
    const calls: string[] = [];
    const inherited = Object.create({ toJSON() { calls.push('inherited toJSON'); return {}; } });
    inherited.__proto__x = 1;
    const own: any = { b: 1 };
    Object.defineProperty(own, 'toJSON', { enumerable: false, value() { calls.push('toJSON'); return {}; } });
    Object.defineProperty(own, 'c', { enumerable: true, get() { calls.push('getter'); return { __proto__: 1 }; } });
    const list: any[] = [{}, {}, {}];
    Object.defineProperty(list, 1, { enumerable: true, get() { calls.push('element getter'); return {}; } });
    const body = [JSON.parse('{"a":{"__proto__":{"x":1}}}'), own, inherited, list, {}, {}];
    expect(deepKeyMatch(body, paths('__proto__'), 3)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([own, inherited, list, {}, {}, {}], paths('constructor.prototype'), 3)).toEqual({ matched: false, truncated: true });
    expect(calls).toEqual([]);
  });

  it('reads a Proxy past its budget through descriptors only', () => {
    const traps: string[] = [];
    const target = JSON.parse('{"a":{"__proto__":{"x":1}}}');
    const proxy = new Proxy(target, {
      get(t, key, receiver) { traps.push(`get ${String(key)}`); return Reflect.get(t, key, receiver); },
      has(t, key) { traps.push(`has ${String(key)}`); return Reflect.has(t, key); },
      getPrototypeOf(t) { traps.push('getPrototypeOf'); return Reflect.getPrototypeOf(t); },
    });
    expect(deepKeyMatch([proxy, {}, {}, {}], paths('__proto__'), 2)).toEqual({ matched: true, truncated: true });
    expect(traps).toEqual([]);
  });

  it('stops on a cycle a host-built object can contain, and says so', () => {
    const cyclic: any = { a: {}, b: {} };
    cyclic.a.back = cyclic;
    cyclic.b.back = cyclic;
    expect(match(cyclic, '__proto__')).toEqual({ matched: false, truncated: true });
    const shared = { x: 1 };
    expect(match({ a: shared, b: shared }, '__proto__')).toEqual({ matched: false, truncated: false });
  });

  it('answers no for anything without keys', () => {
    for (const value of [null, undefined, '', '{"__proto__":1}', 42, true]) {
      expect(match(value, '__proto__').matched).toBe(false);
    }
  });
});

describe('deep_key through the adapters', () => {
  const engine = new RuleEngine({ firewall: [POLLUTION_RULE] });

  const post = (body: string, contentType: string, url = 'https://app.test/api/settings') =>
    new Request(url, { method: 'POST', headers: { 'content-type': contentType }, body });

  const nodeRequest = (body: string, contentType: string, url = '/api/settings') =>
    fromNodeRequest({ method: 'POST', url, headers: { 'content-type': contentType } }, body);

  it.each([
    ['JSON', '{"user":{"__proto__":{"isAdmin":true}}}', 'application/json'],
    ['escaped JSON', '{"user":{"\\u005f_proto__":{"isAdmin":true}}}', 'application/json'],
    ['constructor.prototype JSON', '{"a":{"constructor":{"prototype":{"isAdmin":true}}}}', 'application/json'],
    ['JSON without a content type', '{"__proto__":{"isAdmin":true}}', ''],
    ['urlencoded brackets', 'user%5B__proto__%5D%5BisAdmin%5D=true', 'application/x-www-form-urlencoded'],
    ['urlencoded literal brackets', 'user[__proto__][isAdmin]=true', 'application/x-www-form-urlencoded'],
    ['urlencoded encoded name', 'a[%5F%5Fproto%5F%5F][x]=1', 'application/x-www-form-urlencoded'],
    ['urlencoded constructor', 'a[constructor][prototype][isAdmin]=1', 'application/x-www-form-urlencoded'],
    ['urlencoded dot path', 'settings.__proto__.isAdmin=1', 'application/x-www-form-urlencoded'],
    ['multipart field', '--b\r\ncontent-disposition: form-data; name="a[__proto__][x]"\r\n\r\n1\r\n--b--', 'multipart/form-data; boundary=b'],
    ['multipart bare name', '--b\r\ncontent-disposition: form-data; name="__proto__"\r\n\r\n{"x":1}\r\n--b--', 'multipart/form-data; boundary=b'],
    ['multipart constructor', '--b\r\ncontent-disposition: form-data; name="constructor[prototype][x]"\r\n\r\n1\r\n--b--', 'multipart/form-data; boundary=b'],
  ])('blocks %s on Fetch and Node', async (_label, body, contentType) => {
    expect(engine.evaluate(await fromFetchRequest(post(body, contentType))).blocked).toBe(true);
    expect(engine.evaluate(nodeRequest(body, contentType)).blocked).toBe(true);
  });

  it.each([
    '/api/settings?a[__proto__][x]=1',
    '/api/settings?a%5Bconstructor%5D%5Bprototype%5D%5Bx%5D=1',
    '/api/settings?__proto__.x=1',
  ])('blocks the query string %s', async (url) => {
    expect(engine.evaluate(await fromFetchRequest(new Request(`https://app.test${url}`)))).toMatchObject({ blocked: true });
    expect(engine.evaluate(fromNodeRequest({ method: 'GET', url })).blocked).toBe(true);
  });

  it('blocks a body an Express parser already produced', () => {
    // body-parser's JSON is JSON.parse, so the key is an own property exactly as on the adapters.
    const req = { method: 'POST', url: '/x', headers: {}, body: JSON.parse('{"__proto__":{"x":1}}') };
    expect(engine.evaluate(req).blocked).toBe(true);
  });

  it('reads a text body a host parser left as a string the way the adapters read it', () => {
    // A text parser (express.text, bodyParser.text) hands the handler the string, which the handler then
    // reads as JSON. The Node and Fetch adapters already read a text/plain body as JSON; a host-parsed
    // string has to be read the same way.
    const text = (body: string) => ({ method: 'POST', url: '/x', headers: { 'content-type': 'text/plain' }, body });
    expect(engine.evaluate(text('{"__proto__":{"x":1}}')).blocked).toBe(true);
    expect(engine.evaluate(text('{"a":{"constructor":{"prototype":{"x":1}}}}')).blocked).toBe(true);
    expect(engine.evaluate(text('[{"__proto__":{"x":1}}]')).blocked).toBe(true);
    expect(engine.evaluate(text('{"constructor":"Volvo","note":"__proto__"}')).blocked).toBe(false);
    expect(engine.evaluate(text('just {"__proto__" text that is not JSON')).blocked).toBe(false);
    expect(engine.evaluate(text('"__proto__"')).blocked).toBe(false);
  });

  it('reads a JSON value inside a field once json_decode says so', () => {
    const rule = {
      id: 'synthetic-field-pollution',
      rule_v2: [{ parameter: 'post.payload', mutations: ['json_decode'], match: { type: 'deep_key', key: '__proto__' } }],
    };
    const fieldEngine = new RuleEngine({ firewall: [rule] });
    const body = new URLSearchParams({ payload: '{"__proto__":{"x":1}}' }).toString();
    expect(fieldEngine.evaluate(nodeRequest(body, 'application/x-www-form-urlencoded')).blocked).toBe(true);
    const benign = new URLSearchParams({ payload: '{"constructor":"x"}' }).toString();
    expect(fieldEngine.evaluate(nodeRequest(benign, 'application/x-www-form-urlencoded')).blocked).toBe(false);
  });

  it('reports a bound it reached rather than passing silently', () => {
    let body: any = {};
    let at = body;
    for (let i = 0; i < 1200; i++) {
      at.n = {};
      at = at.n;
    }
    const result = engine.evaluate({ method: 'POST', url: '/x', headers: {}, body });
    expect(result.blocked).toBe(false);
    expect(result.skips).toContain('container-cap');
  });

  it('reports a bound only the key walk reached', () => {
    // A host parser can hand over a cyclic object. The normalizer copies a cycle without reaching a bound;
    // the key walk follows it to its depth bound, and that is reported as its own.
    const body: any = { a: {} };
    body.a.back = body;
    const result = engine.evaluate({ method: 'POST', url: '/x', headers: {}, body });
    expect(result.blocked).toBe(false);
    expect(result.skips).toEqual(['container-cap']);
    const withoutRule = new RuleEngine({ firewall: [{ id: 'other', rule_v2: [{ parameter: 'post.q', match: { type: 'contains', value: 'x' } }] }] });
    expect(withoutRule.evaluate({ method: 'POST', url: '/x', headers: {}, body }).skips).toBeUndefined();
  });
});

describe('deep_key in the contract', () => {
  it('accepts the generic rule', () => {
    expect(validateBundle({ firewall: [POLLUTION_RULE] }).rejected).toEqual([]);
    expect(parameterProblem('body')).toBeNull();
    expect(parameterProblem('query')).toBeNull();
    expect(parameterProblem('body.x')).toMatch(/takes no key/);
  });

  it.each([
    [{ type: 'deep_key' }, /exactly one of "key" or "key_regex"/],
    [{ type: 'deep_key', key: '' }, /non-empty string/],
    [{ type: 'deep_key', key: [] }, /non-empty string/],
    [{ type: 'deep_key', key: 'a..b' }, /empty path segment/],
    [{ type: 'deep_key', key: '.a' }, /empty path segment/],
    [{ type: 'deep_key', key: 'a[b]' }, /brackets/],
    [{ type: 'deep_key', key: 'a.b.c.d.e.f.g.h.i' }, /more than 8 path segments/],
  ])('refuses %j', (m, reason) => {
    expect(matchProblem(m, 'body')).toMatch(reason);
  });
});

describe('deep_key reaches every spelling a key-path parser reads', () => {
  const engine = new RuleEngine({ firewall: [POLLUTION_RULE] });
  const nodeRequest = (body: string, contentType: string, url = '/api/settings') =>
    fromNodeRequest({ method: 'POST', url, headers: { 'content-type': contentType } }, body);

  it('finds a key nested deeper than the normalizer reaches', async () => {
    // A recursive merge follows the parsed value to any depth, so the search has to as well.
    const text = '{"a":'.repeat(1500) + '{"__proto__":{"x":1}}' + '}'.repeat(1500);
    expect(engine.evaluate(nodeRequest(text, 'application/json')).blocked).toBe(true);
    const fetched = await fromFetchRequest(new Request('https://app.test/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: text }));
    expect(engine.evaluate(fetched).blocked).toBe(true);
  });

  it('searches every container a body under the adapter cap can hold', () => {
    // One byte per nesting level is the densest structure JSON can spell.
    const n = 524_000;
    const text = '['.repeat(n) + '{"__proto__":{"x":1}}' + ']'.repeat(n);
    expect(text.length).toBeLessThan(1024 * 1024);
    const result = engine.evaluate(nodeRequest(text, 'application/json'));
    expect(result.blocked).toBe(true);
  });

  it('still finds a key in a host-parsed body larger than the walk budget', () => {
    // A host parser with a raised size limit hands over more containers than the walk reads one by one.
    const body = JSON.parse(`[{"__proto__":{"x":1}},${'{},'.repeat(2_100_000)}{}]`);
    const result = engine.evaluate({ method: 'POST', url: '/x', headers: {}, body });
    expect(result.blocked).toBe(true);
    expect(result.skips).toContain('container-cap');
    const benign = JSON.parse(`[${'{"a":1},'.repeat(1_100_000)}{"constructor":"x"}]`);
    expect(engine.evaluate({ method: 'POST', url: '/x', headers: {}, body: benign }).blocked).toBe(false);
  }, 60_000);

  it.each([
    'a["__proto__"][x]=1',
    "a['__proto__'][x]=1",
    'a["constructor"]["prototype"][x]=1',
    "a['constructor'].prototype[x]=1",
    'a["__pro\\to__"][x]=1',
  ])('reads a quoted bracket segment: %s', (body) => {
    expect(engine.evaluate(nodeRequest(body, 'application/x-www-form-urlencoded')).blocked).toBe(true);
  });

  it('leaves quoted names that spell nothing alone', () => {
    for (const body of ['a["name"]=1', "a['proto']=1", 'a["constructor"]=1', 'q="__proto"']) {
      expect(engine.evaluate(nodeRequest(body, 'application/x-www-form-urlencoded')).blocked, body).toBe(false);
    }
  });

  it('reads the field name of an uploaded file part', async () => {
    const body = '--b\r\ncontent-disposition: form-data; name="__proto__[x]"; filename="a.txt"\r\ncontent-type: text/plain\r\n\r\nhi\r\n--b--\r\n';
    const contentType = 'multipart/form-data; boundary=b';
    expect(engine.evaluate(nodeRequest(body, contentType)).blocked).toBe(true);
    const fetched = await fromFetchRequest(new Request('https://app.test/upload', { method: 'POST', headers: { 'content-type': contentType }, body }));
    expect(engine.evaluate(fetched).blocked).toBe(true);
    // A host upload parser's own shapes: keyed by field name, or a list of parts naming theirs.
    for (const files of [{ 'a[__proto__][x]': { name: 'a.txt' } }, [{ fieldname: 'constructor[prototype][x]', originalname: 'a.txt' }]]) {
      expect(engine.evaluate({ method: 'POST', url: '/upload', headers: {}, body: {}, files }).blocked).toBe(true);
    }
    const benign = '--b\r\ncontent-disposition: form-data; name="avatar"; filename="__proto__.png"\r\ncontent-type: image/png\r\n\r\nconstructor.prototype\r\n--b--\r\n';
    expect(engine.evaluate(nodeRequest(benign, contentType)).blocked).toBe(false);
  });

  it('reads the query string as sent when a host parser dropped a key from its object', () => {
    // An extended query parser leaves prototype keys out of `req.query`; another parser in the same app
    // can still read the string.
    for (const url of ['/x?a[__proto__][x]=1', '/x?a%5Bconstructor%5D%5Bprototype%5D%5Bx%5D=1']) {
      const req = { method: 'GET', url, originalUrl: url, headers: {}, query: {}, rawHeaders: ['Host', 'app.test'] };
      expect(engine.evaluate(req).blocked, url).toBe(true);
    }
    // A fragment is not part of the query string.
    const fragment = '/x?q=1#&__proto__[x]=1';
    expect(engine.evaluate({ method: 'GET', url: fragment, originalUrl: fragment, headers: {}, query: { q: '1' }, rawHeaders: [] }).blocked).toBe(false);
    const benign = { method: 'GET', url: '/x?constructor=Volvo&q=__proto', originalUrl: '/x?constructor=Volvo&q=__proto', headers: {}, query: { constructor: 'Volvo', q: '__proto' } };
    expect(engine.evaluate(benign).blocked).toBe(false);
  });

  it('adds no leaves for a scalar matcher to read', () => {
    const rule = { id: 'leaf', rule_v2: [{ parameter: ['body', 'query'], match: { type: 'equals', value: '' } }] };
    const leafEngine = new RuleEngine({ firewall: [rule] });
    const req = { method: 'POST', url: '/x?a=b', originalUrl: '/x?a=b', headers: {}, query: { a: 'b' }, body: { c: 'd' }, files: { upload: { name: 'f' } } };
    expect(leafEngine.evaluate(req).blocked).toBe(false);
  });
});
