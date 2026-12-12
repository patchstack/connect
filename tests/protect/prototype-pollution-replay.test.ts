import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { RuleEngine } from '../../src/protect/engine/engine.js';
import { fromFetchRequest } from '../../src/protect/engine/fetch.js';
import { createNodeMiddleware, fromNodeRequest } from '../../src/protect/engine/node.js';
import { POLLUTION_RULE } from './fixtures/capability-rules.js';

// The prototype-pollution class, replayed against a synthetic application: a recursive merge of a parsed
// JSON body and a bracket-expanding form parser — the two sinks behind most public advisories in this
// class. Neither guards `__proto__` or `constructor`, so one request pollutes every object in the process.

function unsafeMerge(target: any, source: any): any {
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value !== null && typeof value === 'object') {
      if (!target[key]) target[key] = {};
      unsafeMerge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function unsafeSetPath(target: any, name: string, value: string) {
  const path = name.split(/[[\].]/).filter(Boolean);
  let at = target;
  for (const segment of path.slice(0, -1)) {
    if (!at[segment]) at[segment] = {};
    at = at[segment];
  }
  at[path[path.length - 1]] = value;
}

function vulnerableApp(req: IncomingMessage & { body?: any }, res: ServerResponse) {
  const settings = {};
  const type = req.headers['content-type'] ?? '';
  if (type.startsWith('application/json')) unsafeMerge(settings, req.body);
  else for (const [name, value] of Object.entries(req.body ?? {})) unsafeSetPath(settings, name, String(value));
  res.end('saved');
}

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
  delete (Object.prototype as any).polluted;
});

async function serve(guarded: boolean): Promise<string> {
  const guard = createNodeMiddleware({ firewall: [POLLUTION_RULE] });
  const passthrough = (req: any, _res: ServerResponse, next: () => void) => {
    // The same body handling as the guard, without the rules: the parsed body is handed on.
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      req.body = fromNodeRequest(req, Buffer.concat(chunks).toString('utf8')).body;
      next();
    });
  };
  const front = guarded ? guard : passthrough;
  const server = createServer((req, res) => front(req, res, () => vulnerableApp(req as never, res)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/settings`;
}

const PAYLOADS: Array<[string, string, string]> = [
  ['JSON __proto__', 'application/json', '{"theme":"dark","__proto__":{"polluted":"yes"}}'],
  ['JSON escaped __proto__', 'application/json', '{"\\u005f\\u005fproto\\u005f\\u005f":{"polluted":"yes"}}'],
  ['JSON constructor.prototype', 'application/json', '{"constructor":{"prototype":{"polluted":"yes"}}}'],
  ['form __proto__', 'application/x-www-form-urlencoded', 'theme=dark&a[__proto__][polluted]=yes'],
  ['form encoded brackets', 'application/x-www-form-urlencoded', 'a%5B__proto__%5D%5Bpolluted%5D=yes'],
  ['form constructor.prototype', 'application/x-www-form-urlencoded', 'a[constructor][prototype][polluted]=yes'],
];

describe('a prototype-pollution request, replayed over HTTP', () => {
  it.each(PAYLOADS)('pollutes the process without the guard: %s', async (_label, type, body) => {
    const url = await serve(false);
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': type }, body });
    expect(response.status).toBe(200);
    expect(({} as any).polluted).toBe('yes');
  });

  it.each(PAYLOADS)('is refused, and pollutes nothing, with the generic rule: %s', async (_label, type, body) => {
    const url = await serve(true);
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': type }, body });
    expect(response.status).toBe(403);
    expect(({} as any).polluted).toBeUndefined();
  });
});

// Ordinary traffic, including the near misses the rule must not read as pollution: a field called
// `constructor` or `prototype`, `__proto__` as a VALUE, prefixes and suffixes of the names.
const BENIGN: Array<{ method: string; url: string; type?: string; body?: string }> = [
  { method: 'GET', url: '/' },
  { method: 'GET', url: '/api/items?sort=created_at&order=desc&page=2' },
  { method: 'GET', url: '/api/items?filter[status]=open&filter[owner][id]=7' },
  { method: 'GET', url: '/search?q=__proto__' },
  { method: 'GET', url: '/search?q=constructor.prototype' },
  { method: 'GET', url: '/search?constructor=Volvo' },
  { method: 'GET', url: '/docs/Object.prototype.constructor' },
  { method: 'POST', url: '/api/cars', type: 'application/json', body: '{"constructor":"Volvo","model":"XC90"}' },
  { method: 'POST', url: '/api/people', type: 'application/json', body: '{"constructor":{"name":"Ada","born":1815}}' },
  { method: 'POST', url: '/api/docs', type: 'application/json', body: '{"prototype":{"constructor":"x"},"title":"spec"}' },
  { method: 'POST', url: '/api/notes', type: 'application/json', body: '{"text":"__proto__ and constructor.prototype are JS terms"}' },
  { method: 'POST', url: '/api/notes', type: 'application/json', body: '{"tags":["__proto__","constructor","prototype"]}' },
  { method: 'POST', url: '/api/keys', type: 'application/json', body: '{"__proto":1,"proto__":2,"_proto_":3,"x__proto__x":4,"PROTO":5,"Constructor":{"prototype":1}}' },
  { method: 'POST', url: '/api/keys', type: 'application/json', body: '{"constructor_id":1,"prototype_url":"/p","my.constructor":{"name":"x"}}' },
  { method: 'POST', url: '/api/orders', type: 'application/json', body: '{"orders":[{"id":1,"lines":[{"sku":"a","qty":2}]},{"id":2,"lines":[]}]}' },
  { method: 'POST', url: '/api/batch', type: 'application/json', body: '[{"op":"add","path":"/a"},{"op":"remove","path":"/b"}]' },
  { method: 'POST', url: '/api/i18n', type: 'application/json', body: '{"café":"☕","名前":"テスト","emoji":"🎉"}' },
  { method: 'POST', url: '/api/flat', type: 'application/json', body: '{"user.name":"a","user.email":"b@c.d","a[0]":"x"}' },
  { method: 'POST', url: '/login', type: 'application/x-www-form-urlencoded', body: 'username=ada&password=p%40ss&remember=on' },
  { method: 'POST', url: '/profile', type: 'application/x-www-form-urlencoded', body: 'user[name]=Ada&user[address][city]=London&items[0][id]=1&items[]=2' },
  { method: 'POST', url: '/profile', type: 'application/x-www-form-urlencoded', body: 'constructor=Volvo&prototype=1&a[constructor]=x' },
  { method: 'POST', url: '/upload', type: 'multipart/form-data; boundary=b', body: '--b\r\ncontent-disposition: form-data; name="title"\r\n\r\nconstructor\r\n--b\r\ncontent-disposition: form-data; name="file"; filename="__proto__.txt"\r\ncontent-type: text/plain\r\n\r\nhello\r\n--b--' },
  { method: 'POST', url: '/text', type: 'text/plain', body: 'just {"__proto__" text that is not JSON' },
];

describe('the generic rule on ordinary traffic', () => {
  const engine = new RuleEngine({ firewall: [POLLUTION_RULE] });

  it.each(BENIGN)('passes $method $url $body', async ({ method, url, type, body }) => {
    const headers = type ? { 'content-type': type } : {};
    const node = fromNodeRequest({ method, url, headers }, body ?? '');
    const fetched = await fromFetchRequest(new Request(`https://app.test${url}`, { method, headers, body }));
    expect(engine.evaluate(node).blocked).toBe(false);
    expect(engine.evaluate(fetched).blocked).toBe(false);
  });

  it('passes a 1 MB ordinary body, searching all of it', () => {
    const records = Array.from({ length: 12400 }, (_, i) => ({ id: i, name: `item-${i}`, tags: ['a', 'b'], meta: { constructor: 'x', n: i } }));
    const body = JSON.stringify({ records });
    expect(body.length).toBeGreaterThan(1_000_000);
    expect(body.length).toBeLessThan(1024 * 1024);
    const result = engine.evaluate(fromNodeRequest({ method: 'POST', url: '/bulk', headers: { 'content-type': 'application/json' } }, body));
    expect(result).toMatchObject({ blocked: false });
    expect(result.skips ?? []).toEqual([]);
  });

  it('finds a key placed after a 1 MB padding', () => {
    // The walk has no node cap a request under the body cap can reach, so padding cannot push a key past it.
    const padding = '{},'.repeat(330_000);
    const body = `[${padding}{"a":{"__proto__":{"polluted":1}}}]`;
    expect(body.length).toBeLessThan(1024 * 1024);
    const result = engine.evaluate(fromNodeRequest({ method: 'POST', url: '/bulk', headers: { 'content-type': 'application/json' } }, body));
    expect(result.blocked).toBe(true);
  });
});
