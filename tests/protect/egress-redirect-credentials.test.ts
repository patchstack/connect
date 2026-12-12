import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { createProtection } from '../../src/protect/runtime.js';

const policy = {
  egress: true,
  mode: 'block' as const,
  screenDns: false,
  allowHosts: ['127.0.0.1'],
  reportDetections: false,
  reportFirewallLog: false,
};
const headers = {
  Authorization: 'fixture-only',
  Cookie: 'preview=fixture',
  'Proxy-Authorization': 'fixture-only',
  'X-Service-Key': 'fixture-only',
  'X-Workspace-Key': 'fixture-only',
  'Accept-Language': 'en',
};

function credentials(received: Headers) {
  return ['authorization', 'cookie', 'proxy-authorization', 'x-service-key', 'x-workspace-key']
    .filter(name => received.has(name));
}

it('keeps same-origin credentials and strips them across ports in a real redirect chain', async () => {
  const calls: Array<{ label: string; credentials: string[]; language: string | null }> = [];
  function record(label: string, received: Record<string, string | string[] | undefined>) {
    const incoming = new Headers();
    for (const [name, value] of Object.entries(received)) {
      if (typeof value === 'string') incoming.set(name, value);
    }
    calls.push({ label, credentials: credentials(incoming), language: incoming.get('accept-language') });
  }
  const primary = createServer((req, res) => {
    record(String(req.url), req.headers);
    if (req.url === '/start') res.writeHead(302, { location: '/same' }).end();
    else if (req.url === '/same') res.writeHead(302, { location: otherOrigin + '/cross' }).end();
    else res.end('done');
  });
  const alternate = createServer((req, res) => {
    record(String(req.url), req.headers);
    res.writeHead(302, { location: origin + '/return' }).end();
  });
  const protection = await createProtection({ ...policy, redirectSensitiveHeaders: ['X-Service-Key', 'x-workspace-key'] });
  let origin = '';
  let otherOrigin = '';
  try {
    primary.listen(0, '127.0.0.1');
    alternate.listen(0, '127.0.0.1');
    await Promise.all([once(primary, 'listening'), once(alternate, 'listening')]);
    origin = `http://127.0.0.1:${(primary.address() as AddressInfo).port}`;
    otherOrigin = `http://127.0.0.1:${(alternate.address() as AddressInfo).port}`;
    const initialHeaders = new Headers(headers);
    const result = await fetch(origin + '/start', { headers: initialHeaders });
    expect(result.redirected).toBe(true);
    expect(await result.text()).toBe('done');
    const all = credentials(new Headers(headers));
    expect(credentials(initialHeaders)).toEqual(all);
    expect(calls).toEqual([
      { label: '/start', credentials: all, language: 'en' },
      { label: '/same', credentials: all, language: 'en' },
      { label: '/cross', credentials: [], language: 'en' },
      { label: '/return', credentials: [], language: 'en' },
    ]);
  } finally {
    await protection.stop();
    await Promise.all([primary, alternate].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
});

it('combines active policies and keeps the initial policy alive across a scheme change', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[][] = [];
  let stopFirst: (() => void) | undefined;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push(credentials(request.headers));
    if (request.url === 'https://service.example/start') {
      stopFirst?.();
      return new Response(null, { status: 302, headers: { location: 'http://service.example/end' } });
    }
    return new Response('done');
  };
  let first: Awaited<ReturnType<typeof createProtection>> | undefined;
  let second: Awaited<ReturnType<typeof createProtection>> | undefined;
  try {
    first = await createProtection({ ...policy, redirectSensitiveHeaders: ['X-Service-Key'] });
    stopFirst = first.uninstallEgress;
    second = await createProtection({ ...policy, redirectSensitiveHeaders: ['X-Workspace-Key'] });
    const result = await fetch('https://service.example/start', { headers });
    expect(await result.text()).toBe('done');
    expect(calls).toEqual([credentials(new Headers(headers)), []]);
  } finally {
    await first?.stop();
    await second?.stop();
    globalThis.fetch = originalFetch;
  }
});

it('rejects invalid credential-header configuration before installing an egress guard', async () => {
  const original = globalThis.fetch;
  await expect(createProtection({ ...policy, redirectSensitiveHeaders: ['x-invalid\n'] }))
    .rejects.toThrow('redirectSensitiveHeaders must contain only HTTP header names');
  expect(globalThis.fetch).toBe(original);
});
