import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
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

type Received = { url: string; method: string; credentials: string[]; body: string };

// Two loopback origins: `/start` on the first redirects with `status` to `/end` on the second.
async function crossOriginRedirect(status: number, send: (origin: string) => Promise<Response>) {
  const received: Received[] = [];
  const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const incoming = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') incoming.set(name, value);
      }
      received.push({
        url: String(req.url),
        method: String(req.method),
        credentials: credentials(incoming),
        body: Buffer.concat(chunks).toString(),
      });
      if (req.url === '/start') res.writeHead(status, { location: otherOrigin + '/end' }).end();
      else res.end('done');
    });
  };
  const primary = createServer(handler);
  const alternate = createServer(handler);
  const protection = await createProtection({ ...policy, redirectSensitiveHeaders: ['X-Service-Key', 'X-Workspace-Key'] });
  let otherOrigin = '';
  try {
    primary.listen(0, '127.0.0.1');
    alternate.listen(0, '127.0.0.1');
    await Promise.all([once(primary, 'listening'), once(alternate, 'listening')]);
    const origin = `http://127.0.0.1:${(primary.address() as AddressInfo).port}`;
    otherOrigin = `http://127.0.0.1:${(alternate.address() as AddressInfo).port}`;
    const result = await send(origin);
    expect(await result.text()).toBe('done');
    expect(result.redirected).toBe(true);
    return received;
  } finally {
    await protection.stop();
    await Promise.all([primary, alternate].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
}

const all = () => credentials(new Headers(headers));

it.each([307, 308])('resends the body on a cross-origin %i without its credentials', async (status) => {
  const received = await crossOriginRedirect(status, origin =>
    fetch(origin + '/start', { method: 'POST', headers, body: 'payload=1' }));
  expect(received).toEqual([
    { url: '/start', method: 'POST', credentials: all(), body: 'payload=1' },
    { url: '/end', method: 'POST', credentials: [], body: 'payload=1' },
  ]);
});

it('follows a cross-origin 303 as a bodyless GET without its credentials', async () => {
  const received = await crossOriginRedirect(303, origin =>
    fetch(origin + '/start', { method: 'POST', headers, body: 'payload=1' }));
  expect(received).toEqual([
    { url: '/start', method: 'POST', credentials: all(), body: 'payload=1' },
    { url: '/end', method: 'GET', credentials: [], body: '' },
  ]);
});

it('replays the stream body of a caller Request across origins without its credentials', async () => {
  const received = await crossOriginRedirect(307, origin => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-one,'));
        controller.enqueue(new TextEncoder().encode('chunk-two'));
        controller.close();
      },
    });
    const request = new Request(origin + '/start', {
      method: 'PUT',
      headers,
      body: stream,
      duplex: 'half',
    } as RequestInit);
    return fetch(request);
  });
  expect(received).toEqual([
    { url: '/start', method: 'PUT', credentials: all(), body: 'chunk-one,chunk-two' },
    { url: '/end', method: 'PUT', credentials: [], body: 'chunk-one,chunk-two' },
  ]);
});

it('drops a caller-set Host on a cross-origin hop and keeps it on a same-origin hop', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: Array<string | null> = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    hosts.push(request.headers.get('host'));
    if (request.url === 'https://service.example/start') {
      return new Response(null, { status: 302, headers: { location: 'https://service.example/same' } });
    }
    if (request.url === 'https://service.example/same') {
      return new Response(null, { status: 302, headers: { location: 'https://other.example/end' } });
    }
    return new Response('done');
  };
  let protection: Awaited<ReturnType<typeof createProtection>> | undefined;
  try {
    protection = await createProtection(policy);
    const result = await fetch('https://service.example/start', { headers: { Host: 'fixture.example' } });
    expect(await result.text()).toBe('done');
    expect(hosts).toEqual(['fixture.example', 'fixture.example', null]);
  } finally {
    await protection?.stop();
    globalThis.fetch = originalFetch;
  }
});

it('warns once when an earlier copy installed the Fetch guard without configurable credential headers', async () => {
  const originalFetch = globalThis.fetch;
  const earlier = Object.assign(async () => new Response('done'), { __patchstackGuarded: true });
  globalThis.fetch = earlier as typeof fetch;
  const warnings: string[] = [];
  let protection: Awaited<ReturnType<typeof createProtection>> | undefined;
  try {
    protection = await createProtection({
      ...policy,
      redirectSensitiveHeaders: ['X-Service-Key'],
      onError: (error: Error) => { warnings.push(error.message); },
    });
    expect(globalThis.fetch).toBe(earlier);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(warnings.filter(message => message.includes('redirectSensitiveHeaders is not applied'))).toHaveLength(1);
  } finally {
    await protection?.stop();
    globalThis.fetch = originalFetch;
  }
});

it('does not warn about an earlier copy when no extra credential headers are configured', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => new Response('done'), { __patchstackGuarded: true }) as typeof fetch;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let protection: Awaited<ReturnType<typeof createProtection>> | undefined;
  try {
    protection = await createProtection(policy);
    expect(warn.mock.calls.flat().join('\n')).not.toContain('redirectSensitiveHeaders');
  } finally {
    warn.mockRestore();
    await protection?.stop();
    globalThis.fetch = originalFetch;
  }
});

it('warns that redirectSensitiveHeaders has no effect without egress', async () => {
  const original = globalThis.fetch;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let protection: Awaited<ReturnType<typeof createProtection>> | undefined;
  try {
    protection = await createProtection({ ...policy, egress: false, redirectSensitiveHeaders: ['X-Service-Key'] });
    const messages = warn.mock.calls.map(call => String(call[0]));
    expect(messages.filter(message => message.includes('egress is not enabled'))).toHaveLength(1);
    expect(globalThis.fetch).toBe(original);
  } finally {
    warn.mockRestore();
    await protection?.stop();
  }
});
