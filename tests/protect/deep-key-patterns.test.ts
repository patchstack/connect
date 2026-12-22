import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { deepKeyMatch, RuleEngine } from '../../src/protect/engine/engine.js';
import { fromFetchRequest } from '../../src/protect/engine/fetch.js';
import { fromNodeRequest } from '../../src/protect/engine/node.js';
import { validateBundle } from '../../src/protect/rules/validate.js';
import { matchProblem, ruleContract } from '../../src/protect/rules/contract.js';

/**
 * `deep_key` with a key-name pattern (`key_regex`) and a nested match on the value found at the key
 * (`match`). The advisory shapes these serve:
 *
 * - a key name carrying an identifier delimiter into a query builder that writes keys out as column
 *   names (a backtick, or anything outside a column-name alphabet, in a body or query key);
 * - a field name whose bracket index is large enough to make a form parser allocate a huge sparse array;
 * - a document `type` whose VALUE names a prototype member, used as a lookup-table key;
 * - a declared length far beyond anything the body could carry.
 */

const engineFor = (match: Record<string, unknown>, parameter: unknown = ['body', 'query']) =>
  new RuleEngine({ firewall: [{ id: 'probe', phase: 'request', action: 'block', rule_v2: [{ parameter, match }] }] });

const json = (body: unknown, url = '/api/x') =>
  fromNodeRequest({ method: 'POST', url, headers: { 'content-type': 'application/json' } }, JSON.stringify(body));
const form = (body: string, url = '/api/x') =>
  fromNodeRequest({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' } }, body);
const multipart = (name: string) =>
  fromNodeRequest(
    { method: 'POST', url: '/upload', headers: { 'content-type': 'multipart/form-data; boundary=b' } },
    `--b\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n1\r\n--b--\r\n`,
  );

describe('deep_key key_regex', () => {
  const backtick = engineFor({ type: 'deep_key', key_regex: '/`/' });

  it('matches a key name anywhere in the body by pattern', () => {
    expect(backtick.evaluate(json({ name: 'a', 'role` = 1, `x': 'y' })).blocked).toBe(true);
    expect(backtick.evaluate(json({ user: { profile: [{ 'a`b': 1 }] } })).blocked).toBe(true);
    expect(backtick.evaluate(form('a%60b=1')).blocked).toBe(true);
    expect(backtick.evaluate(json({ name: 'value with ` in it', role: 'user' })).blocked).toBe(false);
  });

  it('matches query string key names', () => {
    const column = engineFor({ type: 'deep_key', key_regex: '/[^A-Za-z0-9_]/' }, 'query');
    expect(column.evaluate(fromNodeRequest({ method: 'GET', url: '/api/article?id)%20OR%201=1--=1' })).blocked).toBe(true);
    expect(column.evaluate(fromNodeRequest({ method: 'GET', url: '/api/article?page=1&pageSize=20&status=publish' })).blocked).toBe(false);
  });

  it('tests each segment of a bracket or dot field name, and the name as written', () => {
    const index = engineFor({ type: 'deep_key', key_regex: '/^\\d{7,}$/' });
    expect(index.evaluate(form('items[4294967294]=a&items[x]=b')).blocked).toBe(true);
    expect(index.evaluate(multipart('items[4294967294]')).blocked).toBe(true);
    expect(index.evaluate(form('items[0]=a&items[12]=b&order=1234567890')).blocked).toBe(false);
    // The whole name is also a candidate, so an anchored pattern can address it.
    const whole = engineFor({ type: 'deep_key', key_regex: '/^a\\[b\\]$/' });
    expect(whole.evaluate(form('a[b]=1')).blocked).toBe(true);
  });

  it('reads the names of uploaded file parts and the query as sent', async () => {
    const odd = engineFor({ type: 'deep_key', key_regex: '/`/' });
    const body = '--b\r\ncontent-disposition: form-data; name="f`x"; filename="a.txt"\r\n\r\nhi\r\n--b--\r\n';
    const fetched = await fromFetchRequest(new Request('https://app.test/u', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b' }, body }));
    expect(odd.evaluate(fetched).blocked).toBe(true);
    const url = '/x?a%60b=1';
    expect(odd.evaluate({ method: 'GET', url, originalUrl: url, headers: {}, query: {}, rawHeaders: [] }).blocked).toBe(true);
  });

  it('ignores a g or y flag rather than carrying lastIndex between keys', () => {
    const sticky = engineFor({ type: 'deep_key', key_regex: '/^x/g' });
    expect(sticky.evaluate(json({ xa: 1, xb: 2 })).blocked).toBe(true);
    expect(deepKeyMatch({ a: 1, xb: 1 }, { paths: [], keyPattern: /^x/g, valueMatch: null }).matched).toBe(true);
  });

  it('runs no getter and reads no prototype', () => {
    let ran = false;
    const body: Record<string, unknown> = {};
    Object.defineProperty(body, 'safe', { enumerable: true, get() { ran = true; return { 'a`b': 1 }; } });
    const spec = { paths: [], keyPattern: /`/, valueMatch: null };
    expect(deepKeyMatch(body, spec).matched).toBe(false);
    expect(deepKeyMatch(Object.create({ 'a`b': 1 }), spec).matched).toBe(false);
    expect(ran).toBe(false);
  });

  it('past its budget scans names with the same pattern, never narrower than the walk', () => {
    const spec = { paths: [], keyPattern: /`/, valueMatch: null };
    expect(deepKeyMatch([{ a: { 'x`y': 1 } }, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([{ a: { 'x[y`]': 1 } }, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([{ a: { xy: '`' } }, {}, {}, {}], spec, 2)).toEqual({ matched: false, truncated: true });
    const segment = { paths: [], keyPattern: /^proto$/, valueMatch: null };
    // The walk tests the unquoted bracket segment; so does the scan.
    expect(deepKeyMatch({ 'a["proto"]': 1 }, segment)).toEqual({ matched: true, truncated: false });
    expect(deepKeyMatch([{ 'a["proto"]': 1 }, {}, {}, {}], segment, 2)).toEqual({ matched: true, truncated: true });
  });

  it('past its budget reads only the elements a sparse array holds, not every slot up to its length', () => {
    const spec = { paths: [], keyPattern: /`/, valueMatch: null };
    const sparse: unknown[] = [];
    sparse.length = 300_000_000;
    sparse[5] = {};
    sparse[299_999_999] = { 'x`y': 1 };
    const started = performance.now();
    expect(deepKeyMatch([sparse, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    expect(performance.now() - started).toBeLessThan(500);
    // An index property the walk would read is read by the scan too, enumerable or not.
    const hidden: unknown[] = [{}, {}];
    Object.defineProperty(hidden, 1, { value: { 'x`y': 1 }, enumerable: false });
    expect(deepKeyMatch([hidden, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
  });

  it('reports a key-name scan that reached its own bound as incomplete, not as no match', () => {
    const spec = { paths: [['__proto__']], keyPattern: null, valueMatch: null };
    const wide = Array.from({ length: 50 }, (_, i) => ({ [`k${i}`]: { [`n${i}`]: 1 } }));
    // Read last: the scan takes the array's elements from the end.
    wide.unshift({ ['__proto__']: 1 } as never);
    expect(deepKeyMatch(wide, spec, 2, 10)).toEqual({ matched: false, truncated: true, incomplete: true });
    // Within the bound, the scan answers as before.
    expect(deepKeyMatch(wide, spec, 2, 1000)).toMatchObject({ matched: true, truncated: true });
    expect(deepKeyMatch(wide, spec, 2, 1000).incomplete).toBeUndefined();
    // An array holding more elements than the bound ends the scan as incomplete.
    const dense = [Array.from({ length: 5000 }, () => 0), {}, {}, {}];
    expect(deepKeyMatch(dense, spec, 2, 1000)).toEqual({ matched: false, truncated: true, incomplete: true });
  });

  it('reads an array whose length fits the bound slot by slot, as the walk does', () => {
    // A host-built Proxy that lists no elements still has its slots read.
    const proxy = new Proxy([{ ['__proto__']: { x: 1 } }], { ownKeys: () => ['length'] });
    const spec = { paths: [['__proto__']], keyPattern: null, valueMatch: null };
    expect(deepKeyMatch([proxy], spec)).toEqual({ matched: true, truncated: false });
    expect(deepKeyMatch([proxy, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
  });
});

describe('deep_key with a nested match on the value', () => {
  const protoType = engineFor({
    type: 'deep_key',
    key: 'type',
    match: { type: 'in_array', value: ['__proto__', 'constructor', 'prototype'] },
  });

  it('matches only when the value at the key satisfies the nested match', () => {
    expect(protoType.evaluate(json({ data: { type: '__proto__', id: 'polluted', attributes: { x: 1 } } })).blocked).toBe(true);
    expect(protoType.evaluate(json({ data: { type: 'articles' }, included: [{ type: 'constructor', id: 'x' }] })).blocked).toBe(true);
    expect(protoType.evaluate(json({ data: { type: 'articles', id: '1', attributes: { title: '__proto__' } } })).blocked).toBe(false);
    expect(protoType.evaluate(json({ data: { kind: '__proto__' } })).blocked).toBe(false);
  });

  it('reads scalars inside arrays held at the key, as a property-key coercion reads them', () => {
    // `models[["__proto__"]]` is `models["__proto__"]`.
    expect(protoType.evaluate(json({ data: { type: ['__proto__'] } })).blocked).toBe(true);
    expect(protoType.evaluate(json({ data: { type: [['prototype']] } })).blocked).toBe(true);
    // An object at the key coerces to "[object Object]", never a member name.
    expect(protoType.evaluate(json({ data: { type: { name: '__proto__' } } })).blocked).toBe(false);
  });

  it('follows a dot path to the value, across levels and inside field names', () => {
    const nested = engineFor({ type: 'deep_key', key: 'data.type', match: { type: 'equals', value: '__proto__' } });
    expect(nested.evaluate(json({ data: { type: '__proto__' } })).blocked).toBe(true);
    expect(nested.evaluate(form('data[type]=__proto__')).blocked).toBe(true);
    expect(nested.evaluate(form('x[data][type]=__proto__')).blocked).toBe(true);
    // The path ends before the name does: the value at `data.type` is a container, not this string.
    expect(nested.evaluate(form('data[type][x]=__proto__')).blocked).toBe(false);
    expect(nested.evaluate(json({ data: { kind: '__proto__' }, type: '__proto__' })).blocked).toBe(false);
  });

  it('reads an explicit array index after the key as a position in the value, as qs and unflatten do', () => {
    const role = engineFor({ type: 'deep_key', key: 'role', match: { type: 'equals', value: 'admin' } });
    for (const body of ['role[0]=admin', 'role.0=admin', 'role[]=admin', 'u[role][1][0]=admin']) {
      expect(role.evaluate(form(body)).blocked, body).toBe(true);
    }
    expect(role.evaluate(form('role[x]=admin')).blocked).toBe(false);
    const pattern = engineFor({ type: 'deep_key', key_regex: '/^role$/', match: { type: 'equals', value: 'admin' } });
    expect(pattern.evaluate(form('role[0]=admin')).blocked).toBe(true);
    expect(pattern.evaluate(form('role[x]=admin')).blocked).toBe(false);
  });

  it('compiles a nested regex once, not per value', () => {
    const spec = { paths: [['a']], keyPattern: null, valueMatch: { type: 'regex', value: '/^x/' } };
    // Counts every call of the RegExp constructor while the walk runs; a regex literal never reaches it.
    const compilations = (values: number) => {
      const NativeRegExp = globalThis.RegExp;
      let count = 0;
      globalThis.RegExp = new Proxy(NativeRegExp, {
        construct(target, args) {
          count++;
          return Reflect.construct(target, args);
        },
        apply(target, self, args) {
          count++;
          return Reflect.apply(target, self, args);
        },
      });
      try {
        expect(deepKeyMatch({ a: Array(values).fill('zzzz') }, spec).matched).toBe(false);
      } finally {
        globalThis.RegExp = NativeRegExp;
      }
      return count;
    };
    compilations(1); // the pattern's safety verdict is cached on first sight
    const one = compilations(1);
    expect(one).toBeGreaterThan(0);
    expect(compilations(10_000)).toBe(one);
  });

  it('never matches with a nested match the engine cannot run', () => {
    const unnestable = engineFor({ type: 'deep_key', key: 'type', match: { type: 'isset' } });
    expect(unnestable.evaluate(json({ type: '__proto__' })).blocked).toBe(false);
  });

  it('compares numbers, for a declared length far beyond the body', () => {
    const length = engineFor({ type: 'deep_key', key: 'l', match: { type: 'more_than', value: 1_000_000 } });
    expect(length.evaluate(json({ t: 15, i: 0, l: 4294967295, a: [], f: 0 })).blocked).toBe(true);
    expect(length.evaluate(json({ t: 15, i: 0, l: 16, a: [], f: 0 })).blocked).toBe(false);
  });

  it('combines with key_regex', () => {
    const rule = engineFor({ type: 'deep_key', key_regex: '/^(type|kind)$/', match: { type: 'regex', value: '/^(__proto__|constructor|prototype)$/' } });
    expect(rule.evaluate(json({ a: [{ kind: 'prototype' }] })).blocked).toBe(true);
    expect(rule.evaluate(json({ a: [{ kind: 'article' }] })).blocked).toBe(false);
  });

  it('runs no getter on the value', () => {
    let ran = false;
    const value: Record<string, unknown> = {};
    Object.defineProperty(value, 'type', { enumerable: true, get() { ran = true; return '__proto__'; } });
    const spec = { paths: [['type']], keyPattern: null, valueMatch: { type: 'equals', value: '__proto__' } };
    expect(deepKeyMatch({ data: value }, spec).matched).toBe(false);
    const list: unknown[] = ['a'];
    Object.defineProperty(list, 0, { enumerable: true, get() { ran = true; return '__proto__'; } });
    expect(deepKeyMatch({ type: list }, spec).matched).toBe(false);
    expect(ran).toBe(false);
  });

  it('past its budget still checks the value at the key, never the key alone', () => {
    const spec = { paths: [['type']], keyPattern: null, valueMatch: { type: 'equals', value: '__proto__' } };
    expect(deepKeyMatch([{ a: { type: 'article' } }, {}, {}, {}], spec, 2)).toEqual({ matched: false, truncated: true });
    expect(deepKeyMatch([{ a: { type: '__proto__' } }, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    // The value is read as the walk reads it: in arrays at any depth, and as the field a bracket name holds.
    expect(deepKeyMatch([{ a: { type: [['__proto__']] } }, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([{ 'a[type][0]': '__proto__' }, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([{ 'a[type][x]': '__proto__' }, {}, {}, {}], spec, 2)).toEqual({ matched: false, truncated: true });
    // A path spelled across levels is followed to the value at its end.
    const nested = { paths: [['data', 'type']], keyPattern: null, valueMatch: { type: 'equals', value: '__proto__' } };
    expect(deepKeyMatch([{ data: { type: 'article' } }, {}, {}, {}], nested, 2)).toEqual({ matched: false, truncated: true });
    expect(deepKeyMatch([{ data: { type: '__proto__' } }, {}, {}, {}], nested, 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([{ data: { x: 1 }, type: '__proto__' }, {}, {}, {}], nested, 2)).toEqual({ matched: false, truncated: true });
  });

  it('past its budget checks the value at a key found by pattern', () => {
    const spec = { paths: [], keyPattern: /^(type|kind)$/, valueMatch: { type: 'equals', value: 'prototype' } };
    expect(deepKeyMatch([{ a: { kind: 'article' } }, {}, {}, {}], spec, 2)).toEqual({ matched: false, truncated: true });
    expect(deepKeyMatch([{ a: { kind: 'article' }, b: { type: 'prototype' } }, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([{ 'a[kind]': 'prototype' }, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([{ 'a[kind][x]': 'prototype' }, {}, {}, {}], spec, 2)).toEqual({ matched: false, truncated: true });
  });

  it('reports a value it could not read within the scan bound as incomplete, not as a match', () => {
    const spec = { paths: [['type']], keyPattern: null, valueMatch: { type: 'equals', value: '__proto__' } };
    const value = [{ type: [...Array.from({ length: 50 }, () => 'x'), '__proto__'] }, {}, {}, {}];
    expect(deepKeyMatch(value, spec, 2, 20)).toEqual({ matched: false, truncated: true, incomplete: true });
    expect(deepKeyMatch(value, spec, 2, 1000)).toEqual({ matched: true, truncated: true });
  });

  it('past its budget reads quoted bracket names and shared or cyclic values once', () => {
    const spec = { paths: [['type']], keyPattern: null, valueMatch: { type: 'equals', value: '__proto__' } };
    expect(deepKeyMatch([{ 'a["type"]': '__proto__' }, {}, {}, {}], spec, 2)).toEqual({ matched: true, truncated: true });
    expect(deepKeyMatch([{ 'a["type"]': 'article' }, {}, {}, {}], spec, 2)).toEqual({ matched: false, truncated: true });
    // An array that holds itself, which only a host can build, is read once and its value still found.
    const cyclic: unknown[] = ['__proto__'];
    cyclic.push(cyclic);
    expect(deepKeyMatch({ type: cyclic }, spec, 2)).toEqual({ matched: true, truncated: true });
    const loop: unknown[] = ['article'];
    loop.push(loop);
    expect(deepKeyMatch({ type: loop }, spec, 2)).toEqual({ matched: false, truncated: true });
    // One array under many keys is checked once, not once per key.
    const shared = Array.from({ length: 1000 }, () => 'article');
    const many = Array.from({ length: 1000 }, () => ({ type: shared }));
    expect(deepKeyMatch(many, spec, 2, 20_000)).toEqual({ matched: false, truncated: true });
  });

  it('reports a path continuation it could not finish within the scan bound as incomplete', () => {
    const spec = { paths: [['data', 'type']], keyPattern: null, valueMatch: { type: 'equals', value: '__proto__' } };
    const data: Record<string, unknown> = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 1]));
    data.type = '__proto__';
    expect(deepKeyMatch([{ data }, {}, {}, {}], spec, 2, 50)).toEqual({ matched: false, truncated: true, incomplete: true });
    expect(deepKeyMatch([{ data }, {}, {}, {}], spec, 2, 1000)).toEqual({ matched: true, truncated: true });
  });

  it('decides a request that reaches the walk budget by the value at the key', () => {
    const rule = engineFor({ type: 'deep_key', key: 'type', match: { type: 'equals', value: '__proto__' } }, 'body');
    // A cyclic object, which only a host parser can hand over, reaches the walk's budget.
    const cyclic = (type: string) => {
      const body: any = { data: { type } };
      body.data.back = body;
      return { method: 'POST', url: '/x', headers: {}, body };
    };
    const ordinary = rule.evaluate(cyclic('article'));
    expect(ordinary.blocked).toBe(false);
    expect(ordinary.skips).toEqual(['container-cap']);
    expect(rule.evaluate(cyclic('__proto__')).blocked).toBe(true);
  });

  it('spends the walk budget on the values it reads and reports reaching it', () => {
    const spec = { paths: [['type']], keyPattern: null, valueMatch: { type: 'equals', value: '__proto__' } };
    const value = { type: Array.from({ length: 50 }, () => 'x') };
    expect(deepKeyMatch(value, spec, 20).truncated).toBe(true);
  });

  it('keeps the walk linear when keys nest under keys', () => {
    // Each matched key reads the arrays at it, never the objects: a value is read once per key above it at
    // most, and objects stop that read.
    let body: any = { type: 'x' };
    for (let i = 0; i < 20_000; i++) body = { type: [body, 'y'] };
    const spec = { paths: [['type']], keyPattern: null, valueMatch: { type: 'equals', value: '__proto__' } };
    const started = performance.now();
    expect(deepKeyMatch(body, spec)).toEqual({ matched: false, truncated: false });
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('deep_key patterns in the contract', () => {
  it('accepts key_regex and a nested match', () => {
    for (const match of [
      { type: 'deep_key', key_regex: '/`/' },
      { type: 'deep_key', key: 'type', match: { type: 'in_array', value: ['__proto__'] } },
      { type: 'deep_key', key_regex: '/^l$/', match: { type: 'more_than', value: 1000 } },
    ]) {
      expect(matchProblem(match, 'body'), JSON.stringify(match)).toBeNull();
      const { rejected } = validateBundle({ firewall: [{ id: 'r', rule_v2: [{ parameter: ['body', 'query'], match }] }] });
      expect(rejected, JSON.stringify(match)).toEqual([]);
    }
  });

  it.each([
    [{ type: 'deep_key' }, /exactly one of "key" or "key_regex"/],
    [{ type: 'deep_key', key: 'a', key_regex: '/a/' }, /exactly one of "key" or "key_regex"/],
    [{ type: 'deep_key', key_regex: 'a' }, /delimited pattern/],
    [{ type: 'deep_key', key_regex: '' }, /non-empty string/],
    [{ type: 'deep_key', key: 'a', match: 'x' }, /operand "match" must be/],
    [{ type: 'deep_key', key: 'a', match: { type: 'deep_key', key: 'b' } }, /cannot nest "deep_key"/],
    [{ type: 'deep_key', key: 'a', match: { type: 'isset' } }, /cannot nest "isset"/],
    [{ type: 'deep_key', key: 'a', match: { type: 'array_key_value', key: 'b', match: { type: 'equals', value: 1 } } }, /cannot nest "array_key_value"/],
  ])('refuses %j', (m, reason) => {
    expect(matchProblem(m, 'body')).toMatch(reason);
  });

  it('refuses an unsafe or oversized key pattern at the gate', () => {
    const reason = (key_regex: string) =>
      validateBundle({ firewall: [{ id: 'r', rule_v2: [{ parameter: 'body', match: { type: 'deep_key', key_regex } }] }] }).rejected[0]?.reason;
    expect(reason('/(a+)+$/')).toMatch(/unsafe/);
    expect(reason(`/${'a'.repeat(2000)}/`)).toMatch(/longer than/);
    expect(reason('/a/')).toBeUndefined();
  });

  it('refuses an unsafe pattern in the nested match at the gate', () => {
    const { rejected } = validateBundle({ firewall: [{ id: 'r', rule_v2: [{ parameter: 'body', match: { type: 'deep_key', key: 'a', match: { type: 'regex', value: '/(a+)+$/' } } }] }] });
    expect(rejected[0]?.reason).toMatch(/unsafe/);
  });

  it('leaves no match type unclassified between what may nest and what the engine refuses to nest', async () => {
    const { MATCH_TYPES, MATCH_OPERANDS } = await import('../../src/protect/rules/contract.js');
    const engine = readFileSync(new URL('../../src/protect/engine/engine.js', import.meta.url), 'utf8');
    const refused = /const DEEP_KEY_UNNESTABLE = new Set\(\[([^\]]*)\]/.exec(engine)?.[1] ?? '';
    const refusedTypes = [...refused.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    const nestable = (MATCH_OPERANDS.deep_key as { nested_match_types: string[] }).nested_match_types;
    expect([...nestable, ...refusedTypes].sort()).toEqual([...MATCH_TYPES].sort());
  });

  it('publishes the operands and what may nest', () => {
    const published = ruleContract().match_operands.deep_key as Record<string, unknown>;
    expect(published.required).toEqual([]);
    expect(published.one_of).toEqual(['key', 'key_regex']);
    expect(published.shapes).toMatchObject({ key: 'string-or-string-list', key_regex: 'regex-literal', match: 'object' });
    expect(published.nested_match_types).toContain('in_array');
    expect(published.nested_match_types).not.toContain('deep_key');
    expect(JSON.parse(readFileSync(new URL('../../rule-contract.json', import.meta.url), 'utf8')).match_operands.deep_key).toEqual(published);
  });

  it('is refused by a 2.13 guard, which does not know deep_key at all', () => {
    const previous = JSON.parse(readFileSync(new URL('./fixtures/rule-contract-2.13.json', import.meta.url), 'utf8'));
    expect(previous.match_types).not.toContain('deep_key');
    expect(previous.match_operands.deep_key).toBeUndefined();
  });
});
