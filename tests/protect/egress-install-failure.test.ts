import { expect, it, vi } from 'vitest';

// An outbound guard that cannot be installed leaves the protection's request screen in place: a
// protection that failed to be created would leave the guard templates passing requests unscreened.
vi.mock('../../src/protect/egress.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/protect/egress.js')>()),
  installEgressGuard: async () => {
    throw new Error('outbound guard broke');
  },
}));

it('a protection whose outbound guard fails to install is still created and screens requests', async () => {
  const { createProtection } = await import('../../src/protect/runtime.js');
  const errors: string[] = [];
  const protection: any = await createProtection({
    egress: true,
    mode: 'block',
    cache: false,
    reportDetections: false,
    rules: { firewall: [{ id: 'traversal', rule_v2: [{ parameter: 'get.file', match: { type: 'contains', value: '../' } }] }] },
    onError: (error: unknown) => errors.push(String((error as Error)?.message ?? error)),
  });
  try {
    const handler = protection.fetch(() => new Response('ok'));
    expect((await handler(new Request('http://app.test/?file=../../etc/passwd'))).status).toBe(403);
    expect((await handler(new Request('http://app.test/?file=a'))).status).toBe(200);
    expect(errors.some((m) => m.includes('outbound guard broke'))).toBe(true);
  } finally {
    await protection.stop();
  }
});
