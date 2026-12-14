import { createHmac } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import express from 'express';
import fastify from 'fastify';
import { buildSchema, execute, parse, validate } from 'graphql';
import { describe, expect, it, vi } from 'vitest';
import {
  BodyReadError,
  createGraphQLBudget,
  createResolvedRouteGuard,
  readBoundedBody,
} from '@patchstack/connect/protect';

const sign = (bytes: Uint8Array) => createHmac('sha256', 'webhook-fixture-key').update(bytes).digest('hex');

async function withExpress(app: RequestListener, use: (base: string) => Promise<void>) {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

describe('admission guards through the built runtime and real HTTP routers', () => {
  it('authorizes the selected Express handler using verified context across methods', async () => {
    const app = express();
    const router = express.Router();
    const handled = vi.fn((request, response) => {
      response.json({ item: request.params.id });
    });

    app.use((request, response, next) => {
      const token = request.get('authorization');
      response.locals.permissions = token === 'Bearer writer-fixture' ? ['catalog.read', 'catalog.write'] :
        token === 'Bearer reader-fixture' ? ['catalog.read'] : [];
      next();
    });
    const protect = createResolvedRouteGuard({
      authorize: ({ routeId, args: [, response] }) => response.locals.permissions.includes(routeId),
      onDenied: ({ args: [, response] }) => { response.sendStatus(403); },
    });
    router.get('/item/:id', protect('catalog.read', handled));
    router.post('/item/:id', protect('catalog.write', handled));
    app.use('/catalog', router);

    await withExpress(app, async base => {
      const url = `${base}/catalog/item/demo`;
      const denied = await fetch(url, { method: 'POST', headers: {
        authorization: 'Bearer reader-fixture', 'x-screened': 'true', 'x-role': 'writer',
      } });
      expect(denied.status).toBe(403);
      await denied.text();
      expect((await fetch(url, { method: 'HEAD' })).status).toBe(403);
      expect(handled).not.toHaveBeenCalled();

      const read = await fetch(url, { headers: { authorization: 'Bearer reader-fixture' } });
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({ item: 'demo' });
      const write = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer writer-fixture' } });
      expect(write.status).toBe(200);
      expect(await write.json()).toEqual({ item: 'demo' });
      expect(handled).toHaveBeenCalledTimes(2);
    });
  });

  it('keeps Express on the error path when a policy fails', async () => {
    const app = express();
    const handled = vi.fn();
    const fallback = vi.fn((_request, response) => response.sendStatus(204));
    const protect = createResolvedRouteGuard({
      authorize: () => Promise.reject('route'),
      onDenied: vi.fn(),
    });
    app.get('/catalog', protect('catalog.read', handled));
    app.get('/catalog', fallback);
    app.use((error: unknown, _request, response, _next) => {
      response.sendStatus(error instanceof Error ? 503 : 500);
    });
    await withExpress(app, async base => {
      const response = await fetch(`${base}/catalog`);
      expect(response.status).toBe(503);
      await response.text();
      expect(handled).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
    });
  });

  it('verifies original bytes from a native webhook stream after the byte limit', async () => {
    const app = express();
    const verify = vi.fn(sign);
    const readFailure = vi.fn();
    app.post('/webhook', async (request, response) => {
      try {
        const bytes = await readBoundedBody(Readable.toWeb(request), { maxBytes: 8, timeoutMs: 2_000 });
        response.sendStatus(verify(bytes) === request.get('x-signature') ? 204 : 401);
      } catch (error) {
        if (!(error instanceof BodyReadError)) throw error;
        readFailure(error);
        if (!response.destroyed) response.sendStatus(error.status);
      }
    });

    await withExpress(app, async base => {
      const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0xff, 0, 0x0d, 0x0a, 0x80);
      const valid = await fetch(`${base}/webhook`, {
        method: 'POST', body: bytes, headers: { 'x-signature': sign(bytes) },
      });
      expect(valid.status).toBe(204);
      expect(verify).toHaveBeenCalledExactlyOnceWith(bytes);

      const rejected = await fetch(`${base}/webhook`, { method: 'POST', body: new Uint8Array(9) })
        .catch(error => error);
      if (rejected instanceof Response) {
        expect(rejected.status).toBe(413);
        await rejected.text();
      } else {
        // Cancelling an adapted IncomingMessage can close its socket before Node sends the status.
        expect(rejected).toBeInstanceOf(TypeError);
      }
      expect(readFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'bytes', status: 413 }));
      expect(verify).toHaveBeenCalledOnce();
    });
  });

  it('checks a persisted GraphQL batch before execution and preserves the Fastify handler receiver', async () => {
    const app = fastify();
    const schema = buildSchema('type Book { title: String } type Query { books: [Book!]! }');
    const books = vi.fn(() => [{ title: 'A book' }]);
    const document = parse('query Catalog { books { title } } query Alternate { items: books { title } }');
    expect(validate(schema, document)).toEqual([]);
    const inspect = createGraphQLBudget({ maxCost: 2, maxDepth: 2, maxOperations: 2 });
    const protect = createResolvedRouteGuard({
      authorize: ({ routeId, args: [request] }) => routeId === 'catalog.graphql' &&
        request.headers.authorization === 'Bearer catalog-fixture',
      async onDenied({ args: [, reply] }) { await reply.code(403).send(); },
    });
    app.post('/query', protect('catalog.graphql', async function (request, reply) {
      expect(this).toBe(app);
      const { operations: names } = request.body;
      const operations = names.map(operationName => ({ document, operationName }));
      const decision = inspect(operations);
      if (!decision.allowed) return reply.code(400).send({ reason: decision.reason });
      return Promise.all(operations.map(operation => execute({ schema, ...operation, rootValue: { books } })));
    }));

    try {
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      const post = (operations, authorization = 'Bearer catalog-fixture') => fetch(`${base}/query`, {
        method: 'POST', body: JSON.stringify({ operations }), headers: { 'content-type': 'application/json', authorization },
      });
      const forbidden = await post(['Catalog'], 'Bearer anonymous-fixture');
      expect(forbidden.status).toBe(403);
      await forbidden.text();
      const denied = await post(['Catalog', 'Alternate']);
      expect(denied.status).toBe(400);
      expect(await denied.json()).toEqual({ reason: 'cost' });
      expect(books).not.toHaveBeenCalled();

      const allowed = await post(['Alternate']);
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toEqual([{ data: { items: [{ title: 'A book' }] } }]);
      expect(books).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });
});
