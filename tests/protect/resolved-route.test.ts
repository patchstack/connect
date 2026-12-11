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

  it('preserves declared arity and the receiver of a four-argument handler', async () => {
    const authorize = vi.fn(() => true);
    const protectRoute = createResolvedRouteGuard({ authorize, onDenied: () => undefined });
    const receiver = { label: 'catalog' };
    function handler(this: typeof receiver, first: number, second: number, third: number, fourth: number) {
      return `${this.label}:${first + second + third + fourth}`;
    }
    const wrapped = protectRoute('catalog.list', handler);
    expect(wrapped.length).toBe(4);
    await expect(wrapped.call(receiver, 1, 2, 3, 4)).resolves.toBe('catalog:10');
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ routeId: 'catalog.list', args: [1, 2, 3, 4] });
  });

  it('runs authorization again on every invocation', async () => {
    const decisions = [true, false];
    const handler = vi.fn(() => 'ran');
    const onDenied = vi.fn(() => 'denied');
    const wrapped = createResolvedRouteGuard({ authorize: () => decisions.shift(), onDenied })('documents.read', handler);
    await expect(wrapped()).resolves.toBe('ran');
    await expect(wrapped()).resolves.toBe('denied');
    expect(handler).toHaveBeenCalledOnce();
  });

  it('hands a failing authorization to next through the documented Express 4 adapter', async () => {
    const protectRoute = createResolvedRouteGuard({
      authorize: () => { JSON.parse('not a token'); return true; },
      onDenied: () => undefined,
    });
    const handler = vi.fn();
    const forExpress4 = (route: (...args: unknown[]) => Promise<unknown>) =>
      (req: unknown, res: unknown, next: (error?: unknown) => void) => route(req, res, next).catch(next);
    const next = vi.fn();
    // Express 4 ignores the returned promise, so the adapter must settle it itself.
    forExpress4(protectRoute('documents.create', handler))({}, {}, next);
    await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
    expect(next.mock.calls[0][0]).toBeInstanceOf(SyntaxError);
    expect(handler).not.toHaveBeenCalled();
  });
});
