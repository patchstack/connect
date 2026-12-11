import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  createOutputProjection,
  createRedirectPolicy,
  createResolvedRouteGuard,
} from '@patchstack/connect/protect';

const PUBLIC = 'https://cms.example.com';
const IDP = 'https://idp.example.org';
const SECRET = 'synthetic-secret-marker';

const policy = createRedirectPolicy({
  publicOrigins: PUBLIC,
  routes: { 'auth.login': {}, 'auth.openid': { externalOrigins: [IDP] } },
  fallback: '/login?error=redirect',
});

// Payloads from the redirect advisories, sent through each framework's own query and body parsers.
const hostile = [
  'https://evil.com\\@cms.example.com', // @tinyhttp/res GHSA-8q4p-mhxr-fq83
  '/\\evil.example', // d9 GHSA-f42p-ffpq-jh5c
  '\\/evil.example', // d9 GHSA-f42p-ffpq-jh5c
  'https://cms.example.com:8443', // d9 GHSA-f42p-ffpq-jh5c, port
  'https://attacker.example', // d9 GHSA-qmqf-6vxq-c7f4, RelayState
  '/..//attacker.example', // directus GHSA-mx4v-3x73-73jq
  '//evil.example', // react-router GHSA-2j2x-hqr9-3h42, sveltekit GHSA-pfhg-q3qv-9q6r
  '/\t/evil.example', // react-router GHSA-7m2v-44vx-v55w
  'javascript:alert(document.domain)', // react-router GHSA-jjmj-jmhj-qwj2
  "javascript:fetch('/api/auth/get-session')//", // better-auth GHSA-86j7-9j95-vpqj
  '/%2F%2Fevil.example',
  'https://cms.example.com@evil.example',
  'https://cmѕ.example.com/',
  ' //evil.example',
  'http:evil.example',
];
const benign: Array<[string, string]> = [
  ['/dashboard?tab=2#top', '/dashboard?tab=2#top'],
  ['settings', '/settings'],
  ['/über', '/%C3%BCber'],
  [`${PUBLIC}/docs`, '/docs'],
];

async function listen(app: RequestListener, use: (base: string) => Promise<void>) {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function locationFor(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, redirect: 'manual' });
  await response.arrayBuffer();
  expect(response.status).toBe(303);
  return response.headers.get('location')!;
}

// The browser's view: where following the header from our login page actually goes.
function expectOnSite(location: string) {
  for (const page of [`${PUBLIC}/login`, 'http://cms.example.com/login']) {
    expect(new URL(location, page).host).toBe('cms.example.com');
  }
}

async function exerciseRedirects(base: string) {
  // CONTROL: the same router redirecting the raw value sends these browsers off-site.
  for (const next of ['//evil.example', 'https://attacker.example']) {
    const raw = await locationFor(`${base}/raw?${new URLSearchParams({ next })}`);
    expect(new URL(raw, `${PUBLIC}/login`).host).not.toBe('cms.example.com');
  }
  for (const next of hostile) {
    const location = await locationFor(`${base}/login?${new URLSearchParams({ next })}`);
    expect(location).toBe('/login?error=redirect');
    const relay = await locationFor(`${base}/acs`, {
      method: 'POST',
      body: new URLSearchParams({ SAMLResponse: 'invalid', RelayState: next }),
    });
    expect(relay).toBe('/login?error=redirect');
  }
  for (const [next, expected] of benign) {
    const location = await locationFor(`${base}/login?${new URLSearchParams({ next })}`);
    expect(location).toBe(expected);
    expectOnSite(location);
  }
  // Express 4 treated `back` as the Referer; the checked location is the path /back.
  expect(await locationFor(`${base}/login?next=back`, { headers: { referer: 'https://evil.example/' } })).toBe('/back');
  expect(await locationFor(`${base}/openid?${new URLSearchParams({ next: `${IDP}/authorize?x=1` })}`)).toBe(`${IDP}/authorize?x=1`);
  expect(await locationFor(`${base}/login?${new URLSearchParams({ next: `${IDP}/authorize` })}`)).toBe('/login?error=redirect');
}

// Recipient-scoped document output behind the #554 route guard.
const documentOutput = createOutputProjection({
  fields: {
    id: true,
    title: true,
    owner: { fields: { id: true, name: true, email: { allow: ({ recipient, source }) => (recipient as { id?: string })?.id === (source as { id?: string }).id } } },
    audit: { roles: ['admin'], items: { fields: { at: true, action: true } } },
  },
});
const stored = {
  id: 'doc-1',
  title: 'Plan',
  ownerId: 'u-1',
  owner: { id: 'u-1', name: 'Owner', email: 'owner@example.com', oauth2: { accessToken: SECRET }, passwordHash: SECRET },
  audit: [{ at: new Date('2026-01-01T00:00:00Z'), action: 'create', ip: '203.0.113.9' }],
  internal: { apiKey: SECRET },
};
const sessions = new Map([
  ['Bearer owner-fixture', { id: 'u-1', roles: ['member'], permissions: ['documents.read'] }],
  ['Bearer admin-fixture', { id: 'u-9', roles: ['admin'], permissions: ['documents.read'] }],
  ['Bearer guest-fixture', { id: 'u-5', roles: ['member'], permissions: [] }],
]);

async function exerciseDocuments(base: string, load: ReturnType<typeof vi.fn>) {
  const get = async (token: string) => {
    const response = await fetch(`${base}/documents/doc-1`, { headers: { authorization: token } });
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    return { status: response.status, body: response.ok ? JSON.parse(text) : undefined };
  };
  expect(await get('Bearer owner-fixture')).toEqual({ status: 200, body: {
    id: 'doc-1', title: 'Plan', owner: { id: 'u-1', name: 'Owner', email: 'owner@example.com' },
  } });
  expect(await get('Bearer admin-fixture')).toEqual({ status: 200, body: {
    id: 'doc-1', title: 'Plan', owner: { id: 'u-1', name: 'Owner' },
    audit: [{ at: '2026-01-01T00:00:00.000Z', action: 'create' }],
  } });
  expect((await get('Bearer guest-fixture')).status).toBe(403);
  expect(load).toHaveBeenCalledTimes(2);
}

function guard<Request extends object>(header: (request: Request) => string | undefined, deny: (...args: any[]) => unknown) {
  const verified = new WeakMap<object, { id: string; roles: string[] }>();
  const protectRoute = createResolvedRouteGuard({
    authorize: ({ routeId, args: [request] }: { routeId: string; args: readonly [Request, ...unknown[]] }) => {
      const principal = sessions.get(header(request) ?? '');
      if (!principal?.permissions.includes(routeId)) return false;
      verified.set(request, principal);
      return true;
    },
    onDenied: ({ args }) => deny(...args),
  });
  return { protectRoute, recipientOf: (request: Request) => verified.get(request) };
}

describe('redirect policy and output projection through real HTTP routers', () => {
  it('Express: checks redirect destinations from query and form input and projects guarded JSON', async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.get('/login', (request, response) => {
      response.redirect(303, policy.check(request.query.next, { routeId: 'auth.login' }).location);
    });
    app.get('/raw', (request, response) => response.redirect(303, String(request.query.next)));
    app.get('/openid', (request, response) => {
      response.redirect(303, policy.check(request.query.next, { routeId: 'auth.openid' }).location);
    });
    app.post('/acs', (request, response) => {
      response.redirect(303, policy.check(request.body.RelayState, { routeId: 'auth.login' }).location);
    });

    const load = vi.fn(async () => stored);
    const { protectRoute, recipientOf } = guard<express.Request>(
      request => request.get('authorization'),
      (_request, response: express.Response) => { response.sendStatus(403); },
    );
    app.get('/documents/:id', protectRoute('documents.read', async (request: express.Request, response: express.Response) => {
      response.json(documentOutput(await load(request.params.id), { recipient: recipientOf(request) }));
    }));

    await listen(app, async base => {
      await exerciseRedirects(base);
      await exerciseDocuments(base, load);
    });
  });

  it('Fastify: checks redirect destinations and projects the value a guarded handler returns', async () => {
    const app = fastify();
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    });
    const next = (request: { query: unknown }) => (request.query as Record<string, unknown>).next;
    app.get('/login', (request, reply) => reply.redirect(policy.check(next(request), { routeId: 'auth.login' }).location, 303));
    app.get('/raw', (request, reply) => reply.redirect(String(next(request)), 303));
    app.get('/openid', (request, reply) => reply.redirect(policy.check(next(request), { routeId: 'auth.openid' }).location, 303));
    app.post('/acs', (request, reply) =>
      reply.redirect(policy.check((request.body as Record<string, unknown>).RelayState, { routeId: 'auth.login' }).location, 303));

    const load = vi.fn(async () => stored);
    type FastifyRequest = Parameters<Parameters<typeof app.get>[1]>[0];
    const { protectRoute, recipientOf } = guard<FastifyRequest>(
      request => request.headers.authorization,
      (_request, reply) => reply.code(403).send(),
    );
    app.get('/documents/:id', protectRoute('documents.read', async (request: FastifyRequest) =>
      documentOutput(await load((request.params as { id: string }).id), { recipient: recipientOf(request) })));

    try {
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      await exerciseRedirects(base);
      await exerciseDocuments(base, load);
    } finally {
      await app.close();
    }
  });
});
