import { describe, expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fromFetchRequest, parseMultipart } from '../../src/protect/engine/fetch.js';
import { readPartHeaders } from '../../src/protect/engine/multipart.js';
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

/** How the parsers read a part with this Content-Disposition: whether it is strict, and the names and filenames. */
const readDisposition = (disposition: string) => {
  const read = readPartHeaders(`Content-Disposition: ${disposition}`, true);
  return {
    strict: read.strict,
    names: [...new Set(read.readings.map((r: any) => r.name))],
    filenames: [...new Set(read.readings.filter((r: any) => r.file).map((r: any) => r.filename))],
    field: read.readings.some((r: any) => !r.file),
  };
};

describe('the names a Content-Disposition declares', () => {
  it.each([
    ['name before filename', 'form-data; name="cmd"; filename="a.php"', ['cmd'], ['a.php'], false],
    ['filename before name', 'form-data; filename="a.php"; name="cmd"', ['cmd'], ['a.php'], false],
    ['unquoted values', 'form-data; name=cmd; filename=a.php', ['cmd'], ['a.php'], false],
    ['upper-case parameter names', 'form-data; NAME="cmd"; FILENAME="a.php"', ['cmd'], ['a.php'], false],
    ['an escaped quote in a name', 'form-data; name="c\\"md"', ['c"md'], [], true],
    ['a backslash before another character in a name', 'form-data; name="c\\md"', ['c\\md'], [], true],
    ['a %22 in a name, one name however a parser spells it', 'form-data; name="c%22md"', ['c%22md'], [], true],
    ['a semicolon inside a quoted name', 'form-data; name="a;b"', ['a;b'], [], true],
    ['a filename lookalike inside a quoted name', 'form-data; name="x; filename=other.php"', ['x; filename=other.php'], [], true],
    ['an extended filename alone', "form-data; name=\"cmd\"; filename*=UTF-8''a%20b.php", ['cmd'], ['a b.php'], false],
    ['an extended filename beside a plain one', "form-data; name=\"cmd\"; filename=\"x.txt\"; filename*=UTF-8''y.php", ['cmd'], ['y.php', 'x.txt'], false],
    ['an extended filename before a plain one', "form-data; name=\"cmd\"; filename*=UTF-8''y.php; filename=\"x.txt\"", ['cmd'], ['y.php', 'x.txt'], false],
    ['an extended name', "form-data; name*=utf-8''l%C3%A9", ['l\u00e9'], [], true],
    ['an empty filename, a field to busboy and a file to the others', 'form-data; name="field"; filename=""', ['field'], [''], true],
    ['no filename', 'form-data; name="field"', ['field'], [], true],
  ])('reads %s', (_label, disposition, names, filenames, field) => {
    expect(readDisposition(disposition)).toEqual({ strict: true, names, filenames, field });
  });

  it.each([
    ['stray text after a quoted value', 'form-data; name="cmd" x; filename="a.php"', ['cmd', 'cmdx']],
    ['a repeated name', 'form-data; name="first"; name="second"', ['first', 'second']],
    ['a name and an extended name', "form-data; name=\"first\"; name*=utf-8''second", ['first', 'second']],
    ['an extended name in another charset', "form-data; name*=iso-8859-1''label", ['label']],
    ['an extended name with no charset', "form-data; name*=''label", ['label']],
    ['whitespace inside a value', 'form-data; name=la bel', ['label', 'la']],
    ['a repeated filename', 'form-data; name="cmd"; filename="a.txt"; filename="a.php"', ['cmd']],
  ])('refuses %s, reading the names the parsers would', (_label, disposition, names) => {
    const read = readDisposition(disposition);
    expect(read.strict).toBe(false);
    expect(read.names.sort()).toEqual([...names].sort());
  });

  it.each([
    ['spaces around the equals sign', 'form-data; name = "cmd"; filename = "a.php"', 'cmd', true],
    ['an extended name with no equals sign', 'form-data; name*label', 'label', false],
    ['whitespace inside a name', 'form-data; na me=label', 'label', false],
    ['an unescaped quote in a filename, as some clients send it', 'form-data; name="up"; filename="a"b.txt"', 'up', true],
  ])('reads %s, which busboy leaves out and the others read alike', (_label, disposition, name, file) => {
    const read = readPartHeaders(`Content-Disposition: ${disposition}`, true);
    expect(read.strict).toBe(true);
    expect(read.readings.every((r: any) => r.name === name && r.file === file)).toBe(true);
    expect(read.readings.length).toBeGreaterThan(0);
  });

  it('still reads a name placed after a great many other parameters', () => {
    const padded = `form-data; ${'x=1; '.repeat(5_000)}name="late"`;
    expect(readDisposition(padded).names).toEqual(['late']);
  });

  it('reads a long, hostile value in linear time', () => {
    const time = (count: number) => {
      const hostile = `form-data; ${'name="a\\"; '.repeat(count)}`;
      const startedAt = performance.now();
      readDisposition(hostile);
      return performance.now() - startedAt;
    };
    time(5_000);
    const small = Math.min(time(5_000), time(5_000));
    const large = Math.min(time(40_000), time(40_000));
    expect(large / Math.max(small, 0.5)).toBeLessThan(24);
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

  it('files the part under the name each parser reads, and finds its header block not strict', () => {
    const { files, strict } = parseMultipart(hostile(50), BOUNDARY);

    // busboy reads the first name, @fastify/busboy and undici the last.
    expect(Object.keys(files).sort()).toEqual(['f0', 'f49']);
    expect(files.f0).toMatchObject({ filename: 'a.txt', type: 'text/plain' });
    expect(files.f49).toEqual(files.f0);
    expect(strict).toBe(false);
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
