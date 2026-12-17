import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import {
  JsonBodyError,
  ValidationBudgetError,
  assertFormFieldBudget,
  assertJsonValidationBudget,
  createResolvedRouteGuard,
  readBoundedJsonBody,
} from '@patchstack/connect/protect';

function appWithValidationErrors() {
  const app = new Hono();
  app.onError((error, context) => {
    if (error instanceof ValidationBudgetError || error instanceof JsonBodyError) {
      return context.json({ reason: error.reason }, error.status);
    }
    if (error instanceof SyntaxError) return context.json({ reason: 'invalid-json' }, 400);
    throw error;
  });
  return app;
}

describe('validation budgets through the built Connect package', () => {
  it('admits valid JSON, preserves Zod validation and rejects excess work before schema traversal', async () => {
    const app = appWithValidationErrors();
    const visit = vi.fn();
    const schema = z.object({ names: z.array(z.string().transform(name => {
      visit(name);
      return name.trim();
    })) });
    const parse = vi.fn((value: unknown) => schema.safeParse(value));
    app.post('/signups', async context => {
      const text = await readBoundedJsonBody(context.req.raw.body, { maxBytes: 128, maxDepth: 4, maxTokens: 32 });
      const value: unknown = JSON.parse(text);
      assertJsonValidationBudget(value, { maxDepth: 2, maxEntries: 6, maxCollectionEntries: 3 });

      const result = parse(value);
      return result.success ? context.json(result.data) : context.json({ reason: 'validation' }, 422);
    });
    const post = (body: string) => app.request('/signups', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });

    const rejected = await post(JSON.stringify({ names: ['Ada', 'Jo', 'Bo', 'Sam'] }));
    expect(rejected.status).toBe(413);
    expect(await rejected.json()).toEqual({ reason: 'collection-entries' });
    expect((await post(JSON.stringify({ names: ['x'.repeat(140)] }))).status).toBe(413);
    expect((await post('{"names":')).status).toBe(400);
    expect(parse).not.toHaveBeenCalled();
    expect(visit).not.toHaveBeenCalled();

    expect((await post(JSON.stringify({ names: [4] }))).status).toBe(422);
    const accepted = await post(JSON.stringify({ names: [' Ada ', 'Jo', 'Bo'] }));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ names: ['Ada', 'Jo', 'Bo'] });
    expect(parse).toHaveBeenCalledTimes(2);
    expect(visit).toHaveBeenCalledTimes(3);
  });

  it('checks decoded URL-encoded and multipart field names before Hono expands them', async () => {
    const app = appWithValidationErrors();
    const expand = vi.fn();
    app.post('/profile', bodyLimit({ maxSize: 1024, onError: context => context.json({ reason: 'bytes' }, 413) }), async context => {
      const form = await context.req.formData();
      assertFormFieldBudget(form.keys(), { maxDepth: 3, maxFields: 4, maxPathSegments: 8 });

      expand();
      return context.json(await context.req.parseBody({ dot: true, all: true }));
    });
    const post = (body: URLSearchParams | FormData) => app.request('/profile', { method: 'POST', body });

    const deepName = await post(new URLSearchParams('profile%2Eaddress%2Eoffice%2Ecity=Oslo'));
    expect(deepName.status).toBe(413);
    expect(await deepName.json()).toEqual({ reason: 'depth' });
    const repeated = new FormData();
    for (const role of ['reader', 'editor', 'writer', 'owner', 'guest']) repeated.append('profile.roles[]', role);
    const overFieldCount = await post(repeated);
    expect(overFieldCount.status).toBe(413);
    expect(await overFieldCount.json()).toEqual({ reason: 'fields' });
    const overByteLimit = await post(new URLSearchParams({ name: 'x'.repeat(1100) }));
    expect(overByteLimit.status).toBe(413);
    expect(await overByteLimit.json()).toEqual({ reason: 'bytes' });
    expect(expand).not.toHaveBeenCalled();

    const urlEncoded = await post(new URLSearchParams('profile%2Eaddress%2Ecity=Oslo&profile.name=Ada'));
    expect(urlEncoded.status).toBe(200);
    expect(await urlEncoded.json()).toEqual({ profile: { address: { city: 'Oslo' }, name: 'Ada' } });
    const multipart = new FormData();
    multipart.append('profile.roles[]', 'reader');
    multipart.append('profile.roles[]', 'editor');
    const accepted = await post(multipart);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ profile: { 'roles[]': ['reader', 'editor'] } });
    expect(expand).toHaveBeenCalledTimes(2);
  });

  it('uses the app-owned permission on both registrations of a selected Hono handler', async () => {
    const app = new Hono();
    const handle = vi.fn((_context: Context) => new Response('document'));
    const protect = createResolvedRouteGuard({
      authorize: ({ routeId, args: [context] }: { routeId: string; args: readonly [Context] }) =>
        routeId === 'document.read' && context.req.header('authorization') === 'Bearer demo-reader',
      onDenied: () => new Response(null, { status: 403 }),
    });
    const wrapped = protect('document.read', handle);
    app.get('/catalog/document', wrapped);
    app.get('/catalog/featured', wrapped);

    for (const path of ['/catalog/document', '/catalog/featured']) {
      expect((await app.request(path)).status).toBe(403);
      const accepted = await app.request(path, { headers: { authorization: 'Bearer demo-reader' } });
      expect(await accepted.text()).toBe('document');
    }
    expect(handle).toHaveBeenCalledTimes(2);
  });
});
