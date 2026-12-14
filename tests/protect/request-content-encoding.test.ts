import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';
import { createNodeMiddleware } from '../../src/protect/engine/node.js';

/**
 * A request body sent under a `Content-Encoding` is screened as the application reads it: decoded.
 *
 * Every case goes over a real socket. Express's body parser inflates gzip, deflate and br by default, so
 * an adapter that reads the stream itself has to decode it too. Where a host parser has already filled
 * `req.body`, the guard screens that decoded value. A coding the guard cannot decode, or a body that
 * fails to decode, is reported as a skip and is not handed on as `req.body`.
 */

const MARKER = 'sample-marker-7f3a';
const rules = {
  firewall: [{ id: 'title-marker', title: 'title marker', rule_v2: [{ parameter: 'post.title', match: { type: 'contains', value: MARKER } }] }],
  whitelists: [],
  whitelist_keys: {},
};
const matching = JSON.stringify({ title: `a ${MARKER} b` });
const benign = JSON.stringify({ title: 'hello' });

type Skip = { phase: string; reason: string; detail?: Record<string, unknown> };
type Reply = { status: number; body: string };

const ENCODERS: Record<string, (text: string) => Buffer> = {
  gzip: (t) => gzipSync(t),
  deflate: (t) => deflateSync(t),
  br: (t) => brotliCompressSync(t),
  // Decoded where the running Node has zstd, as Express's body parser does there.
  ...(typeof (zlib as any).zstdCompressSync === 'function' ? { zstd: (t: string) => (zlib as any).zstdCompressSync(t) } : {}),
};

async function guard(extra: Record<string, unknown> = {}) {
  const skips: Skip[] = [];
  const protection: any = await createProtection({ rules, mode: 'block', onError: () => {}, onSkip: (s: Skip) => skips.push(s), ...extra });
  // `node()` takes its byte limit as its own option; the Fetch adapter reads the protection's.
  const nodeOptions = { maxBodyBytes: extra.maxBodyBytes };
  return { protection: { ...protection, node: () => protection.node(nodeOptions) }, skips };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/submit`;
}

function post(url: string, body: Buffer | string, encoding?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? Buffer.from(body) : body;
    const headers: Record<string, string | number> = { 'content-type': 'application/json', 'content-length': payload.length };
    if (encoding !== undefined) headers['content-encoding'] = encoding;
    const req = httpRequest(url, { method: 'POST', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Each way the guard can sit in front of an application. The app echoes the body it was handed. */
type Mount = (protection: any) => Promise<string>;
const echo = (res: ServerResponse, body: unknown) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ body: body ?? null }));
};

const MOUNTS: Record<string, Mount> = {
  'node()': (protection) => {
    const mw = protection.node();
    return listen((req, res) => mw(req, res, () => echo(res, (req as any).body)));
  },
  'fetch()': (protection) => {
    const app = protection.fetch(async (request: Request) => new Response(JSON.stringify({ body: request.headers.get('content-encoding') }), { headers: { 'content-type': 'application/json' } }));
    return listen(async (req, res) => {
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: Readable.toWeb(req) as ReadableStream,
        duplex: 'half',
      } as RequestInit & { duplex: string });
      const response: Response = await app(request);
      res.statusCode = response.status;
      res.end(Buffer.from(await response.arrayBuffer()));
    });
  },
  'express: node() before express.json()': (protection) => {
    const app = express();
    app.use(protection.node());
    app.use(express.json());
    app.post('/submit', (req, res) => res.json({ body: req.body ?? null }));
    return listen(app as any);
  },
  'express: express() after express.json()': (protection) => {
    const app = express();
    app.use(express.json());
    app.use(protection.express());
    app.post('/submit', (req, res) => res.json({ body: req.body ?? null }));
    return listen(app as any);
  },
  'express: node() after express.json()': (protection) => {
    const app = express();
    app.use(express.json());
    app.use(protection.node());
    app.post('/submit', (req, res) => res.json({ body: req.body ?? null }));
    return listen(app as any);
  },
};

describe.each(Object.keys(MOUNTS))('a content-encoded request body through %s', (mount) => {
  it.each(Object.keys(ENCODERS))('screens the decoded %s body', async (encoding) => {
    const { protection } = await guard();
    const url = await MOUNTS[mount](protection);
    expect((await post(url, ENCODERS[encoding](matching), encoding)).status).toBe(403);
  });

  it.each(Object.keys(ENCODERS))('passes a non-matching %s body on, decoded where the guard parses it', async (encoding) => {
    const { protection, skips } = await guard();
    const url = await MOUNTS[mount](protection);
    const reply = await post(url, ENCODERS[encoding](benign), encoding);
    expect(reply.status).toBe(200);
    if (mount !== 'fetch()') expect(JSON.parse(reply.body).body).toEqual({ title: 'hello' });
    expect(skips.filter((s) => s.phase === 'request')).toEqual([]);
  });

  it('screens an identity body as before', async () => {
    const { protection } = await guard();
    const url = await MOUNTS[mount](protection);
    expect((await post(url, matching, 'identity')).status).toBe(403);
    expect((await post(url, matching)).status).toBe(403);
  });
});

/** The two adapters that read the request stream themselves. */
const READERS = ['node()', 'fetch()'] as const;

describe.each(READERS)('codings the %s adapter reads itself', (mount) => {
  it('decodes stacked codings in reverse order of application', async () => {
    const { protection } = await guard();
    const url = await MOUNTS[mount](protection);
    const stacked = brotliCompressSync(gzipSync(matching));
    expect((await post(url, stacked, 'gzip, br')).status).toBe(403);
  });

  it('decodes x-gzip', async () => {
    const { protection } = await guard();
    const url = await MOUNTS[mount](protection);
    expect((await post(url, gzipSync(matching), 'x-gzip')).status).toBe(403);
  });

  it('reports deflate data without its zlib wrapper as failing to decode, as a body parser refuses it', async () => {
    const { protection, skips } = await guard();
    const url = await MOUNTS[mount](protection);
    expect((await post(url, deflateRawSync(benign), 'deflate')).status).toBe(200);
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'decode-failed' }));
  });

  it('reports an encoded body that ends before its stream does', async () => {
    const { protection, skips } = await guard();
    const url = await MOUNTS[mount](protection);
    const whole = gzipSync(benign);
    const reply = await post(url, whole.subarray(0, whole.length - 4), 'gzip');
    expect(reply.status).toBe(200);
    if (mount === 'node()') expect(JSON.parse(reply.body).body).toBeNull();
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'decode-failed' }));
  });

  it('reports more stacked codings than it decodes', async () => {
    const { protection, skips } = await guard();
    const url = await MOUNTS[mount](protection);
    const fourTimes = gzipSync(gzipSync(gzipSync(gzipSync(benign))));
    expect((await post(url, fourTimes, 'gzip, gzip, gzip, gzip')).status).toBe(200);
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'encoded-body' }));
  });

  it('reads coding names case-insensitively', async () => {
    const { protection } = await guard();
    const url = await MOUNTS[mount](protection);
    expect((await post(url, gzipSync(matching), ' GZip ')).status).toBe(403);
  });

  it('reports a coding it cannot decode, and still screens the bytes it received', async () => {
    const { protection, skips } = await guard();
    const url = await MOUNTS[mount](protection);
    const reply = await post(url, benign, 'x-unknown');
    expect(reply.status).toBe(200);
    if (mount === 'node()') expect(JSON.parse(reply.body).body).toBeNull();
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'encoded-body', detail: expect.objectContaining({ encoding: 'x-unknown' }) }));
    expect(protection.coverage().skipped['request:encoded-body']).toBe(1);
    // The received bytes are still matched.
    expect((await post(url, matching, 'x-unknown')).status).toBe(403);
  });

  it('reports a body that fails to decode', async () => {
    const { protection, skips } = await guard();
    const url = await MOUNTS[mount](protection);
    const corrupt = gzipSync(benign);
    corrupt[corrupt.length - 6] ^= 0xff; // break the CRC trailer
    const reply = await post(url, corrupt, 'gzip');
    expect(reply.status).toBe(200);
    if (mount === 'node()') expect(JSON.parse(reply.body).body).toBeNull();
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'decode-failed', detail: expect.objectContaining({ encoding: 'gzip' }) }));
  });

  it('screens the beginning of a decoded body that exceeds the byte limit, and reports the cap', async () => {
    // The beginning of a JSON body does not parse, so it is matched as raw text, as an uncompressed one is.
    const rawRules = { ...rules, firewall: [{ id: 'raw-marker', title: 'raw marker', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: MARKER } }] }] };
    const { protection, skips } = await guard({ maxBodyBytes: 4096, rules: rawRules });
    const url = await MOUNTS[mount](protection);
    const long = JSON.stringify({ title: `${MARKER}`, pad: 'a'.repeat(64 * 1024) });
    const reply = await post(url, gzipSync(long), 'gzip');
    expect(reply.status).toBe(403);
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'body-cap' }));

    skips.length = 0;
    const benignLong = JSON.stringify({ title: 'ok', pad: 'a'.repeat(64 * 1024) });
    const passed = await post(url, gzipSync(benignLong), 'gzip');
    expect(passed.status).toBe(200);
    if (mount === 'node()') expect(JSON.parse(passed.body).body).toBeNull();
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'body-cap' }));
  });

  it('stops decoding a highly compressed body at the ratio limit, and reports it', async () => {
    // 4 MiB of one repeated byte compresses by roughly a thousand to one.
    const { protection, skips } = await guard({ maxBodyBytes: 8 * 1024 * 1024 });
    const url = await MOUNTS[mount](protection);
    const bomb = gzipSync(Buffer.alloc(4 * 1024 * 1024, 0x20));
    const reply = await post(url, bomb, 'gzip');
    expect(reply.status).toBe(200);
    expect(skips).toContainEqual(expect.objectContaining({ phase: 'request', reason: 'decode-ratio' }));
  });
});

describe('the Fetch adapter', () => {
  it('also screens the body as received, which is what a Fetch handler reads', async () => {
    const rawRules = { ...rules, firewall: [{ id: 'raw-marker', title: 'raw marker', rule_v2: [{ parameter: 'raw', match: { type: 'contains', value: MARKER } }] }] };
    const { protection } = await guard({ rules: rawRules });
    const url = await MOUNTS['fetch()'](protection);
    // Data after the end of a deflate stream is not part of its decoded text.
    const withTrailer = Buffer.concat([deflateSync(benign), Buffer.from(` ${MARKER}`)]);
    expect((await post(url, withTrailer, 'deflate')).status).toBe(403);
    expect((await post(url, deflateSync(benign), 'deflate')).status).toBe(200);
  });
});

describe('createNodeMiddleware', () => {
  it('screens the decoded body and reports what it cannot decode', async () => {
    const skips: Skip[] = [];
    const mw = createNodeMiddleware(rules, { onSkip: (s: Skip) => skips.push(s) });
    const url = await listen((req, res) => mw(req, res, () => echo(res, (req as any).body)));
    expect((await post(url, gzipSync(matching), 'gzip')).status).toBe(403);
    const reply = await post(url, brotliCompressSync(benign), 'br');
    expect(JSON.parse(reply.body).body).toEqual({ title: 'hello' });
    await post(url, benign, 'x-unknown');
    expect(skips).toEqual([{ phase: 'request', reason: 'encoded-body' }]);
  });
});

describe('the Express body parser, ahead of the guard', () => {
  it('refuses a coding it does not support before the guard sees the request', async () => {
    const { protection } = await guard();
    const url = await MOUNTS['express: express() after express.json()'](protection);
    expect((await post(url, benign, 'x-unknown')).status).toBe(415);
    expect((await post(url, brotliCompressSync(gzipSync(benign)), 'gzip, br')).status).toBe(415);
  });
});
