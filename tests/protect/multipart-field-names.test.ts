import { describe, expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dispositionFields, fromFetchRequest, parseMultipart } from '../../src/protect/engine/fetch.js';
import { createNodeMiddleware } from '../../src/protect/engine/node.js';

/**
 * A multipart part is filed under the field name its Content-Disposition declares — read as the
 * application's own form parser would read it, whatever the order, quoting or case of its parameters.
 * A rule addressed to `post.<field>` or `files.<field>` then sees the value the application receives.
 */

const BOUNDARY = 'psBoundary7MA4YWxk';
const part = (disposition: string, content = 'VALUE', type = 'text/plain') =>
  [`--${BOUNDARY}`, `Content-Disposition: ${disposition}`, `Content-Type: ${type}`, '', content].join('\r\n');
const body = (...parts: string[]) => [...parts, `--${BOUNDARY}--`, ''].join('\r\n');

describe('the names a Content-Disposition declares', () => {
  it.each([
    ['name before filename', 'form-data; name="cmd"; filename="a.php"', ['cmd'], 'a.php'],
    ['filename before name', 'form-data; filename="a.php"; name="cmd"', ['cmd'], 'a.php'],
    ['unquoted values', 'form-data; name=cmd; filename=a.php', ['cmd'], 'a.php'],
    ['upper-case parameter names', 'form-data; NAME="cmd"; FILENAME="a.php"', ['cmd'], 'a.php'],
    ['spaces around the equals sign', 'form-data; name = "cmd"; filename = "a.php"', ['cmd'], 'a.php'],
    ['an escaped quote in a name', 'form-data; name="c\\"md"', ['c"md'], undefined],
    ['a semicolon inside a quoted name', 'form-data; name="a;b"', ['a;b'], undefined],
    ['a filename lookalike inside a quoted name', 'form-data; name="x; filename=evil.php"', ['x; filename=evil.php'], undefined],
    ['an extended filename alone', "form-data; name=\"cmd\"; filename*=UTF-8''a%20b.php", ['cmd'], 'a b.php'],
    ['an extended filename beside a plain one', "form-data; name=\"cmd\"; filename=\"x.txt\"; filename*=UTF-8''y.php", ['cmd'], 'y.php'],
    ['an empty filename', 'form-data; name="field"; filename=""', ['field'], ''],
    ['stray text after a quoted value', 'form-data; name="cmd" x; filename="a.php"', ['cmd'], 'a.php'],
    ['no filename', 'form-data; name="field"', ['field'], undefined],
  ])('reads %s', (_label, disposition, names, filename) => {
    expect(dispositionFields(disposition)).toEqual({ names, filename });
  });

  it('keeps every name a repeated parameter could be read as', () => {
    // Parsers disagree on which one wins, so a rule on either has to see the value.
    expect(dispositionFields('form-data; name="first"; name="second"').names).toEqual(['first', 'second']);
  });

  it('still reads a name placed after a great many other parameters', () => {
    const padded = `form-data; ${'x=1; '.repeat(5_000)}name="late"`;
    expect(dispositionFields(padded).names).toEqual(['late']);
  });

  it('reads a long, hostile value in linear time', () => {
    const hostile = `form-data; ${'name="a\\"; '.repeat(50_000)}`;
    const startedAt = performance.now();
    dispositionFields(hostile);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});

describe('a multipart body', () => {
  it('files an upload under its field, not its filename, whatever the order', () => {
    const { body: fields, files } = parseMultipart(body(part('form-data; filename="a.php"; name="cmd"', '<?php')), BOUNDARY);

    expect(Object.keys(files)).toEqual(['cmd']);
    expect(files.cmd).toMatchObject({ filename: 'a.php', content: '<?php' });
    expect(fields).toEqual({});
  });

  it('files a plain field under its name', () => {
    const { body: fields, files } = parseMultipart(body(part('form-data; name=note', 'hello')), BOUNDARY);

    expect(fields).toEqual({ note: 'hello' });
    expect(files).toEqual({});
  });

  it('files a part with a repeated name under each', () => {
    const { body: fields } = parseMultipart(body(part('form-data; name="first"; name="second"', 'v')), BOUNDARY);

    expect(fields).toEqual({ first: 'v', second: 'v' });
  });
});

describe('parsing a hostile body', () => {
  /** One upload part carrying `names` distinct names and a header padded in proportion. */
  const hostile = (names: number) =>
    body(
      part(
        `form-data; ${Array.from({ length: names }, (_, i) => `name="f${i}"`).join('; ')}; filename="a.txt"\r\nX-Pad: ${'p'.repeat(names * 10)}`,
      ),
    );
  const timed = (input: string) => {
    const startedAt = performance.now();
    parseMultipart(input, BOUNDARY);
    return performance.now() - startedAt;
  };

  it('grows linearly with the size of a part, however many names it declares', () => {
    // Compared across sizes rather than against a fixed budget, so the verdict is about how the work
    // grows, not how fast this machine is. Warm up first, and take the best of a few runs.
    const best = (names: number) => {
      const input = hostile(names);
      timed(input);
      return Math.min(timed(input), timed(input), timed(input));
    };
    const small = best(2_000);
    const large = best(16_000);

    // Eight times the input: linear work takes about eight times as long, and a per-name rescan of the
    // header about sixty-four. Twenty-four leaves wide room for noise either way.
    expect(large / Math.max(small, 0.5)).toBeLessThan(24);
  });

  it('files the part under the first and last name, with its metadata read once', () => {
    const { files } = parseMultipart(hostile(50), BOUNDARY);

    // A bounded number of names per part: the first and last of a header, as the parsers pick them.
    expect(Object.keys(files).sort()).toEqual(['f0', 'f49']);
    expect(files.f0).toMatchObject({ filename: 'a.txt', type: 'text/plain' });
    expect(files.f49).toBe(files.f0);
  });
});

describe('a rule on an upload field', () => {
  it('sees the upload however its parameters are ordered', async () => {
    const protection: any = await createProtection({
      mode: 'block',
      onError: () => {},
      rules: {
        firewall: [{ id: 'upload-ext', rule_v2: [{ parameter: 'files.cmd', match: { type: 'contains', value: '.php' } }] }],
        whitelists: [],
        whitelist_keys: {},
      },
    });
    const guard = protection.fetchGuard();
    const send = (disposition: string) =>
      guard(new Request('http://app.test/upload', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
        body: body(part(disposition, '<?php', 'application/x-php')),
      }));

    for (const disposition of ['form-data; name="cmd"; filename="a.php"', 'form-data; filename="a.php"; name="cmd"', 'form-data; name=cmd; filename=a.php']) {
      expect((await send(disposition))?.status, disposition).toBe(403);
    }
    expect(await send('form-data; name="cmd"; filename="a.png"')).toBeNull();
  });
});

describe('a bounded number of names per part', () => {
  const names = 5000;
  const many = body(part(`form-data${Array.from({ length: names }, (_, i) => `; name="n${i}"`).join('')}`, 'value'));
  const twoHeaders = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="a"; name="b"\r\nContent-Disposition: form-data; name="c"; name="d"; name="e"\r\n\r\nvalue\r\n--${BOUNDARY}--\r\n`;

  it('files a part under the first and last name of its first and last Content-Disposition header', () => {
    expect(Object.keys(parseMultipart(many, BOUNDARY).body).sort()).toEqual(['n0', `n${names - 1}`]);
    expect(Object.keys(parseMultipart(twoHeaders, BOUNDARY).body).sort()).toEqual(['a', 'b', 'c', 'e']);
  });

  it('shapes as many fields on the Fetch path and on the Node path', async () => {
    const request = () => new Request('http://app.test/', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, body: many });
    expect(Object.keys((await fromFetchRequest(request())).body)).toHaveLength(2);
    // Every reading the Node guard evaluates, the part-charset one included, carries the same two names.
    const seen: number[] = [];
    const engine = { evaluate: (shaped: any) => (seen.push(Object.keys(shaped.body).length), { blocked: false }) };
    const guard = createNodeMiddleware(engine as any);
    const server = createServer((req, res) => guard(req, res, () => res.end('ok')));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const withCharset = many.replace('\r\n\r\nvalue', '\r\nContent-Type: text/plain; charset=koi8-r\r\n\r\nvalue');
      for (const sent of [many, withCharset]) {
        await (await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, body: sent })).text();
      }
    } finally {
      server.close();
    }
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every((count) => count === 2)).toBe(true);
  });
});
