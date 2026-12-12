import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { deflateSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { RuleEngine } from '../../src/protect/engine/engine.js';
import { AS_RECEIVED, evaluateFetchRequest, fromFetchRequest, multipartBoundaries, multipartPartHeaders, parseBody } from '../../src/protect/engine/fetch.js';
import { bodyTextOf, createNodeMiddleware, fromNodeRequest } from '../../src/protect/engine/node.js';
import { createProtection } from '../../src/protect/runtime.js';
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

  it('reads the part headers of an encoded Fetch body from each body it screens', async () => {
    const encoded = (body: Uint8Array, coding: string) => fromFetchRequest(new Request('https://app.test/upload', {
      method: 'POST', headers: { 'content-type': CT, 'content-encoding': coding }, body,
    }));
    const names = (req: unknown) => resolve(req, 'multipart.header_names');
    const sent = '--b\r\ncontent-disposition: form-data; name="a"\r\nX-Decoded: 1\r\n\r\n1\r\n--b--\r\n';

    // An ordinary gzip upload: the decoded body has the part, the bytes as received are not multipart.
    const gzipped = await encoded(gzipSync(sent), 'gzip');
    expect(names(gzipped)).toEqual(['content-disposition\nX-Decoded']);
    expect(names((gzipped as any)[AS_RECEIVED])).toEqual([]);

    // Data after the end of a deflate stream: a Fetch handler reading the bytes as sent sees this part.
    const trailer = '\r\n--b\r\ncontent-disposition: form-data; name="t"\r\nX-Received: 1\r\n\r\nv\r\n--b--\r\n';
    const trailed = await encoded(Buffer.concat([deflateSync(sent), Buffer.from(trailer)]), 'deflate');
    expect(names(trailed)).toEqual(['content-disposition\nX-Decoded']);
    expect(names((trailed as any)[AS_RECEIVED])).toEqual(['content-disposition\nX-Received']);

    const partHeader = (name: string) => new RuleEngine({ firewall: [{
      id: `part-${name}`, phase: 'request', action: 'block',
      rule_v2: [{ parameter: 'multipart.header_names', match: { type: 'regex', value: `/^${name}$/im` } }],
    }] });
    expect(evaluateFetchRequest(partHeader('X-Decoded'), gzipped).blocked).toBe(true);
    expect(evaluateFetchRequest(partHeader('X-Decoded'), trailed).blocked).toBe(true);
    expect(evaluateFetchRequest(partHeader('X-Received'), trailed).blocked).toBe(true);
    expect(evaluateFetchRequest(partHeader('X-Received'), gzipped).blocked).toBe(false);
  });

  it('reads the part headers of an encoded Node body from the decoded bytes', async () => {
    const sent = '--b\r\ncontent-disposition: form-data; name="a"\r\n__proto__: x\r\n\r\n1\r\n--b--\r\n';
    const guard = createNodeMiddleware(headerRule);
    const screen = (body: Buffer) => new Promise<number>((done) => {
      const req = Object.assign(Readable.from([body]), {
        method: 'POST', url: '/upload', headers: { 'content-type': CT, 'content-encoding': 'gzip' },
      });
      const res = { statusCode: 200, setHeader() {}, end() { done(this.statusCode); } };
      guard(req as never, res as never, () => done(0));
    });
    expect(await screen(gzipSync(sent))).toBe(403);
    expect(await screen(gzipSync(sent.replace('__proto__', 'x-extra')))).toBe(0);
  });

  it('reports no skip for a multipart request with no body, as there are no parts to read', async () => {
    const empty = [
      fromNodeRequest({ method: 'GET', url: '/upload', headers: { 'content-type': CT } }, ''),
      node(''),
      await fromFetchRequest(new Request('https://app.test/upload', { headers: { 'content-type': CT } })),
      await fetched(''),
      await fromFetchRequest(new Request('https://app.test/upload', { method: 'POST', headers: { 'content-type': CT } })),
      // No boundary either: an empty body still has no parts.
      await fetched('', 'multipart/form-data'),
    ];
    for (const req of empty) {
      const result = evaluateFetchRequest(headerRule, req);
      expect(result.blocked).toBe(false);
      expect(result.skips ?? []).not.toContain('multipart-headers-unavailable');
      expect(resolve(req, 'multipart.header_names')).toEqual([]);
      expect((req as { _bodyInspectionSkip?: string })._bodyInspectionSkip).toBeUndefined();
    }
  });

  it('still reports a Node body whose read failed with nothing read', () => {
    for (const skip of ['read-failed', 'decode-failed']) {
      const req = fromNodeRequest({ method: 'POST', url: '/upload', headers: { 'content-type': CT } }, bodyTextOf({ text: '', skip }));
      expect(headerRule.evaluate(req).skips).toContain('multipart-headers-unavailable');
    }
    expect(bodyTextOf({ text: '', skip: null })).toBe('');
    expect(bodyTextOf({ text: 'x', skip: 'body-cap' })).toBe('x');
  });

  it('still reports a multipart body the Node guard did not read itself', async () => {
    const protection: any = await createProtection({
      mode: 'block',
      rules: { firewall: [{ id: 1, title: 'part header', rule_v2: [{ parameter: 'multipart.header_names', match: { type: 'contains', value: '__proto__' } }] }], whitelists: [], whitelist_keys: {} },
    });
    // An upload parser ahead of the guard consumed the stream.
    const req = { method: 'POST', url: '/upload', originalUrl: '/upload', headers: { 'content-type': CT }, query: {}, body: { a: '1' }, socket: { remoteAddress: '198.51.100.7' }, readableEnded: true };
    const res = { statusCode: 200, setHeader() {}, getHeader() {}, end() {} };
    let passed = false;
    protection.node()(req, res, () => { passed = true; });
    expect(passed).toBe(true);
    expect(protection.coverage().skipped['request:multipart-headers-unavailable']).toBe(1);
    protection.stop();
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

/**
 * Spellings a busboy-family parser accepts. busboy 1.x (under multer) unfolds a folded header. The
 * dicer-based parsers (@fastify/busboy, under @fastify/multipart, and busboy 0.x) also read a part header
 * written straight after the boundary, `boundary =B`, and `boundary*=`. Each case lists the field names
 * and part headers those parsers hand the application; the guard must see the same ones.
 */
describe('multipart spellings a busboy-family parser accepts', () => {
  const headerRule = new RuleEngine({ firewall: [{
    id: 'part-header-name', phase: 'request', action: 'block',
    rule_v2: [{ parameter: 'multipart.header_names', match: { type: 'regex', value: '/^\\s*(__proto__|constructor|prototype)\\s*$/im' } }],
  }] });
  const fieldRule = (key: string) => new RuleEngine({ firewall: [{
    id: 'field-name', phase: 'request', action: 'block',
    rule_v2: [{ parameter: 'body', match: { type: 'deep_key', key } }],
  }] });

  async function expectSeen(contentType: string, body: string, field: string, headerNames: string) {
    for (const req of [node(body, contentType), await fetched(body, contentType)]) {
      expect(Object.keys((req as { body: object }).body)).toContain(field);
      expect(fieldRule(field).evaluate(req).blocked).toBe(true);
      expect(resolve(req, 'multipart.header_names')).toContain(headerNames);
      expect(headerRule.evaluate(req).blocked).toBe(true);
    }
  }

  it('reads a part header written straight after the boundary, with no line end between', async () => {
    const body = '--B\r\ncontent-disposition: form-data; name="ok"\r\n\r\n1\r\n--BContent-Disposition: form-data; name="glued"\r\n__proto__: x\r\n\r\n2\r\n--B--\r\n';
    await expectSeen('multipart/form-data; boundary=B', body, 'glued', 'Content-Disposition\n__proto__');
    expect(multipartPartHeaders(body, 'B').dispositions).toContain(' form-data; name="glued"');
  });

  it('reads the boundary from `boundary =B`', async () => {
    const body = '--B\r\ncontent-disposition: form-data; name="sp"\r\n__proto__: x\r\n\r\n1\r\n--B--\r\n';
    await expectSeen('multipart/form-data; boundary =B', body, 'sp', 'content-disposition\n__proto__');
  });

  it('reads the boundary from `boundary*=`, decoded as RFC 2231 or kept from its `=`', async () => {
    const encoded = '--B\r\ncontent-disposition: form-data; name="ext"\r\n__proto__: x\r\n\r\n1\r\n--B--\r\n';
    await expectSeen("multipart/form-data; boundary*=utf-8''B", encoded, 'ext', 'content-disposition\n__proto__');
    // Without a charset and language, the dicer-based parser keeps the `=` in the boundary.
    const bare = '--=B\r\ncontent-disposition: form-data; name="bare"\r\n__proto__: x\r\n\r\n1\r\n--=B--\r\n';
    await expectSeen('multipart/form-data; boundary*=B', bare, 'bare', 'content-disposition\n__proto__');
  });

  it('reads a Content-Disposition folded onto a second line for the field name', async () => {
    const body = '--B\r\ncontent-disposition: form-data;\r\n name="folded"\r\n__proto__: x\r\n\r\n1\r\n--B--\r\n';
    await expectSeen('multipart/form-data; boundary=B', body, 'folded', 'content-disposition\n__proto__');
  });

  it('keeps every boundary a parser could read from one Content-Type', async () => {
    // `boundary =A` for the dicer-based parsers, `boundary=B` for busboy 1.x and Request.formData().
    const body = '--A\r\ncontent-disposition: form-data; name="viaA"\r\n__proto__: x\r\n\r\n1\r\n--A--\r\n--B\r\ncontent-disposition: form-data; name="viaB"\r\n\r\n1\r\n--B--\r\n';
    await expectSeen('multipart/form-data; boundary =A; boundary=B', body, 'viaA', 'content-disposition\n__proto__');
    await expectSeen('multipart/form-data; boundary =A; boundary=B', body, 'viaB', 'content-disposition\n__proto__');
    // formidable takes the first `boundary=` anywhere in the header, `xboundary=` included.
    const formidable = '--Q\r\ncontent-disposition: form-data; name="viaQ"\r\n__proto__: x\r\n\r\n1\r\n--Q--\r\n';
    await expectSeen('multipart/form-data; xboundary=Q; boundary=B', formidable, 'viaQ', 'content-disposition\n__proto__');
  });

  it('lists each distinct boundary the parsers read, in filing order', () => {
    expect(multipartBoundaries('multipart/form-data; boundary=B')).toEqual(['B']);
    expect(multipartBoundaries('multipart/form-data; boundary="B"')).toEqual(['B']);
    expect(multipartBoundaries('multipart/form-data; boundary =B')).toEqual(['B']);
    expect(multipartBoundaries("multipart/form-data; boundary*=utf-8''%41B")).toEqual(['AB']);
    expect(multipartBoundaries('multipart/form-data; boundary*=B')).toEqual(['=B']);
    expect(multipartBoundaries('multipart/form-data; boundary =A; boundary=B')).toEqual(['B', 'A']);
    expect(multipartBoundaries('multipart/form-data; xboundary=Q; boundary=B')).toEqual(['B', 'Q']);
    expect(multipartBoundaries('multipart/form-data')).toEqual([]);
  });

  it('decodes `boundary*=` charsets as @fastify/busboy does', () => {
    expect(multipartBoundaries("multipart/form-data; boundary*=base64''QUJD")).toEqual(['UVVKRA==']);
    expect(multipartBoundaries("multipart/form-data; boundary*=utf16le''AB")).toEqual(['\u4241']);
    expect(multipartBoundaries("multipart/form-data; boundary*=foo''%C3%A9")).toEqual(['\u00e9']);
    expect(multipartBoundaries("multipart/form-data; boundary*=windows-1252''%80B")).toEqual(['\x80B']);
    expect(multipartBoundaries("multipart/form-data; boundary*=utf-16''AB")).toEqual(['AB']);
  });

  it('keeps an empty boundary, which busboy and @fastify/busboy accept', async () => {
    const body = '--\r\ncontent-disposition: form-data; name="empty"\r\n__proto__: x\r\n\r\n1\r\n----\r\n';
    await expectSeen('multipart/form-data; boundary=""', body, 'empty', 'content-disposition\n__proto__');
    await expectSeen('multipart/form-data; boundary=; boundary=C', body, 'empty', 'content-disposition\n__proto__');
  });

  it('reads every Content-Disposition header of a part, wherever it is and however it is spaced', () => {
    const CT2 = 'multipart/form-data; boundary=B';
    const decoy = '--B\r\nX-A: content-disposition: form-data; name="decoy"\r\nContent-Disposition: form-data; name="real"\r\n\r\n1\r\n--B--\r\n';
    expect(Object.keys(parseBody(decoy, CT2).body)).toEqual(['real']);
    const spaced = '--B\r\nContent-Disposition : form-data; name="spaced"\r\n\r\n1\r\n--B--\r\n';
    expect(Object.keys(parseBody(spaced, CT2).body)).toEqual(['spaced']);
    // busboy reads the first, Request.formData() the last.
    const twice = '--B\r\nContent-Disposition: form-data; name="first"\r\nContent-Disposition: form-data; name="second"\r\n\r\n1\r\n--B--\r\n';
    expect(Object.keys(parseBody(twice, CT2).body)).toEqual(['first', 'second']);
    // Disagreeing on a filename, the part is filed both ways.
    const mixed = '--B\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\nContent-Disposition: form-data; name="f"\r\n\r\nhi\r\n--B--\r\n';
    const parsed = parseBody(mixed, CT2);
    expect(parsed.body).toEqual({ f: 'hi' });
    expect(parsed.files).toMatchObject({ f: { filename: 'a.txt', content: 'hi' } });
  });

  it('files a body every parser reads alike once, and never reads the preamble as a part', () => {
    const body = '--B\r\ncontent-disposition: form-data; name="a"\r\n\r\n1\r\n--B--\r\n';
    // `B` and `A` both name boundaries; the body uses only `B`, and `--A` appears nowhere.
    expect(parseBody(body, 'multipart/form-data; boundary =A; boundary=B').body).toEqual({ a: '1' });
    // `boundary=B\t` is `B` to busboy and `B\t` to formidable; both split this body into the same part,
    // which is filed once.
    const both = '--B\t\r\ncontent-disposition: form-data; name="a"\r\n\r\n1\r\n--B\t--\r\n';
    expect(multipartBoundaries('multipart/form-data; boundary=B\t')).toEqual(['B', 'B\t']);
    expect(parseBody(both, 'multipart/form-data; boundary=B\t').body).toEqual({ a: '1' });
    // A part written before the first delimiter is preamble.
    const preamble = 'content-disposition: form-data; name="pre"\r\n\r\n0\r\n--B\r\ncontent-disposition: form-data; name="a"\r\n\r\n1\r\n--B--\r\n';
    expect(parseBody(preamble, 'multipart/form-data; boundary=B').body).toEqual({ a: '1' });
  });

  it('merges readings in linear time however often a name repeats', () => {
    const body = Array.from({ length: 20_000 }, (_, i) => `--a\r\ncontent-disposition: form-data; name="x"\r\n\r\n${i}\r\n`).join('') + '--a--\r\n';
    const started = performance.now();
    const parsed = parseBody(body, 'multipart/form-data; boundary=a\t').body as Record<string, unknown[]>;
    expect(performance.now() - started).toBeLessThan(500);
    expect(parsed.x).toHaveLength(20_000);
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
