import { describe, expect, it, vi } from 'vitest';
import { createResolvedRouteGuard } from '../../src/protect/resolved-route.js';

describe('resolved route authorization', () => {
  it('awaits the decision and preserves the handler arguments and receiver', async () => {
    let decide!: (allowed: boolean) => void;
    const authorize = vi.fn(() => new Promise<boolean>(resolve => { decide = resolve; }));
    const onDenied = vi.fn();
    const receiver = { title: 'Book' };
    const handler = vi.fn(function (this: typeof receiver, index: number, tag: string) {
      return `${this.title} ${index}: ${tag}`;
    });
    const wrapped = createResolvedRouteGuard({ authorize, onDenied })('catalog.read', handler);
    const result = wrapped.call(receiver, 2, 'fiction');

    expect(authorize).toHaveBeenCalledExactlyOnceWith({ routeId: 'catalog.read', args: [2, 'fiction'] });
    expect(handler).not.toHaveBeenCalled();
    decide(true);
    await expect(result).resolves.toBe('Book 2: fiction');
    expect(handler.mock.contexts).toEqual([receiver]);
    expect(handler).toHaveBeenCalledExactlyOnceWith(2, 'fiction');
    expect(onDenied).not.toHaveBeenCalled();
  });

  it.each([false, undefined, 'true', { permitted: true }])('denies a decision of %j', async decision => {
    const response = new Response(null, { status: 403 });
    const onDenied = vi.fn(async () => response);
    const handler = vi.fn();
    const protect = createResolvedRouteGuard({ authorize: async () => decision, onDenied });
    const request = new Request('https://localhost/catalog');
    await expect(protect('catalog.write', handler)(request)).resolves.toBe(response);
    expect(handler).not.toHaveBeenCalled();
    expect(onDenied).toHaveBeenCalledExactlyOnceWith({ routeId: 'catalog.write', args: [request] });
  });

  it('keeps policy errors on the error path', async () => {
    const error = new Error('session lookup failed');
    const authorize = vi.fn().mockRejectedValue(error);
    const onDenied = vi.fn();
    const handler = vi.fn();
    const protect = createResolvedRouteGuard({ authorize, onDenied });
    await expect(protect('catalog.write', handler)()).rejects.toBe(error);
    expect(onDenied).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('wraps non-Error policy and denial failures in Error objects', async () => {
    const handler = vi.fn();
    const failedPolicy = createResolvedRouteGuard({ authorize: () => { throw 'route'; }, onDenied: vi.fn() });
    const onDenied = vi.fn().mockRejectedValue('router');
    const failedDenial = createResolvedRouteGuard({ authorize: () => false, onDenied });
    await expect(failedPolicy('catalog.read', handler)()).rejects.toMatchObject({ name: 'Error', cause: 'route' });
    await expect(failedDenial('catalog.read', handler)()).rejects.toMatchObject({ name: 'Error', cause: 'router' });
    expect(onDenied).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
  });

  it('lets the host handle errors from the authorized handler', async () => {
    const error = new Error('handler failed');
    const onDenied = vi.fn();
    const protect = createResolvedRouteGuard({ authorize: () => true, onDenied });
    await expect(protect('catalog.read', () => { throw error; })()).rejects.toBe(error);
    expect(onDenied).not.toHaveBeenCalled();
  });

  it('validates the policy and route binding at registration', () => {
    expect(() => createResolvedRouteGuard({ authorize: vi.fn() })).toThrow(/onDenied/);
    const protect = createResolvedRouteGuard({ authorize: () => true, onDenied: vi.fn() });
    expect(() => protect('  ', vi.fn())).toThrow(/routeId/);
    expect(() => protect('catalog.read', null)).toThrow(/handler/);
  });
});
