import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RuleEngine } from '../../src/protect/engine/engine.js';
import { fromFetchRequest } from '../../src/protect/engine/fetch.js';
import { createNodeMiddleware, fromNodeRequest } from '../../src/protect/engine/node.js';
import { normalizeRequest, REQUEST_TARGET } from '../../src/protect/engine/normalizer.js';
import { RequestResolver } from '../../src/protect/engine/request.js';
import { createProtection } from '../../src/protect/runtime.js';
import { parameterProblem } from '../../src/protect/rules/contract.js';
import { validateBundle } from '../../src/protect/rules/validate.js';
import { BYPASS_RULE } from './fixtures/capability-rules.js';

function resolverOf(req: any) {
  return new RequestResolver({ ...req, ...normalizeRequest(req) });
}

const resolve = (req: any, parameter: string) => resolverOf(req).resolve(parameter);

describe('server.REQUEST_URI_RAW', () => {
  it.each([
    '/a/%2e%2e/admin?x=%2F',
    '/a//b///c',
    '/a\\..\\admin',
    '/a/%252e%252e/b',
    '/a/%20%20/b?q=a%20%20b',
    '/a/*x*/b',
    '/a/&#46;&#46;/b',
    '/%61dmin',
    '/a;jsessionid=1/b',
    'http://app.test/a/../b',
  ])('is the Node target exactly as received: %s', (url) => {
    const req = fromNodeRequest({ method: 'GET', url });
    expect(resolve(req, 'server.REQUEST_URI_RAW')).toEqual([url]);
    expect(resolve(req, 'server.REQUEST_TARGET_SOURCE')).toEqual(['transport']);
  });

  it('keeps what the normalized URI folds away', () => {
    // Each pair reads the same through REQUEST_URI and differently through REQUEST_URI_RAW.
    for (const [encoded, plain] of [
      ['/%61dmin', '/admin'],
      ['/a%2Fb', '/a/b'],
      ['/a/%20%20b', '/a/ b'],
      ['/a/%2Fb', '/a//b'],
    ]) {
      const a = fromNodeRequest({ method: 'GET', url: encoded });
      const b = fromNodeRequest({ method: 'GET', url: plain });
      expect(resolve(a, 'server.REQUEST_URI'), encoded).toEqual(resolve(b, 'server.REQUEST_URI'));
      expect(resolve(a, 'server.REQUEST_URI_RAW')).not.toEqual(resolve(b, 'server.REQUEST_URI_RAW'));
    }
  });

  it('uses the request line on an Express request, before a mount rewrites url', () => {
    // An IncomingMessage carries its own `rawHeaders`, which is what marks `originalUrl` as the request line.
    const req = { method: 'GET', originalUrl: '/api/%2e%2e/admin', url: '/%2e%2e/admin', rawHeaders: ['Host', 'app.test'], headers: { host: 'app.test' } };
    expect(resolve(req, 'server.REQUEST_URI_RAW')).toEqual(['/api/%2e%2e/admin']);
    expect(resolve(req, 'server.REQUEST_TARGET_SOURCE')).toEqual(['transport']);
  });

  it('answers with the platform URL on Fetch, and reports that the request line was not observed', async () => {
    const req = await fromFetchRequest(new Request('https://app.test/a/%2e%2e/b//c%2Fd?q=%2F'));
    const resolver = resolverOf(req);
    // The URL parser has resolved the encoded dot segment; percent-escapes and slash runs survive.
    expect(resolver.resolve('server.REQUEST_URI_RAW')).toEqual(['/b//c%2Fd?q=%2F']);
    expect(resolver.resolve('server.REQUEST_TARGET_SOURCE')).toEqual(['url']);
    expect(resolver.skips).toEqual(['raw-target-unavailable']);
  });

  it('uses a target a host seam preserved on the Fetch request', async () => {
    const request = new Request('https://app.test/admin');
    Object.defineProperty(request, REQUEST_TARGET, { value: '/x/..%2Fadmin' });
    const resolver = resolverOf(await fromFetchRequest(request));
    expect(resolver.resolve('server.REQUEST_URI_RAW')).toEqual(['/x/..%2Fadmin']);
    expect(resolver.resolve('server.REQUEST_TARGET_SOURCE')).toEqual(['transport']);
    expect(resolver.skips).toEqual([]);
  });

  it('ignores inherited or forged evidence', () => {
    const inherited = Object.create({ url: '/fake', [REQUEST_TARGET]: '/fake', rawHeaders: ['X', 'y'] });
    expect(resolve(inherited, 'server.REQUEST_URI_RAW')).toEqual([]);
    expect(resolve(inherited, 'server.RAW_HTTP_X')).toEqual([]);
    // A field called like the internal slot is request data, never the raw request.
    expect(resolve({ url: '/real', rawRequest: { target: '/fake' } }, 'server.REQUEST_URI_RAW')).toEqual(['/real']);
  });
});

describe('raw headers', () => {
  const nodeReq = {
    method: 'GET',
    url: '/',
    headers: { host: 'app.test', 'x-original-url': '/a/%2e%2e/admin', 'x-dup': 'one, two', 'x-space': 'a  b' },
    rawHeaders: ['Host', 'app.test', 'X-Original-URL', '/a/%2e%2e/admin', 'x-dup', 'one', 'X-DUP', 'two', 'X-Space', 'a  b'],
  };

  it('reads each occurrence verbatim, by a name compared without case', () => {
    const shaped = fromNodeRequest(nodeReq);
    expect(resolve(shaped, 'server.RAW_HTTP_X_ORIGINAL_URL')).toEqual(['/a/%2e%2e/admin']);
    expect(resolve(shaped, 'server.RAW_HTTP_X_DUP')).toEqual(['one', 'two']);
    expect(resolve(shaped, 'server.RAW_HTTP_X_SPACE')).toEqual(['a  b']);
    expect(resolve(shaped, 'server.RAW_HTTP_ABSENT')).toEqual([]);
    // The normalized header source decodes and folds.
    expect(resolve(shaped, 'server.HTTP_X_ORIGINAL_URL')).toEqual(['/a/../admin']);
    expect(resolve(shaped, 'server.HTTP_X_SPACE')).toEqual(['a b']);
  });

  it('lists the names as sent, in order and spelling', () => {
    const resolver = resolverOf(fromNodeRequest(nodeReq));
    expect(resolver.resolve('server.RAW_HEADER_NAMES')).toEqual(['Host\nX-Original-URL\nx-dup\nX-DUP\nX-Space']);
    expect(resolver.skips).toEqual([]);
  });

  it('falls back to the parsed headers on Fetch, and says names were not preserved', async () => {
    const resolver = resolverOf(await fromFetchRequest(new Request('https://app.test/', { headers: { 'X-Original-URL': '/a/%2e%2e/b' } })));
    expect(resolver.resolve('server.RAW_HTTP_X_ORIGINAL_URL')).toEqual(['/a/%2e%2e/b']);
    expect(resolver.resolve('server.RAW_HEADER_NAMES')[0]).toContain('x-original-url');
    expect(resolver.skips).toEqual(['raw-headers-unavailable']);
  });
});

describe('the raw sources in the contract', () => {
  it('accepts them', () => {
    for (const parameter of ['server.REQUEST_URI_RAW', 'server.REQUEST_TARGET_SOURCE', 'server.RAW_HEADER_NAMES', 'server.RAW_HTTP_X_ORIGINAL_URL']) {
      expect(parameterProblem(parameter), parameter).toBeNull();
    }
    expect(parameterProblem('server.RAW_HTTP_')).toMatch(/no key/);
    expect(parameterProblem('server.RAW_HTTP_*')).toMatch(/does not fan out/);
  });
});

// A routing-bypass class: an auth check reads one spelling of the path and the router reads another. The
// check below denies `/admin` on the URL-parsed path, while the router percent-decodes, so `/%61dmin`
// passes the check and reaches the admin handler. Synthetic, and the shape of several public advisories.
function vulnerableApp(req: IncomingMessage, res: ServerResponse) {
  const pathname = new URL(req.url ?? '/', 'http://app.test').pathname;
  if (pathname.startsWith('/admin')) {
    res.statusCode = 401;
    res.end('denied');
    return;
  }
  const routed = decodeURIComponent(pathname);
  res.statusCode = 200;
  res.end(routed.startsWith('/admin') ? 'ADMIN PANEL' : 'public');
}

let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return (server.address() as { port: number }).port;
}

/** Send a request line byte for byte: an HTTP client would normalize the target first. */
function rawGet(port: number, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
    socket.on('end', () => {
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1]);
      resolve({ status, body: data.slice(data.indexOf('\r\n\r\n') + 4) });
    });
    socket.on('error', reject);
    socket.write(`GET ${target} HTTP/1.1\r\nHost: app.test\r\nConnection: close\r\n\r\n`);
  });
}

describe('a routing bypass, replayed over a socket', () => {
  it('reaches the admin handler without the guard', async () => {
    const port = await serve(vulnerableApp);
    expect(await rawGet(port, '/admin')).toEqual({ status: 401, body: 'denied' });
    expect(await rawGet(port, '/%61dmin')).toEqual({ status: 200, body: 'ADMIN PANEL' });
  });

  it.each(['/%61dmin', '/%61%64%6d%69%6e/users', '/x/%2e%2e/admin', '/x%2F..%2Fadmin', '/x/..\\admin', '//admin'])
    ('is blocked by a rule on the raw target: %s', async (target) => {
      const guard = createNodeMiddleware({ firewall: [BYPASS_RULE] });
      const port = await serve((req, res) => guard(req, res, () => vulnerableApp(req, res)));
      expect((await rawGet(port, target)).status).toBe(403);
    });

  it('lets ordinary paths through', async () => {
    const guard = createNodeMiddleware({ firewall: [BYPASS_RULE] });
    const port = await serve((req, res) => guard(req, res, () => vulnerableApp(req, res)));
    for (const target of ['/', '/public', '/caf%C3%A9', '/docs/a%20b.pdf', '/v1.2/items', '/a/b/?next=//x&p=%2F']) {
      expect((await rawGet(port, target)).status, target).toBe(200);
    }
  });

  it('cannot be written against the normalized URI, which reads the payload as the plain path', () => {
    const normalized = { ...BYPASS_RULE, rule_v2: [{ ...BYPASS_RULE.rule_v2[0], parameter: 'server.REQUEST_URI' }] };
    const engine = new RuleEngine({ firewall: [normalized] });
    expect(engine.evaluate(fromNodeRequest({ method: 'GET', url: '/%61dmin' })).blocked).toBe(false);
  });

  it('screens the request line through the runtime Node seam too', async () => {
    const protection: any = await createProtection({ rules: { firewall: [BYPASS_RULE] }, mode: 'block', onError: () => {} } as never);
    const guard = protection.node();
    const port = await serve((req, res) => guard(req, res, () => vulnerableApp(req, res)));
    expect((await rawGet(port, '/%61dmin')).status).toBe(403);
    expect((await rawGet(port, '/public')).status).toBe(200);
  });

  it('reads the request line and raw headers through the runtime Express seam', async () => {
    const rule = {
      id: 'synthetic-transport-header',
      rule_v2: [
        { parameter: 'server.REQUEST_TARGET_SOURCE', inclusive: true, match: { type: 'equals', value: 'transport' } },
        { parameter: 'server.RAW_HTTP_X_ORIGINAL_URL', inclusive: true, match: { type: 'contains', value: '%2e%2e' } },
      ],
    };
    const protection: any = await createProtection({ rules: { firewall: [rule] }, mode: 'block', onError: () => {} } as never);
    const middleware = protection.express();
    const send = (originalUrl: string, header: string) => new Promise<number>((resolve) => {
      const req = {
        method: 'GET', url: originalUrl, originalUrl, query: {}, body: {},
        headers: { host: 'app.test', 'x-original-url': header },
        rawHeaders: ['Host', 'app.test', 'X-Original-URL', header],
        socket: { remoteAddress: '127.0.0.1' },
      };
      const res: any = { status: (code: number) => { resolve(code); return res; }, type: () => res, json: () => res, send: () => res };
      middleware(req, res, () => resolve(200));
    });
    expect(await send('/x', '/a/%2e%2e/admin')).toBe(403);
    expect(await send('/x', '/a/b')).toBe(200);
  });

  it('is accepted by the delivered-bundle validator', () => {
    expect(validateBundle({ firewall: [BYPASS_RULE] }).rejected).toEqual([]);
  });
});

describe('raw header lists a host supplies', () => {
  it('answers with each value of a header a parsed object holds as a list', () => {
    const req = { method: 'GET', url: '/', headers: { 'x-a': ['1', '2'], host: 'app.test' } };
    expect(resolve(req, 'server.RAW_HTTP_X_A')).toEqual(['1', '2']);
    expect(resolve(req, 'server.RAW_HEADER_NAMES')).toEqual(['x-a\nx-a\nhost']);
  });

  it('skips an entry of a raw header list that is not text', () => {
    const req = { method: 'GET', url: '/', headers: {}, rawHeaders: ['X-A', '1', 7, 'x', 'X-B', null, 'X-A', '2'] };
    expect(resolve(req, 'server.RAW_HTTP_X_A')).toEqual(['1', '2']);
    expect(resolve(req, 'server.RAW_HEADER_NAMES')).toEqual(['X-A\nX-A']);
  });
});
