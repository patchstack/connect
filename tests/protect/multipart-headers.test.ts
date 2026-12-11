import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RuleEngine } from '../../src/protect/engine/engine.js';
import { fromFetchRequest, multipartPartHeaders } from '../../src/protect/engine/fetch.js';
import { fromNodeRequest } from '../../src/protect/engine/node.js';
import { RequestResolver } from '../../src/protect/engine/request.js';
import { validateBundle } from '../../src/protect/rules/validate.js';
import { parameterProblem, SOURCES } from '../../src/protect/rules/contract.js';

/**
 * `multipart.header_names` and `multipart.content_disposition`: each part's header names and its
 * Content-Disposition values as sent. The advisory shapes these serve:
 *
 * - a part header named after a prototype member, which a parser storing header names on a plain object
 *   then reads as an inherited value;
 * - a bare CR or LF inside a Content-Disposition parameter, which a parser that ends header lines only on
 *   CRLF keeps in the field name or filename it hands the application.
 */

const CT = 'multipart/form-data; boundary=b';
const node = (body: string, contentType = CT) =>
  fromNodeRequest({ method: 'POST', url: '/upload', headers: { 'content-type': contentType } }, body);
const fetched = (body: string, contentType = CT) =>
  fromFetchRequest(new Request('https://app.test/upload', { method: 'POST', headers: { 'content-type': contentType }, body }));
const resolve = (req: unknown, parameter: string) => new RequestResolver(req as never).resolve(parameter);

const protoHeader = '--b\r\ncontent-disposition: form-data; name="a"\r\n__proto__: x\r\n\r\n1\r\n--b--\r\n';
const crInName = '--b\r\ncontent-disposition: form-data; name="a\rb"; filename="x\ny.txt"\r\ncontent-type: text/plain\r\n\r\nhi\r\n--b--\r\n';

describe('multipartPartHeaders', () => {
  it('lists each part\'s header names in order, as sent', () => {
    const body = '--b\r\nContent-Disposition: form-data; name="a"\r\nX-Extra: 1\r\n\r\n1\r\n--b\r\ncontent-disposition: form-data; name="f"; filename="f.txt"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b--\r\n';
    const parts = multipartPartHeaders(body, 'b');
    expect(parts.headerNames).toEqual(['Content-Disposition\nX-Extra', 'content-disposition\nContent-Type']);
    expect(parts.dispositions).toEqual([' form-data; name="a"', ' form-data; name="f"; filename="f.txt"']);
  });

  it('keeps a bare CR or LF inside a header line, as a CRLF-only parser does', () => {
    const parts = multipartPartHeaders(crInName, 'b');
    expect(parts.dispositions).toContain(' form-data; name="a\rb"; filename="x\ny.txt"');
  });

  it('also reads the part as an LF-tolerant parser does, so neither reading is missed', () => {
    const lfOnly = '--b\ncontent-disposition: form-data; name="a"\n__proto__: x\n\n1\n--b--\n';
    expect(multipartPartHeaders(lfOnly, 'b').headerNames).toContain('content-disposition\n__proto__');
    // A bare LF pair inside a header ends the header block for an LF-tolerant parser but not for a
    // CRLF-only one: both readings are listed.
    const split = '--b\r\ncontent-disposition: form-data; name="a\n\nb"\r\nconstructor: 1\r\n\r\nv\r\n--b--\r\n';
    const parts = multipartPartHeaders(split, 'b');
    expect(parts.headerNames).toContain('content-disposition\nconstructor');
    expect(parts.dispositions).toContain(' form-data; name="a\n\nb"');
  });

  it('ignores the preamble and the epilogue', () => {
    const body = 'note: preamble\r\n\r\n--b\r\ncontent-disposition: form-data; name="a"\r\n\r\n1\r\n--b--\r\nepilogue: x\r\n\r\n';
    expect(multipartPartHeaders(body, 'b').headerNames).toEqual(['content-disposition']);
  });

  it('splits only on a boundary at the start of a line, as a multipart parser does', () => {
    // The boundary text inside a header value or inside content is not a delimiter.
    const inHeader = '--XYZ\r\nContent-Disposition: form-data; name="--XYZ"; filename="a\nb.php"\r\n\r\nx\r\n--XYZ--\r\n';
    expect(multipartPartHeaders(inHeader, 'XYZ').dispositions).toContain(' form-data; name="--XYZ"; filename="a\nb.php"');
    const inContent = `--b\r\ncontent-disposition: form-data; name="a"\r\n\r\n${'A--b'.repeat(2000)}\r\n--b\r\ncontent-disposition: form-data; name="z"\r\n__proto__: 1\r\n\r\n1\r\n--b--\r\n`;
    const parts = multipartPartHeaders(inContent, 'b');
    expect(parts.headerNames).toEqual(['content-disposition', 'content-disposition\n__proto__']);
    // A longer boundary that merely starts with this one is not this one.
    const longer = '--b\r\ncontent-disposition: form-data; name="a"\r\n\r\n--bX\r\nconstructor: 1\r\n\r\n\r\n--b--\r\n';
    expect(multipartPartHeaders(longer, 'b').headerNames).toEqual(['content-disposition']);
  });

  it('reads every part and header a body can hold: nothing is cut short to be filled', () => {
    const empties = '--b\r\n\r\n\r\n'.repeat(5000);
    const last = '--b\r\ncontent-disposition: form-data; name="z\nx"\r\n\r\n1\r\n--b--\r\n';
    // The strict reading keeps the LF inside the value; the loose one ends the line there.
    expect(multipartPartHeaders(empties + last, 'b').dispositions).toEqual([' form-data; name="z\nx"', ' form-data; name="z']);
    const headers = Array.from({ length: 3000 }, (_, i) => `x${i}: y`).join('\r\n');
    const wide = multipartPartHeaders(`--b\r\n${headers}\r\ncontent-disposition: form-data; name="a\rb"\r\n\r\n1\r\n--b--\r\n`, 'b');
    expect(wide.dispositions).toEqual([' form-data; name="a\rb"']);
  });

  it('keeps a folded continuation with its header, and every Content-Disposition of a part', () => {
    const folded = '--b\r\ncontent-disposition: form-data;\r\n name="a"\r\nContent-Disposition: form-data; name="b"\r\n\r\n1\r\n--b--\r\n';
    const parts = multipartPartHeaders(folded, 'b');
    expect(parts.headerNames).toEqual(['content-disposition\nContent-Disposition']);
    expect(parts.dispositions).toEqual([' form-data;\r\n name="a"', ' form-data; name="b"']);
  });

});

describe('multipart sources through the adapters', () => {
  const headerRule = new RuleEngine({ firewall: [{
    id: 'part-header-name', phase: 'request', action: 'block',
    rule_v2: [{ parameter: 'multipart.header_names', match: { type: 'regex', value: '/^\\s*(__proto__|constructor|prototype)\\s*$/im' } }],
  }] });
  const crlfRule = new RuleEngine({ firewall: [{
    id: 'disposition-control', phase: 'request', action: 'block',
    rule_v2: [{ parameter: 'multipart.content_disposition', match: { type: 'regex', value: '/[\\r\\n]/' } }],
  }] });

  it('blocks a prototype-named part header on Node and Fetch', async () => {
    expect(headerRule.evaluate(node(protoHeader)).blocked).toBe(true);
    expect(headerRule.evaluate(await fetched(protoHeader)).blocked).toBe(true);
  });

  it('blocks a control character inside Content-Disposition on Node and Fetch', async () => {
    expect(crlfRule.evaluate(node(crInName)).blocked).toBe(true);
    expect(crlfRule.evaluate(await fetched(crInName)).blocked).toBe(true);
  });

  it('passes ordinary uploads', async () => {
    const benign = '--b\r\ncontent-disposition: form-data; name="title"\r\n\r\nconstructor\r\n--b\r\nContent-Disposition: form-data; name="avatar"; filename="__proto__.png"\r\nContent-Type: image/png\r\n\r\n\r\n__proto__: x\r\n\r\n--b--\r\n';
    for (const engine of [headerRule, crlfRule]) {
      expect(engine.evaluate(node(benign)).blocked).toBe(false);
      expect(engine.evaluate(await fetched(benign)).blocked).toBe(false);
    }
  });

  it('answers nothing for a body that is not multipart', () => {
    const req = fromNodeRequest({ method: 'POST', url: '/x', headers: { 'content-type': 'application/json' } }, '{"a":1}');
    expect(resolve(req, 'multipart.header_names')).toEqual([]);
    expect(resolve(req, 'multipart.content_disposition')).toEqual([]);
  });

  it('reports a multipart body it never saw rather than passing silently', () => {
    // An Express app whose upload parser consumed the stream: the guard has the parsed fields only.
    const host = { method: 'POST', url: '/upload', headers: { 'content-type': CT }, body: { a: '1' }, files: [] };
    const result = headerRule.evaluate(host);
    expect(result.blocked).toBe(false);
    expect(result.skips).toContain('multipart-headers-unavailable');
  });

  it('cannot be supplied by the request object itself', () => {
    // A host field of the same name is not the record the adapters keep.
    const forged = { method: 'POST', url: '/upload', headers: { 'content-type': CT }, body: {}, multipart: { headerNames: ['__proto__'] } };
    expect(headerRule.evaluate(forged).blocked).toBe(false);
  });

  it('costs nothing when no rule reads it', () => {
    const req = node(protoHeader) as Record<symbol, { parsed?: unknown }>;
    const record = Object.getOwnPropertySymbols(req).map((symbol) => req[symbol]).find((value) => value && typeof value === 'object' && 'parsed' in value);
    expect(record?.parsed).toBeNull();
    new RuleEngine({ firewall: [{ id: 'p', rule_v2: [{ parameter: 'post.a', match: { type: 'equals', value: '2' } }] }] }).evaluate(req);
    expect(record?.parsed).toBeNull();
  });
});

describe('multipart sources in the contract', () => {
  it('publishes a closed keyed source', () => {
    expect(SOURCES.multipart).toMatchObject({ keyed: true, keys: ['header_names', 'content_disposition'] });
    expect(parameterProblem('multipart.header_names')).toBeNull();
    expect(parameterProblem('multipart.content_disposition')).toBeNull();
    expect(parameterProblem('multipart.other')).toMatch(/no key/);
    expect(parameterProblem('multipart')).not.toBeNull();
    const { rejected } = validateBundle({ firewall: [{ id: 'r', rule_v2: [{ parameter: 'multipart.header_names', match: { type: 'contains', value: 'x' } }] }] });
    expect(rejected).toEqual([]);
  });

  it('is unknown to a 2.13 guard', () => {
    const previous = JSON.parse(readFileSync(new URL('./fixtures/rule-contract-2.13.json', import.meta.url), 'utf8'));
    expect(previous.sources.multipart).toBeUndefined();
  });
});
