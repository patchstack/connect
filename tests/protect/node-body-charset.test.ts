import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import express5 from 'express';
import express4 from 'express4';
import { createProtection } from '../../src/protect/runtime.js';
import { createNodeMiddleware } from '../../src/protect/engine/node.js';
import { charsetParameters, decodeInCharset } from '../../src/protect/engine/charset.js';

// Express's parsers read a body in the charset its Content-Type declares. The Node guard screens the body
// in that charset too, and every other reading a parser could take: each case is sent to an application
// with the parser and no guard, and where that application's handler gets the marker, the guarded one must
// not let the request through.
const MARK = 'mark-q7';
const TEXT_MARK = 'textmark-q7';
// A marker made of base64 letters, which busboy gives back as written for a part declared in base64.
const BASE64_MARK = 'markq7AA';
const rules = {
  firewall: [
    { id: 'field', rule_v2: [{ parameter: 'post.label', match: { type: 'contains', value: MARK } }] },
    { id: 'text', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: TEXT_MARK } }] },
    { id: 'base64', rule_v2: [{ parameter: 'post.label', match: { type: 'contains', value: BASE64_MARK } }] },
  ],
  whitelists: [],
  whitelist_keys: {},
};

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function serve(app: any): Promise<string> {
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const utf16be = (text: string) => Buffer.from(text, 'utf16le').swap16();
const utf32 = (text: string, littleEndian: boolean) => {
  const points = [...text].map((c) => c.codePointAt(0)!);
  const out = Buffer.alloc(points.length * 4);
  points.forEach((cp, i) => (littleEndian ? out.writeUInt32LE(cp, i * 4) : out.writeUInt32BE(cp, i * 4)));
  return out;
};
const BOM16LE = Buffer.from([0xff, 0xfe]);
const BOM16BE = Buffer.from([0xfe, 0xff]);
const BOM32LE = Buffer.from([0xff, 0xfe, 0, 0]);
const BOM32BE = Buffer.from([0, 0, 0xfe, 0xff]);

const json = (value: string) => JSON.stringify({ label: value, other: 'x' });
const marked = json(MARK);
// The marker's first letter written as a UTF-7 base64 run.
const marked7 = json('+AG0-' + MARK.slice(1));

type Case = { name: string; parser: 'json' | 'text' | 'raw' | 'urlencoded'; type: string; body: Buffer; gzip?: boolean };
const cases: Case[] = [
  { name: 'UTF-16LE JSON', parser: 'json', type: 'application/json; charset=utf-16le', body: Buffer.from(marked, 'utf16le') },
  { name: 'UTF-16BE JSON', parser: 'json', type: 'application/json; charset=utf-16be', body: utf16be(marked) },
  { name: 'UTF-16 JSON with no byte-order mark', parser: 'json', type: 'application/json; charset=utf-16', body: Buffer.from(marked, 'utf16le') },
  { name: 'UTF-16 JSON, big-endian, no byte-order mark', parser: 'json', type: 'application/json; charset=utf-16', body: utf16be(marked) },
  { name: 'UTF-16 JSON with a big-endian mark', parser: 'json', type: 'application/json; charset=utf-16', body: Buffer.concat([BOM16BE, utf16be(marked)]) },
  { name: 'UTF-16 JSON with a little-endian mark', parser: 'json', type: 'application/json; charset=utf-16', body: Buffer.concat([BOM16LE, Buffer.from(marked, 'utf16le')]) },
  { name: 'UTF-16LE JSON with a big-endian mark', parser: 'json', type: 'application/json; charset=utf-16le', body: Buffer.concat([BOM16BE, Buffer.from(marked, 'utf16le')]) },
  { name: 'UTF-32LE JSON', parser: 'json', type: 'application/json; charset=utf-32le', body: utf32(marked, true) },
  { name: 'UTF-32BE JSON', parser: 'json', type: 'application/json; charset=utf-32be', body: utf32(marked, false) },
  { name: 'UTF-32 JSON with a big-endian mark', parser: 'json', type: 'application/json; charset=utf-32', body: Buffer.concat([BOM32BE, utf32(marked, false)]) },
  { name: 'UTF-32 JSON with a little-endian mark', parser: 'json', type: 'application/json; charset=utf-32', body: Buffer.concat([BOM32LE, utf32(marked, true)]) },
  { name: 'UTF-32 JSON, big-endian, no byte-order mark', parser: 'json', type: 'application/json; charset=utf-32', body: utf32(marked, false) },
  { name: 'UTF-7 JSON', parser: 'json', type: 'application/json; charset=utf-7', body: Buffer.from(marked7) },
  { name: 'a quoted, mixed-case charset', parser: 'json', type: 'application/json; Charset="UTF-16LE"', body: Buffer.from(marked, 'utf16le') },
  { name: 'spaces around the charset', parser: 'json', type: 'application/json ;  charset = utf-16le ', body: Buffer.from(marked, 'utf16le') },
  { name: 'the ucs-2 alias', parser: 'text', type: 'text/plain; charset=ucs-2', body: Buffer.from(TEXT_MARK, 'utf16le') },
  { name: 'the utf16 alias', parser: 'text', type: 'text/plain; charset=utf16', body: utf16be(TEXT_MARK) },
  { name: 'two charsets, UTF-16LE last', parser: 'json', type: 'application/json; charset=utf-8; charset=utf-16le', body: Buffer.from(marked, 'utf16le') },
  { name: 'two charsets, UTF-16LE first', parser: 'json', type: 'application/json; charset=utf-16le; charset=utf-8', body: Buffer.from(marked, 'utf16le') },
  { name: 'a UTF-16LE label over a UTF-8 body', parser: 'raw', type: 'application/octet-stream; charset=utf-16le', body: Buffer.from(TEXT_MARK) },
  { name: 'gzip over UTF-16LE JSON', parser: 'json', type: 'application/json; charset=utf-16le', body: Buffer.from(marked, 'utf16le'), gzip: true },
  { name: 'latin1 text', parser: 'text', type: 'text/plain; charset=iso-8859-1', body: Buffer.from(`caf\xe9 ${TEXT_MARK}`, 'latin1') },
  { name: 'windows-1252 text', parser: 'text', type: 'text/plain; charset=windows-1252', body: Buffer.from(`\x93${TEXT_MARK}\x94`, 'latin1') },
  { name: 'UTF-16LE text', parser: 'text', type: 'text/plain; charset=utf-16le', body: Buffer.from(TEXT_MARK, 'utf16le') },
  { name: 'koi8-r text', parser: 'text', type: 'text/plain; charset=koi8-r', body: Buffer.from(`\xc1${TEXT_MARK}`, 'latin1') },
  { name: 'Shift_JIS text', parser: 'text', type: 'text/plain; charset=shift_jis', body: Buffer.from(`\x82\xa0${TEXT_MARK}`, 'latin1') },
  { name: 'UTF-7 text', parser: 'text', type: 'text/plain; charset=utf-7', body: Buffer.from(`+AHQ-${TEXT_MARK.slice(1)}`) },
  { name: 'a latin1 form', parser: 'urlencoded', type: 'application/x-www-form-urlencoded; charset=iso-8859-1', body: Buffer.from(`label=${MARK}&n=%E9`) },
  {
    name: 'a form with numeric character references and a charset sentinel',
    parser: 'urlencoded',
    type: 'application/x-www-form-urlencoded',
    body: Buffer.from(`utf8=%26%2310003%3B&label=${[...MARK].map((c) => `%26%23${c.charCodeAt(0)}%3B`).join('')}`),
  },
];

const parsers = (express: any) => ({
  json: express.json(),
  text: express.text(),
  raw: express.raw({ type: '*/*' }),
  urlencoded: express.urlencoded({ extended: true, charsetSentinel: true, interpretNumericEntities: true }),
});
// What the handler got, as the application reads it: a raw body as UTF-8 text.
const got = (body: unknown) => (Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : JSON.stringify(body ?? null));

function send(base: string, c: Case) {
  const headers: Record<string, string> = { 'content-type': c.type };
  if (c.gzip) headers['content-encoding'] = 'gzip';
  return fetch(base, { method: 'POST', headers, body: c.gzip ? gzipSync(c.body) : c.body });
}

describe.each([
  ['Express 4', express4 as any],
  ['Express 5', express5 as any],
])('the Node guard screens the body in its declared charset, on %s', (_name, express) => {
  async function unguarded(parser: keyof ReturnType<typeof parsers>) {
    const app = express();
    app.use(parsers(express)[parser]);
    app.post('/', (req: any, res: any) => res.json({ got: got(req.body) }));
    return serve(app);
  }
  async function guarded(parser: keyof ReturnType<typeof parsers>, mode: 'block' | 'dry-run' = 'block', onSkip?: (skip: any) => void) {
    const protection = await createProtection({ rules, mode, onSkip } as any);
    const app = express();
    app.use(protection.node());
    app.use(parsers(express)[parser]);
    app.post('/', (req: any, res: any) => res.json({ got: got(req.body) }));
    return serve(app);
  }

  it.each(cases)('does not pass on $name with the marker a parser reads in it', async (c) => {
    const oracle = await send(await unguarded(c.parser), c);
    const seen = oracle.status === 200 && (await oracle.json()).got.includes(c.parser === 'json' || c.parser === 'urlencoded' ? MARK : TEXT_MARK);
    const response = await send(await guarded(c.parser), c);
    if (seen) expect([403, 415]).toContain(response.status);
    else expect(response.status).not.toBe(500);
  });

  it('blocks UTF-16 JSON whose marker the parser reads', async () => {
    for (const c of cases.slice(0, 2)) {
      const oracle = await (await send(await unguarded('json'), c)).json();
      expect(oracle.got).toContain(MARK);
      expect((await send(await guarded('json'), c)).status).toBe(403);
    }
  });

  it('refuses a charset it does not read when blocking, and reports it when not', async () => {
    const utf7 = cases.find((c) => c.name === 'UTF-7 JSON')!;
    expect((await send(await guarded('json'), utf7)).status).toBe(415);
    const skips: any[] = [];
    const response = await send(await guarded('json', 'dry-run', (skip) => skips.push(skip)), utf7);
    expect(response.status).toBe(200);
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'body-charset' }));
  });

  it.each([
    ['UTF-8 JSON', 'json', 'application/json', Buffer.from(json('café ok'))],
    ['UTF-8 JSON with a charset', 'json', 'application/json; charset=utf-8', Buffer.from(json('ok'))],
    ['UTF-16LE JSON', 'json', 'application/json; charset=utf-16le', Buffer.from(json('ok é'), 'utf16le')],
    ['latin1 text', 'text', 'text/plain; charset=iso-8859-1', Buffer.from('caf\xe9 ok', 'latin1')],
    ['a latin1 form', 'urlencoded', 'application/x-www-form-urlencoded; charset=iso-8859-1', Buffer.from('label=caf%E9')],
  ] as const)('passes %s on, the parser reading the bytes sent', async (_label, parser, type, body) => {
    const read: Buffer[] = [];
    const protection = await createProtection({ rules, mode: 'block' });
    const app = express();
    app.use(protection.node());
    app.use((express as any)[parser]({ verify: (_req: unknown, _res: unknown, buf: Buffer) => read.push(Buffer.from(buf)) }));
    app.post('/', (req: any, res: any) => res.json({ got: got(req.body) }));
    const base = await serve(app);
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': type }, body });
    const plain = await send(await unguarded(parser), { name: '', parser, type, body });
    // A charset the parser refuses is refused the same way behind the guard.
    expect(response.status).toBe(plain.status);
    if (plain.status === 200) {
      expect(await response.json()).toEqual(await plain.json());
      expect(Buffer.concat(read).equals(body)).toBe(true);
    }
  });
});

describe('createNodeMiddleware and a declared charset', () => {
  async function app() {
    const guard = createNodeMiddleware(rules);
    return serve((req: any, res: any) => guard(req, res, () => res.end('ok')));
  }
  it('blocks a UTF-16LE body and refuses one it cannot read', async () => {
    const base = await app();
    expect((await send(base, cases[0])).status).toBe(403);
    expect((await send(base, cases.find((c) => c.name === 'UTF-7 JSON')!)).status).toBe(415);
    expect((await send(base, { ...cases[0], body: Buffer.from(json('ok'), 'utf16le') })).status).toBe(200);
  });
  it('reads an empty charset parameter as UTF-8, as the parsers do', async () => {
    const base = await app();
    for (const type of ['application/json; charset=', 'application/json; charset=""', 'application/json; charset= ']) {
      expect((await send(base, { name: '', parser: 'json', type, body: Buffer.from(json('ok')) })).status).toBe(200);
      expect((await send(base, { name: '', parser: 'json', type, body: Buffer.from(marked) })).status).toBe(403);
    }
  });
});

describe('multipart fields in their part charset', () => {
  async function app() {
    const protection = await createProtection({ rules, mode: 'block' });
    return serve((req: any, res: any) => protection.node()(req, res, () => res.end('ok')));
  }
  const form = (charset: string, value: Buffer) =>
    Buffer.concat([
      Buffer.from(`--B\r\nContent-Disposition: form-data; name="label"\r\nContent-Type: text/plain; charset=${charset}\r\n\r\n`),
      value,
      Buffer.from('\r\n--B--\r\n'),
    ]);
  it.each([
    ['utf-16le', Buffer.from(MARK, 'utf16le')],
    ['UTF-16BE', utf16be(MARK)],
    ['ucs-2', Buffer.from(MARK, 'utf16le')],
  ])('reads a %s field as the multipart parsers read it', async (charset, value) => {
    const base = await app();
    const post = (body: Buffer) => fetch(base, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=B' }, body });
    expect((await post(form(charset, value))).status).toBe(403);
    expect((await post(form(charset, Buffer.from('ok')))).status).toBe(200);
  });
  it('reads a field whose part declares base64, on one header line or folded onto two', async () => {
    const base = await app();
    const post = (body: Buffer) => fetch(base, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=B' }, body });
    const value = Buffer.from(BASE64_MARK, 'base64');
    const folded = Buffer.concat([
      Buffer.from('--B\r\nContent-Disposition: form-data; name="label"\r\nContent-Type: text/plain;\r\n charset=base64\r\n\r\n'),
      value,
      Buffer.from('\r\n--B--\r\n'),
    ]);
    expect((await post(form('base64', value))).status).toBe(403);
    expect((await post(folded)).status).toBe(403);
  });
  it.each([
    ['a header with a space before its colon around it', 'Content-Type : text/plain; charset=a\r\nContent-Type: text/plain; charset=base64\r\nContent-Type : text/plain; charset=a'],
    ['headers around it whose values name the header', 'Content-Type : text/plain; charset=a; z="content-type:"\r\nContent-Type: text/plain; charset=base64\r\nContent-Type : text/plain; charset=a; z="content-type:"'],
    ['headers around it after a bare line feed', 'X-A: b\nContent-Type: text/plain; charset=a\r\nContent-Type: text/plain; charset=base64\r\nX-C: d\nContent-Type: text/plain; charset=a'],
    ['an RFC 2231 charset', "Content-Type: text/plain; charset*=''base64"],
    ['an RFC 2231 charset with a language', "Content-Type: text/plain; charset*=utf-8''base64"],
    ['a quote inside the charset', 'Content-Type: text/plain; charset=bas"e64"'],
  ])('reads a base64 field whose part declares it with %s', async (_label, typeHeaders) => {
    const base = await app();
    const body = Buffer.concat([
      Buffer.from(`--B\r\nContent-Disposition: form-data; name="label"\r\n${typeHeaders}\r\n\r\n`),
      Buffer.from(BASE64_MARK, 'base64'),
      Buffer.from('\r\n--B--\r\n'),
    ]);
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=B' }, body });
    expect(response.status).toBe(403);
  });
  it('reads a part with many names in its charset once', async () => {
    const base = await app();
    const names = Array.from({ length: 3000 }, (_, i) => `Content-Disposition: form-data; name="a${i}"\r\n`).join('');
    const body = Buffer.from(`--B\r\n${names}Content-Type: text/plain; charset=koi8-r\r\n\r\n${'a'.repeat(128 * 1024)}\r\n--B--\r\n`);
    const started = Date.now();
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=B' }, body });
    expect(response.status).not.toBe(500);
    expect(Date.now() - started).toBeLessThan(4000);
  });
  it('leaves a charset on the multipart type itself unread, as the multipart parsers do', async () => {
    const base = await app();
    const body = Buffer.from('--B\r\nContent-Disposition: form-data; name="label"\r\n\r\nok\r\n--B--\r\n');
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=B; charset=Shift_JIS' }, body });
    expect(response.status).toBe(200);
  });
  it('reads a part with many Content-Type headers in linear time', async () => {
    const base = await app();
    const headers = 'Content-Type: text/plain; charset=utf-16le\r\n'.repeat(6000);
    const body = Buffer.from(`--B\r\nContent-Disposition: form-data; name="label"\r\n${headers}\r\n${'a'.repeat(256 * 1024)}\r\n--B--\r\n`);
    const started = Date.now();
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=B' }, body });
    expect(response.status).not.toBe(500);
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it('reads a multipart body in the charset on its type, for a parser that takes any type', async () => {
    const protection = await createProtection({ rules, mode: 'block' });
    const app = express5();
    app.use(protection.node());
    app.use(express5.text({ type: '*/*' }));
    app.post('/', (req: any, res: any) => res.json({ got: got(req.body) }));
    const base = await serve(app);
    const post = (body: Buffer) => fetch(base, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=B; charset=utf-16le' }, body });
    expect((await post(Buffer.from(TEXT_MARK, 'utf16le'))).status).toBe(403);
    expect((await post(Buffer.from('ok', 'utf16le'))).status).toBe(200);
  });
  it('reads a large multipart body full of header names in linear time', async () => {
    const base = await app();
    const body = Buffer.from('content-type:'.repeat(80000));
    const started = Date.now();
    const response = await fetch(base, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=B' }, body });
    expect(response.status).not.toBe(500);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('the charset reading', () => {
  it('parses the charset parameter as the content-type package does', () => {
    expect(charsetParameters('text/plain; charset="UTF-\\16LE"')).toEqual(['UTF-16LE']);
    expect(charsetParameters('text/plain;charset=a ;CHARSET = b; x=1; charset="c;d"')).toEqual(['a', 'b', 'c;d']);
    expect(charsetParameters('text/plain')).toEqual([]);
  });
  it('reads UTF-16 and UTF-32 with the byte order a mark gives, or both with none', () => {
    expect(decodeInCharset(Buffer.concat([BOM16BE, utf16be('ab')]), 'utf-16')).toEqual(['ab']);
    expect(decodeInCharset(Buffer.from('ab', 'utf16le'), 'UTF16')).toHaveLength(2);
    expect(decodeInCharset(utf32('ab', false), 'ucs-4be')).toEqual(['ab']);
    expect(decodeInCharset(Buffer.concat([BOM16BE, Buffer.from('ab', 'utf16le')]), 'utf-16le')).toEqual(['\ufffeab']);
  });
  it('does not read a charset it has no matching decoder for', () => {
    for (const label of ['utf-7', 'shift_jis', 'gbk', 'euc-kr', 'big5', 'base64', 'cesu-8', 'no-such-charset']) expect(decodeInCharset(Buffer.from('a'), label)).toBeNull();
  });
});
