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

  it('does not run a getter', () => {
    let ran = false;
    const value = {};
    Object.defineProperty(value, 'constructor', { enumerable: true, get() { ran = true; return { prototype: {} }; } });
    expect(match(value, 'constructor.prototype').matched).toBe(false);
    expect(ran).toBe(false);
  });

  it('stops at its depth bound and says so', () => {
    let deep: any = { __proto__x: 0 };
    let tail = deep;
    for (let i = 0; i < 1500; i++) {
      tail.n = {};
      tail = tail.n;
    }
    Object.defineProperty(tail, '__proto__', { value: 1, enumerable: true });
    const result = match(deep, '__proto__');
    expect(result).toEqual({ matched: false, truncated: true });

    let shallow: any = {};
    let at = shallow;
    for (let i = 0; i < 900; i++) {
      at.n = {};
      at = at.n;
    }
    Object.defineProperty(at, '__proto__', { value: 1, enumerable: true });
    expect(match(shallow, '__proto__')).toEqual({ matched: true, truncated: false });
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
    [{ type: 'deep_key' }, /needs "key"/],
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
