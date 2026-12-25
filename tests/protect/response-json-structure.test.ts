import { describe, expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';

// A text-span rewrite of a JSON response may change string values only. Anything that would leave the
// document invalid, or change its keys, containers or other values, withholds the response instead.

const rules = { firewall: [], whitelists: [], whitelist_keys: {} };

const spanRule = (id: string, match: object) => ({
  id, phase: 'response', action: 'redact',
  rule_v2: [{ parameter: 'response.body', match }],
});

async function rewrite(doc: string, responseRules: object[], options: Record<string, unknown> = {}) {
  const protection: any = await createProtection({ mode: 'block', rules, responseRules, ...options });
  const response = await protection.screenResponse(new Response(doc, { headers: { 'content-type': 'application/json' } }));
  return { status: response.status, text: await response.text() };
}

describe('a span rewrite inside a JSON document', () => {
  it('withholds a mask that puts a raw control character into a string', async () => {
    const out = await rewrite('{"note":"SAMPLE"}', [spanRule('value', { type: 'contains', value: 'SAMPLE' })], { maskWith: 'line\nbreak' });
    expect(out.status).toBe(500);
  });

  it('withholds a rewrite that leaves whitespace JSON does not allow between tokens', async () => {
    const out = await rewrite('{"a":"x" ,"b":"y"}', [spanRule('gap', { type: 'regex', value: '/ ,/' })], { maskWith: ' ,' });
    expect(out.status).toBe(500);
  });

  it('allows a rewrite that only changes whitespace JSON allows', async () => {
    const out = await rewrite('{"a":"x" ,"b":"y"}', [spanRule('gap', { type: 'regex', value: '/ ,/' })], { maskWith: '\t,' });
    expect(out.status).toBe(200);
    expect(out.text).toBe('{"a":"x"\t,"b":"y"}');
  });

  // A non-ASCII escape, which screening leaves escaped, so the rewrite reaches the escape itself.
  it('withholds a rewrite that breaks a unicode escape', async () => {
    const out = await rewrite('{"a":"\\u00e9BC"}', [spanRule('escape', { type: 'contains', value: '00e9' })], { maskWith: 'zzzz' });
    expect(out.status).toBe(500);
  });

  it('allows a rewrite that keeps a unicode escape well formed', async () => {
    const out = await rewrite('{"a":"\\u00e9BC"}', [spanRule('escape', { type: 'contains', value: '00e9' })], { maskWith: '00e8' });
    expect(out.status).toBe(200);
    expect(JSON.parse(out.text)).toEqual({ a: '\u00e8BC' });
  });

  it('allows a key spelled with different escapes when it still names the same member', async () => {
    const out = await rewrite('{"\\u0061":"v"}', [spanRule('key', { type: 'contains', value: '\\u0061' })], { maskWith: 'a' });
    expect(out.status).toBe(200);
    expect(JSON.parse(out.text)).toEqual({ a: 'v' });
  });

  it.each([
    ['a number into another number', '{"value":123}', '23', '45'],
    ['a literal into another literal', '{"value":true}', 'true', 'null'],
  ])('withholds a rewrite that turns %s', async (_label, doc, value, mask) => {
    const out = await rewrite(doc, [spanRule('value', { type: 'contains', value })], { maskWith: mask });
    expect(out.status).toBe(500);
  });

  it('withholds a rewrite that adds tokens after the document', async () => {
    const out = await rewrite('{"a":"b"}', [spanRule('end', { type: 'contains', value: '}' })], { maskWith: '},{}' });
    expect(out.status).toBe(500);
  });

  it('checks each step against the document as the previous rule left it', async () => {
    const doc = '{\n  "first": "SAMPLE_ONE",\n  "count": 12,\n  "second": "SAMPLE_TWO"\n}';
    const out = await rewrite(doc, [
      spanRule('first', { type: 'contains', value: 'SAMPLE_ONE' }),
      {
        id: 'rest', phase: 'response', action: 'redact',
        rule_v2: [
          { parameter: 'response.body', mutations: ['json_decode'], match: { type: 'array_key_value', key: 'count', match: { type: 'isset' } } },
          { parameter: 'response.body', match: { type: 'contains', value: 'SAMPLE_TWO' } },
        ],
      },
    ]);
    expect(out.status).toBe(200);
    expect(JSON.parse(out.text)).toEqual({ first: '[REDACTED]', count: '[REDACTED]', second: '[REDACTED]' });
  });
});

/**
 * Characters read through the string, regex and JSON primitives, counted per call: one for each single
 * character read (`charCodeAt`, `codePointAt`, `charAt`, `at`), the stretch each search covers
 * (`indexOf`, `includes`, `lastIndexOf`, `startsWith`, `endsWith`), the length of each copy (`slice`,
 * `substring`, `substr`, case changes, `trim`), the whole text for `split`, `replace` and `replaceAll`
 * with a string pattern, the text of each `JSON.parse`, and the stretch each `RegExp#exec` covers.
 * `test`, `match`, `matchAll`, `search`, `split` and `replace` with a regex run through `exec`, so they
 * are counted there. Indexing a string (`text[i]`) cannot be counted; the wall-time check below covers it.
 * The same request always gives the same count, whatever the machine's load.
 */
async function charactersRead(run: () => Promise<unknown>): Promise<number> {
  const strings = String.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const { exec } = RegExp.prototype;
  const { parse } = JSON;
  const { indexOf } = strings;
  const saved: Record<string, (...args: unknown[]) => unknown> = {};
  let read = 0;
  const count = (name: string, cost: (text: string, args: unknown[], result: any) => number) => {
    const original = strings[name];
    saved[name] = original;
    strings[name] = function (this: string, ...args: unknown[]) {
      const result = Reflect.apply(original, this, args);
      read += cost(String(this), args, result);
      return result;
    };
  };
  const position = (text: string, from: unknown, fallback: number) =>
    Math.min(text.length, Math.max(0, from === undefined ? fallback : Math.trunc(Number(from)) || 0));
  // A forward search reads from its start to the end of what it found, or to the end of the text.
  const forward = (text: string, [search, from]: unknown[], at: number) =>
    Math.max(1, (at === -1 ? text.length : at + String(search).length) - position(text, from, 0));
  const single = () => 1;
  const copied = (_text: string, _args: unknown[], part: string) => part.length;
  const whole = (text: string, [pattern]: unknown[]) => (typeof pattern === 'string' ? text.length : 0);
  for (const name of ['charCodeAt', 'codePointAt', 'charAt', 'at']) count(name, single);
  for (const name of ['slice', 'substring', 'substr', 'toLowerCase', 'toUpperCase', 'trim']) count(name, copied);
  for (const name of ['split', 'replace', 'replaceAll']) count(name, whole);
  count('indexOf', forward);
  count('includes', (text, args) => forward(text, args, Reflect.apply(indexOf, text, args) as number));
  count('lastIndexOf', (text, [search, from], at: number) =>
    Math.max(1, position(text, from, text.length) + String(search).length - Math.max(at, 0)));
  for (const name of ['startsWith', 'endsWith']) count(name, (_text, [affix]) => String(affix).length);
  RegExp.prototype.exec = function (this: RegExp, input: string) {
    const text = String(input);
    const from = this.global || this.sticky ? this.lastIndex : 0;
    const found = Reflect.apply(exec, this, [text]);
    if (found) read += Math.max(1, found.index + found[0].length - from);
    else read += this.sticky ? 1 : Math.max(1, text.length - from);
    return found;
  };
  JSON.parse = function (text: string, ...args: unknown[]) {
    read += String(text).length;
    return Reflect.apply(parse, JSON, [text, ...args]);
  } as typeof JSON.parse;
  try {
    await run();
  } finally {
    Object.assign(strings, saved);
    RegExp.prototype.exec = exec;
    JSON.parse = parse;
  }
  return read;
}

/**
 * Token tables allocated while lexing JSON: every pass over documents with the same tokens allocates
 * the same number, so the count is a fixed multiple of the passes made.
 */
async function tokenTablesAllocated(run: () => Promise<unknown>): Promise<number> {
  const Tables = globalThis.Int32Array;
  let allocated = 0;
  globalThis.Int32Array = class extends Tables {
    constructor(...args: any[]) {
      super(...(args as [number]));
      allocated++;
    }
  } as Int32ArrayConstructor;
  try {
    await run();
  } finally {
    globalThis.Int32Array = Tables;
  }
  return allocated;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1];

describe('the cost of checking a JSON document', () => {
  const responseRules = Array.from({ length: 5 }, (_, k) =>
    spanRule(`value-${k}`, { type: 'regex', value: `/SAMPLE${k}\\d+/` }));
  const documentOf = (items: number) => JSON.stringify({
    items: Array.from({ length: items }, (_, i) => ({ id: i, value: `SAMPLE${i % 5}${i}` })),
  });
  const screenerOf = async (ruleSet: object[]) => {
    const protection: any = await createProtection({ mode: 'block', rules, responseRules: ruleSet });
    return async (body: string): Promise<string> => {
      const response = await protection.screenResponse(new Response(body, { headers: { 'content-type': 'application/json' } }));
      return response.text();
    };
  };

  it('reads a small multiple of what the same rewrite reads on text that is not JSON', async () => {
    const screen = await screenerOf(responseRules);
    const read = async (body: string) => {
      expect(await screen(body)).toContain('[REDACTED]'); // also compiles and caches the rules' patterns
      return charactersRead(() => screen(body));
    };
    const small = documentOf(750);
    const large = documentOf(3_000);
    const json = await read(large);

    // Compared with the same rules over the same bytes made invalid by one leading character, so the
    // verdict is about what the structure check adds: about three and a half times as much, and over
    // four and a half when every rewrite lexes the document on both sides.
    expect(json / await read('x' + large)).toBeLessThan(4);
    // Four times the document: a check that reads each character a fixed number of times reads about
    // four times as much, a rescan from every token about sixteen.
    expect(json / await read(small)).toBeLessThan(5);
  });

  it('lexes the document once per rewrite, reusing the lexed result of the rewrite before', async () => {
    const body = documentOf(3_000);
    const tables = async (ruleSet: object[]) => {
      const screen = await screenerOf(ruleSet);
      expect(await screen(body)).toContain('[REDACTED]');
      return tokenTablesAllocated(() => screen(body));
    };
    const one = await tables(responseRules.slice(0, 1));
    const all = await tables(responseRules);

    expect(one).toBeGreaterThan(0);
    // One rewrite lexes the document before and after it: two passes. Each further rewrite lexes only
    // its own result, so five rewrites make six passes; lexing both sides of every rewrite makes ten.
    expect(all / one).toBe((responseRules.length + 1) / 2);
  });

  it('takes a small multiple of the wall time of the same rewrite on text that is not JSON', async () => {
    // Backs the read count with work it cannot see, such as indexing a string character by character.
    const screen = await screenerOf(responseRules);
    const body = documentOf(12_000);
    const timed = async (text: string) => {
      const startedAt = performance.now();
      await screen(text);
      return performance.now() - startedAt;
    };
    await timed(body);
    await timed('x' + body);
    const json: number[] = [];
    const text: number[] = [];
    for (let run = 0; run < 7; run++) {
      json.push(await timed(body));
      text.push(await timed('x' + body));
    }
    // The median of seven runs, so a pause in a few of them under load does not decide the verdict.
    expect(median(json) / Math.max(median(text), 0.5)).toBeLessThan(30);
  });

  it('grows linearly when a rewrite leaves a string open over a run of escaped quotes', async () => {
    // The rewrite consumes the closing delimiter, so every escaped quote after the opening one could be
    // mistaken for the start of another string by a scanner that restarts inside it.
    const protection: any = await createProtection({
      mode: 'block', rules, responseRules: [spanRule('tail', { type: 'regex', value: '/SAMPLE\\S*$/' })],
    });
    const timed = async (quotes: number) => {
      const body = '{"a":1,"x":"' + '\\"'.repeat(quotes) + 'SAMPLE"}';
      const startedAt = performance.now();
      const response = await protection.screenResponse(new Response(body, { headers: { 'content-type': 'application/json' } }));
      await response.text();
      expect(response.status).toBe(500);
      return performance.now() - startedAt;
    };
    const best = async (quotes: number) => {
      await timed(quotes);
      return Math.min(await timed(quotes), await timed(quotes), await timed(quotes));
    };
    const small = await best(10_000);
    const large = await best(80_000);

    // Eight times the input: linear work takes about eight times as long, a rescan from every quote
    // about sixty-four. Twenty-four leaves wide room for noise either way.
    expect(large / Math.max(small, 0.5)).toBeLessThan(24);
  });
});
