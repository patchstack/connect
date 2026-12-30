import { afterEach, expect, it, vi } from 'vitest';

// Some Workers presets resolve Connect's Node build against a `node:module` polyfill whose
// `syncBuiltinESMExports` throws ("not implemented"). The outbound guard still installs, and the
// protection screens from its first request.
vi.mock('node:module', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:module')>()),
  syncBuiltinESMExports: () => {
    throw new Error('module.syncBuiltinESMExports is not implemented yet');
  },
}));

const originalFetch = globalThis.fetch;
const active: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const protection of active.splice(0)) await protection.stop();
  globalThis.fetch = originalFetch;
});

it('a protection with the outbound guard is created and screens its first request where syncing builtin exports throws', async () => {
  const { createProtection } = await import('../../src/protect/runtime.js');
  const protection: any = await createProtection({
    egress: true,
    mode: 'block',
    screenDns: false,
    cache: false,
    reportDetections: false,
    rules: { firewall: [{ id: 'traversal', rule_v2: [{ parameter: 'get.file', match: { type: 'contains', value: '../' } }] }] },
  });
  active.push(protection);
  const handler = protection.fetch(() => new Response('ok'));
  expect((await handler(new Request('http://app.test/?file=../../etc/passwd'))).status).toBe(403);
  expect((await handler(new Request('http://app.test/?file=a'))).status).toBe(200);
  const http: any = await import('node:http');
  expect((http.default ?? http).request.__patchstackGuarded ?? (http.default ?? http).__patchstackGuarded).toBeTruthy();
});
