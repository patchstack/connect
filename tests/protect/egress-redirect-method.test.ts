import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createProtection } from '../../src/protect/runtime.js';

// The method and body a followed redirect carries follow the Fetch standard's HTTP-redirect fetch:
// a 303 on anything but GET or HEAD, and a 301/302 on a POST, become a bodyless GET without the
// request-body headers; every other case keeps its method and body. Each case is checked against
// native fetch following the same redirect.

type Seen = { method: string; body: string; contentType: string | null; contentLanguage: string | null };

const nativeFetch = globalThis.fetch;
let server: Server;
let base: string;
let seen: Seen[] = [];
let protection: any;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const redirect = /^\/redirect\/(\d+)$/.exec(req.url ?? '');
      if (redirect) {
        res.writeHead(Number(redirect[1]), { location: '/final' });
        res.end();
        return;
      }
      seen.push({
        method: req.method ?? '',
        body: Buffer.concat(chunks).toString(),
        contentType: req.headers['content-type'] ?? null,
        contentLanguage: (req.headers['content-language'] as string | undefined) ?? null,
      });
      res.end(req.method === 'HEAD' ? undefined : 'final');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  protection?.uninstallEgress?.();
  protection?.stop?.();
  protection = undefined;
  globalThis.fetch = nativeFetch;
});

async function finalHop(fetchImpl: typeof fetch, status: number, method: string): Promise<Seen> {
  seen = [];
  const init: RequestInit = { method };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = 'payload';
    init.headers = { 'content-type': 'text/plain', 'content-language': 'en' };
  }
  const response = await fetchImpl(`${base}/redirect/${status}`, init);
  await response.arrayBuffer();
  expect(response.redirected).toBe(true);
  expect(seen).toHaveLength(1);
  return seen[0];
}

const asGet: Omit<Seen, 'method'> = { body: '', contentType: null, contentLanguage: null };
const kept: Omit<Seen, 'method'> = { body: 'payload', contentType: 'text/plain', contentLanguage: 'en' };

const cases: Array<[number, string, Seen]> = [
  [303, 'HEAD', { method: 'HEAD', ...asGet }],
  [303, 'GET', { method: 'GET', ...asGet }],
  [303, 'POST', { method: 'GET', ...asGet }],
  [303, 'PUT', { method: 'GET', ...asGet }],
  [303, 'DELETE', { method: 'GET', ...asGet }],
  [301, 'POST', { method: 'GET', ...asGet }],
  [302, 'POST', { method: 'GET', ...asGet }],
  [301, 'PUT', { method: 'PUT', ...kept }],
  [302, 'PUT', { method: 'PUT', ...kept }],
  [301, 'HEAD', { method: 'HEAD', ...asGet }],
  [302, 'GET', { method: 'GET', ...asGet }],
  [307, 'POST', { method: 'POST', ...kept }],
  [307, 'PUT', { method: 'PUT', ...kept }],
  [308, 'POST', { method: 'POST', ...kept }],
  [308, 'PATCH', { method: 'PATCH', ...kept }],
  [307, 'HEAD', { method: 'HEAD', ...asGet }],
];

describe('egress redirect following rewrites the method as the Fetch standard does', () => {
  it.each(cases)('%i on %s', async (status, method, expected) => {
    const native = await finalHop(nativeFetch, status, method);
    expect(native).toEqual(expected);

    protection = await createProtection({ egress: true, mode: 'block', allowHosts: ['127.0.0.1'] });
    expect(globalThis.fetch).not.toBe(nativeFetch);
    expect(await finalHop(globalThis.fetch, status, method)).toEqual(expected);
  });
});
