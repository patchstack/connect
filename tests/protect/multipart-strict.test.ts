import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as undici7 from 'undici-7';
import { createProtection } from '../../src/protect/runtime.js';
import { createFetchMiddleware, fromFetchRequest, parseMultipart } from '../../src/protect/engine/fetch.js';
import { createNodeMiddleware } from '../../src/protect/engine/node.js';

// Strict multipart header parsing: each part is read the way busboy, @fastify/busboy and undici's
// Request.formData() read it, and a part header block they could read differently is answered with 400 in
// block mode, on the Node and the Fetch path alike.
const MARK = 'mark-q7';
const B64_MARK = 'b64markq7';
const rules = {
  firewall: [
    { id: 'field', rule_v2: [{ parameter: 'post.label', match: { type: 'contains', value: MARK } }] },
    { id: 'base64', rule_v2: [{ parameter: 'post.label', match: { type: 'contains', value: B64_MARK } }] },
    { id: 'file', rule_v2: [{ parameter: 'files.label.content', match: { type: 'contains', value: MARK } }] },
  ],
  whitelists: [],
  whitelist_keys: {},
};
const BOUNDARY = 'b0undary-q7';
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
const part = (headers: string[], content: string = MARK) => `--${BOUNDARY}\r\n${headers.join('\r\n')}\r\n\r\n${content}\r\n`;
const multipart = (...parts: string[]) => `${parts.join('')}--${BOUNDARY}--\r\n`;
const latin1 = (text: string) => Buffer.from(text, 'latin1');

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function nodeStatus(guard: (req: any, res: any, next: () => void) => void, body: Buffer, type = TYPE) {
  const server = createServer((req, res) => guard(req, res, () => res.end('ok')));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': type }, body });
  await response.text();
  return response.status;
}

/** The status each path answers `body` with: the Fetch guard's (200 when it lets it through) and node()'s. */
async function statuses(body: Buffer, mode: 'block' | 'dry-run' = 'block', onSkip?: (skip: any) => void) {
  const protection: any = await createProtection({ rules, mode, onSkip, reportManifest: false } as any);
  const blocked = await protection.fetchGuard()(new Request('http://app.test/upload', { method: 'POST', headers: { 'content-type': TYPE }, body }));
  return { fetch: blocked?.status ?? 200, node: await nodeStatus(protection.node(), body) };
}

describe('a part the parsers read under a name the guard has to read too', () => {
  it.each([
    // undici trims a header name, so a line led by whitespace is a header there; busboy reads it as a
    // continuation of the header above.
    ['a Content-Disposition line led by a space', [part(['X-A: a', ' Content-Disposition: form-data; name="label"'])]],
    ['a Content-Disposition line led by a tab', [part(['X-A: a', '\tContent-Disposition: form-data; name="label"'])]],
    // undici and @fastify/busboy read an extended name.
    ["an extended name", [part([`Content-Disposition: form-data; name*=utf-8''label`])]],
    ["an extended name with no charset", [part([`Content-Disposition: form-data; name*=''label`])]],
    // @fastify/busboy files the part under the one header busboy and undici do not read.
    ['decoys with a space before the colon around the header', [part(['Content-Disposition : form-data; name="d1"', 'Content-Disposition: form-data; name="label"', 'Content-Disposition : form-data; name="d2"'])]],
    // @fastify/busboy drops whitespace outside quotes.
    ['whitespace inside the parameter name', [part(['Content-Disposition: form-data; na me=label'])]],
  ])('screens %s', async (_label, parts) => {
    expect(await statuses(latin1(multipart(...parts)))).toEqual({ fetch: 403, node: 403 });
  });

  it('screens a charset only the dicer-based parsers read, with whitespace in its name', async () => {
    const content = Buffer.from(`${B64_MARK}AAA`, 'base64').toString('latin1');
    const body = latin1(multipart(part(['Content-Disposition: form-data; name="label"', 'Content-Type: text/plain; char set=base64'], content)));
    expect(await statuses(body)).toEqual({ fetch: 403, node: 403 });
  });

  it('screens an application/octet-stream part with no filename as a file, as busboy reads it', async () => {
    const body = latin1(multipart(part(['Content-Disposition: form-data; name="label"', 'Content-Type: application/octet-stream'])));
    const shaped: any = await fromFetchRequest(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': TYPE }, body }));
    expect(shaped.files.label.content).toBe(MARK);
    expect(shaped.body.label).toBe(MARK);
    const fileOnly = { ...rules, firewall: [rules.firewall[2]] };
    expect((await createFetchMiddleware(fileOnly)(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': TYPE }, body })))?.status).toBe(403);
  });

  it('screens a value holding the delimiter mid-line, as the parsers read it whole', async () => {
    const body = latin1(multipart(part(['Content-Disposition: form-data; name="label"'], `ab--${BOUNDARY}${MARK}`)));
    expect(await statuses(body)).toEqual({ fetch: 403, node: 403 });
  });

  it('screens each filename as a parser reads it, %22 and its quote alike', async () => {
    const named = { ...rules, firewall: [{ id: 'name', rule_v2: [{ parameter: 'files.up.filename', match: { type: 'contains', value: 'x">' } }] }] };
    const body = latin1(multipart(part(['Content-Disposition: form-data; name="up"; filename="x%22>.txt"', 'Content-Type: text/plain'])));
    const read = await new undici7.Request('http://app.test/', { method: 'POST', headers: { 'content-type': TYPE }, body }).formData();
    expect((read.get('up') as File).name).toBe('x">.txt');
    expect((await createFetchMiddleware(named)(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': TYPE }, body })))?.status).toBe(403);
  });

  it('screens a part sent base64-encoded, as undici decodes it', async () => {
    const body = latin1(multipart(part(['Content-Disposition: form-data; name="label"', 'Content-Transfer-Encoding: base64'], Buffer.from(MARK).toString('base64'))));
    const read = await new undici7.Request('http://app.test/', { method: 'POST', headers: { 'content-type': TYPE }, body }).formData();
    expect(read.get('label')).toBe(MARK);
    expect(await statuses(body)).toEqual({ fetch: 403, node: 403 });
  });
});

describe('a part header block the parsers could read differently', () => {
  const refused = [
    ['a folded header line', [part(['Content-Disposition: form-data;', ' name="label"'], 'ok')]],
    ['a space before a colon', [part(['Content-Disposition : form-data; name="label"'], 'ok')]],
    ['two Content-Disposition headers', [part(['Content-Disposition: form-data; name="label"', 'Content-Disposition: form-data; name="other"'], 'ok')]],
    ['two Content-Type headers', [part(['Content-Disposition: form-data; name="label"', 'Content-Type: text/plain', 'Content-Type: text/plain; charset=utf-16le'], 'ok')]],
    ['a bare line feed', [part(['Content-Disposition: form-data; name="label"\nX-A: a'], 'ok')]],
    ['a repeated name', [part(['Content-Disposition: form-data; name="label"; name="other"'], 'ok')]],
    ['a name and an extended name', [part([`Content-Disposition: form-data; name="label"; name*=utf-8''other`], 'ok')]],
    ['a charset the parsers read differently', [part(['Content-Disposition: form-data; name="label"', 'Content-Type: text/plain; charset=utf -16le'], 'ok')]],
    ['headers straight after the delimiter', [`--${BOUNDARY}Content-Disposition: form-data; name="label"\r\n\r\nok\r\n`]],
  ] as const;

  it.each(refused)('answers %s with 400 in block mode, on both paths', async (_label, parts) => {
    expect(await statuses(latin1(multipart(...parts)))).toEqual({ fetch: 400, node: 400 });
  });

  it.each(refused)('reports %s in dry-run mode and lets it through', async (_label, parts) => {
    const skips: string[] = [];
    expect(await statuses(latin1(multipart(...parts)), 'dry-run', (skip) => skips.push(skip.reason))).toEqual({ fetch: 200, node: 200 });
    expect(skips.filter((reason) => reason === 'multipart-headers')).toHaveLength(2);
  });

  it('answers with 400 from the engine middleware on both paths', async () => {
    const body = latin1(multipart(...refused[0][1]));
    const skips: string[] = [];
    const onSkip = (skip: any) => skips.push(skip.reason);
    expect((await createFetchMiddleware(rules, { onSkip })(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': TYPE }, body })))?.status).toBe(400);
    expect(await nodeStatus(createNodeMiddleware(rules, { onSkip }), body)).toBe(400);
    expect(skips).toEqual(['multipart-headers', 'multipart-headers']);
  });

  it('does not count a header block cut short by the body cap', async () => {
    const body = multipart(part(['Content-Disposition: form-data; name="a"'], 'x'), part(['Content-Disposition: form-data; name="b"', 'Content-Type: text/plain'], 'y'));
    for (let cap = 1; cap < body.length; cap++) {
      const shaped: any = await fromFetchRequest(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': TYPE }, body }), { maxBodyBytes: cap });
      expect(shaped._multipartHeaders, `cut at ${cap}`).toBeUndefined();
    }
  });

  it('does not check what follows the closing delimiter', async () => {
    const body = latin1(`${multipart(part(['Content-Disposition: form-data; name="a"'], 'x'))}--${BOUNDARY}\r\nContent-Disposition : x\r\n\r\ny\r\n`);
    expect(await statuses(body)).toEqual({ fetch: 200, node: 200 });
  });
});

describe('ordinary multipart traffic', () => {
  // Header blocks as these clients write them: browsers, curl, PHP and Python clients (a quote as %22, raw
  // UTF-8), Go (backslash escapes), .NET (unquoted tokens, MIME-encoded names, filename*), urllib3's RFC 2231
  // mode (name* and filename*), Apache HttpClient (filename* beside filename), OkHttp (Content-Length), and
  // clients that leave a quote in a filename unescaped.
  const clients: Array<[string, string[][], Record<string, number>, Record<string, number>]> = [
    ['a browser', [
      ['Content-Disposition: form-data; name="label"'],
      ['Content-Disposition: form-data; name="naïve"'],
      ['Content-Disposition: form-data; name="up1"; filename="résumé.txt"', 'Content-Type: text/plain'],
      ['Content-Disposition: form-data; name="up2"; filename="a%22b\\c.txt"', 'Content-Type: text/plain'],
      ['Content-Disposition: form-data; name="empty"; filename=""', 'Content-Type: application/octet-stream'],
    ], { label: 1, 'naïve': 1 }, { up1: 1, up2: 2, empty: 1 }],
    ['Python', [
      ['Content-Disposition: form-data; name="label"'],
      ['Content-Disposition: form-data; name="up2"; filename="a%22b\\\\c.txt"', 'Content-Type: text/plain'],
    ], { label: 1 }, { up2: 2 }],
    ['Go', [
      ['Content-Disposition: form-data; name="label"'],
      ['Content-Disposition: form-data; name="up2"; filename="a\\"b\\\\c.txt"', 'Content-Type: application/octet-stream'],
    ], { label: 1 }, { up2: 1 }],
    ['.NET', [
      ['Content-Type: text/plain; charset=utf-8', 'Content-Disposition: form-data; name=label'],
      ['Content-Type: text/plain; charset=utf-8', 'Content-Disposition: form-data; name="=?utf-8?B?bmHDr3Zl?="'],
      ['Content-Type: text/plain', "Content-Disposition: form-data; name=up1; filename=\"=?utf-8?B?csOpc3Vtw6kudHh0?=\"; filename*=utf-8''r%C3%A9sum%C3%A9.txt"],
    ], { label: 1, '=?utf-8?B?bmHDr3Zl?=': 1 }, { up1: 1 }],
    ['urllib3 in RFC 2231 mode', [
      ['Content-Disposition: form-data; name="label"'],
      ["Content-Disposition: form-data; name*=utf-8''na%C3%AFve"],
      ["Content-Disposition: form-data; name=\"up1\"; filename*=utf-8''r%C3%A9sum%C3%A9.txt", 'Content-Type: text/plain'],
    ], { label: 1, 'naïve': 1 }, { up1: 1 }],
    ['Apache HttpClient', [
      ['Content-Disposition: form-data; name="label"', 'Content-Type: text/plain; charset=ISO-8859-1', 'Content-Transfer-Encoding: 8bit'],
      ["Content-Disposition: form-data; name=\"up1\"; filename=\"文件.txt\"; filename*=UTF-8''%E6%96%87%E4%BB%B6.txt", 'Content-Type: text/plain'],
    ], { label: 1 }, { up1: 1 }],
    ['OkHttp', [
      ['Content-Disposition: form-data; name="label"', 'Content-Length: 7'],
      ['Content-Disposition: form-data; name="up1"; filename="résumé.txt"', 'Content-Type: text/plain; charset=utf-8', 'Content-Length: 7'],
    ], { label: 1 }, { up1: 1 }],
    ['a client that leaves a quote in a filename unescaped', [
      ['Content-Disposition: form-data; name="label"'],
      ['Content-Disposition: form-data; name="up2"; filename="a"b.txt"', 'Content-Type: text/plain'],
    ], { label: 1 }, { up2: 2 }],
  ];
  const count = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [name, Array.isArray(value) ? value.length : 1]));

  it.each(clients)('passes %s, with its fields and files', async (_label, headers, fields, files) => {
    const body = Buffer.from(multipart(...headers.map((h) => part(h, 'value-q7'))), 'utf8');
    const shaped: any = await fromFetchRequest(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': TYPE }, body }));
    expect(shaped._multipartHeaders).toBeUndefined();
    expect(count(shaped.body)).toEqual(fields);
    expect(count(shaped.files)).toEqual(files);
    expect(await statuses(body)).toEqual({ fetch: 200, node: 200 });
  });

  it('passes a body undici writes, with the fields and files undici reads back', async () => {
    const form = new undici7.FormData();
    form.append('label', 'héllo value-q7');
    form.append('naïve', 'x');
    form.append('up', new Blob(['file'], { type: 'text/plain' }), 'ré"sumé.txt');
    form.append('label', 'second');
    const request = new undici7.Request('http://app.test/', { method: 'POST', body: form });
    const type = request.headers.get('content-type')!;
    const body = Buffer.from(await request.arrayBuffer());
    const shaped: any = await fromFetchRequest(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': type }, body }));
    expect(shaped._multipartHeaders).toBeUndefined();
    expect(shaped.body).toEqual({ label: ['héllo value-q7', 'second'], 'naïve': 'x' });
    expect(Object.keys(shaped.files)).toEqual(['up']);
    expect(parseMultipart(body.toString('utf8'), type.split('boundary=')[1]).strict).toBe(true);
  });
});
