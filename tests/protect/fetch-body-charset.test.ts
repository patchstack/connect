import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { createProtection } from '../../src/protect/runtime.js';

// The Fetch adapters screen a body in its declared charset as well as UTF-8: Next.js's Pages Router API
// routes parse a body in the charset it declares. A charset the guard does not read is answered with 415 on
// Next.js when blocking, whatever the path, and only reported elsewhere.
const MARK = 'mark-q7';
const WIDE_MARK = 'mark-é7';
const rules = {
  firewall: [
    { id: 'field', rule_v2: [{ parameter: 'post.label', match: { type: 'contains', value: MARK } }] },
    { id: 'wide', rule_v2: [{ parameter: 'post.label', match: { type: 'contains', value: WIDE_MARK } }] },
    { id: 'text', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: `text${MARK}` } }] },
  ],
  whitelists: [],
  whitelist_keys: {},
};

const utf16be = (text: string) => Buffer.from(text, 'utf16le').swap16();
const json = (value: string) => JSON.stringify({ label: value, other: 'x' });

// A request as Next.js hands it to middleware, a proxy or a route handler: a `NextRequest`, with `nextUrl`.
function nextRequest(url: string, init: RequestInit & { basePath?: string }) {
  const request = new Request(url, init);
  const nextUrl = new URL(url);
  if (init.basePath) nextUrl.pathname = nextUrl.pathname.slice(init.basePath.length) || '/';
  Object.defineProperty(request, 'nextUrl', { value: nextUrl });
  return request;
}
const post = (type: string, body: Uint8Array | string, headers: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': type, ...headers }, body });

async function guard(mode: 'block' | 'dry-run' = 'block', onSkip?: (skip: any) => void) {
  const protection = await createProtection({ rules, mode, onSkip, reportManifest: false } as any);
  return protection.fetchGuard();
}

describe('the Fetch guard and a declared charset', () => {
  it.each([
    ['UTF-16LE JSON', 'application/json; charset=utf-16le', Buffer.from(json(MARK), 'utf16le')],
    ['UTF-16BE JSON', 'application/json; charset=utf-16be', utf16be(json(MARK))],
    ['UTF-16 JSON with no byte-order mark', 'application/json; charset=utf-16', utf16be(json(MARK))],
    ['UTF-16LE JSON under the last of two charsets', 'application/json; charset=utf-8; charset=utf-16le', Buffer.from(json(MARK), 'utf16le')],
    ['a quoted, mixed-case charset', 'application/json; Charset="UTF-16LE"', Buffer.from(json(MARK), 'utf16le')],
    ['a UTF-16LE form', 'application/x-www-form-urlencoded; charset=utf-16le', Buffer.from(`label=${MARK}`, 'utf16le')],
    ['UTF-16LE text', 'text/plain; charset=utf-16le', Buffer.from(`text${MARK}`, 'utf16le')],
    ['UTF-16BE text', 'text/plain; charset=utf-16be', utf16be(`text${MARK}`)],
    ['latin1 JSON with a character past ASCII', 'application/json; charset=iso-8859-1', Buffer.from(json(WIDE_MARK), 'latin1')],
  ])('blocks %s whose marker the declared charset reads', async (_name, type, body) => {
    const response = await (await guard())(new Request('http://app.test/api/echo', post(type, body)));
    expect(response?.status).toBe(403);
  });

  it('reads a compressed body in its charset after decoding it', async () => {
    const response = await (await guard())(
      new Request('http://app.test/api/echo', post('application/json; charset=utf-16le', gzipSync(Buffer.from(json(MARK), 'utf16le')), { 'content-encoding': 'gzip' })),
    );
    expect(response?.status).toBe(403);
  });

  it('reads a multipart field in its part charset', async () => {
    const form = Buffer.concat([
      Buffer.from('--B\r\nContent-Disposition: form-data; name="label"\r\nContent-Type: text/plain; charset=utf-16le\r\n\r\n'),
      Buffer.from(WIDE_MARK, 'utf16le'),
      Buffer.from('\r\n--B--\r\n'),
    ]);
    const response = await (await guard())(new Request('http://app.test/', post('multipart/form-data; boundary=B', form)));
    expect(response?.status).toBe(403);
  });

  it.each([
    ['UTF-8 JSON', 'application/json', json('café ok')],
    ['UTF-8 JSON with its charset', 'application/json; charset=utf-8', json('ok')],
    ['latin1 text', 'text/plain; charset=iso-8859-1', Buffer.from('caf\xe9 ok', 'latin1')],
    ['UTF-16LE JSON', 'application/json; charset=utf-16le', Buffer.from(json('ok é'), 'utf16le')],
  ])('passes %s, on Next.js too', async (_name, type, body) => {
    const screen = await guard();
    expect(await screen(new Request('http://app.test/api/echo', post(type, body)))).toBeNull();
    expect(await screen(nextRequest('http://app.test/api/echo', post(type, body)))).toBeNull();
    expect(await screen(nextRequest('http://app.test/submit', post(type, body)))).toBeNull();
  });

  describe('a charset the guard does not read', () => {
    const utf7 = () => post('application/json; charset=utf-7', json('+AG0-' + MARK.slice(1)));

    it('is answered with 415 on Next.js when blocking, whatever the path', async () => {
      const screen = await guard();
      // A Pages Router API route, a public path a rewrite sends to one, and a path under a basePath.
      for (const request of [
        nextRequest('http://app.test/api/echo', utf7()),
        nextRequest('http://app.test/webhook', utf7()),
        nextRequest('http://app.test/docs/api/echo', { ...utf7(), basePath: '/docs' }),
        nextRequest('http://app.test/', post('text/plain; charset=shift_jis', Buffer.from('\x82\xa0ok', 'latin1'))),
      ]) {
        const response = await screen(request);
        expect(response?.status).toBe(415);
      }
    });

    it('is reported, and passed on, on another Fetch host and on Next.js when not blocking', async () => {
      const skips: any[] = [];
      expect(await (await guard('block', (skip) => skips.push(skip)))(new Request('http://app.test/api/echo', utf7()))).toBeNull();
      expect(await (await guard('dry-run', (skip) => skips.push(skip)))(nextRequest('http://app.test/api/echo', utf7()))).toBeNull();
      expect(skips.filter((skip) => skip.reason === 'body-charset')).toHaveLength(2);
    });

    it('is still screened as UTF-8 first', async () => {
      const response = await (await guard())(nextRequest('http://app.test/api/echo', post('text/plain; charset=utf-7', `text${MARK}`)));
      expect(response?.status).toBe(403);
    });
  });
});

describe('the Fetch guard on multipart bodies', () => {
  it('does not refuse a multipart body for a charset on its type, nor an empty charset', async () => {
    const screen = await guard();
    const form = '--B\r\nContent-Disposition: form-data; name="label"\r\n\r\nok\r\n--B--\r\n';
    expect(await screen(nextRequest('http://app.test/api/echo', post('multipart/form-data; boundary=B; charset=Shift_JIS', form)))).toBeNull();
    expect(await screen(nextRequest('http://app.test/api/echo', post('application/json; charset=', json('ok'))))).toBeNull();
    expect(await screen(nextRequest('http://app.test/api/echo', post('application/json; charset=""', json('ok'))))).toBeNull();
  });

  // Crafted 1 MiB bodies, each read well inside the time an ordinary body of that size takes.
  const MiB = 1024 * 1024;
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const part = (headers: string, value = 'v') => `--B\r\n${headers}\r\n\r\n${value}\r\n`;
  const field = 'Content-Disposition: form-data; name="label"';
  it.each([
    ['content-type: repeated', fill('content-type:', MiB)],
    ['a part header of content-type: repeated', part(`${field}\r\n${fill('content-type:', MiB - 4096)}`)],
    ['charset repeated', part(`${field}\r\nContent-Type: text/plain; ${fill('charset=', MiB - 4096)}`)],
    ['a long fold', part(`${field}\r\nContent-Type: text/plain; charset=koi8-r${fill('\r\n x', MiB - 4096)}`)],
    ['spaces, semicolons and quotes', part(`${field}\r\nContent-Type: text/plain; charset=${fill(' ;"', MiB - 4096)}`)],
    ['many parts that declare a charset', fill(part(`${field}\r\nContent-Type: text/plain; charset=utf-16le`, 'x'), MiB - 4096)],
    ['a part with many Content-Type headers', part(`${field}\r\n${fill('Content-Type: text/plain; charset=koi8-r\r\n', MiB - 4096).replace(/\r\n[^\r\n]*$/, '')}`)],
    ['a part with thousands of names and a koi8-r charset', part(`Content-Disposition: form-data${Array.from({ length: 5000 }, (_, i) => `; name="n${i}"`).join('')}\r\nContent-Type: text/plain; charset=koi8-r`, fill('abcdefgh', 900 * 1024))],
  ])('reads %s in linear time', async (_name, body) => {
    for (const maxBodyBytes of [undefined, 8 * MiB]) {
      const protection = await createProtection({ rules, mode: 'block', reportManifest: false, maxBodyBytes } as any);
      const started = Date.now();
      await protection.fetchGuard()(new Request('http://app.test/', post('multipart/form-data; boundary=B', `${body}--B--\r\n`)));
      expect(Date.now() - started).toBeLessThan(3000);
    }
  });
  it('reads a form full of numeric character references in linear time', async () => {
    const started = Date.now();
    await (await guard())(new Request('http://app.test/', post('application/x-www-form-urlencoded; charset=iso-8859-1', `label=${fill('%26%23109%3B', MiB)}`)));
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
