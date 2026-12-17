import http, { type IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import { createConnection, type AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { installEgressGuard } from '../../src/protect/egress.js';

const policy = { shouldBlock: () => false, dnsScreen: false };

it('scopes Fetch credentials on the initial request, redirects, and caller-managed requests', async () => {
  const calls: Array<{ url: string; token: string | null; label: string | null }> = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, token: request.headers.get('x-token'), label: request.headers.get('x-label') });
    if (request.url === 'https://service.test/start') {
      return new Response(null, { status: 302, headers: { Location: 'https://service.test:8443/next' } });
    }
    return new Response('ok');
  });
  const release = await installEgressGuard({ ...policy, egressCredentialOrigins: { 'X-Token': ['https://service.test'] } });
  try {
    const headers = new Headers({ 'x-token': 'synthetic', 'x-label': 'test' });
    await globalThis.fetch('https://service.test/start', { headers });
    await globalThis.fetch(new Request('https://other.test/manual', { headers }), { redirect: 'manual' });
    await globalThis.fetch('https://service.test/host-override', { headers: { 'X-Token': 'synthetic', Host: 'other.test' } });
    expect(headers.get('x-token')).toBe('synthetic');
    expect(calls).toEqual([
      { url: 'https://service.test/start', token: 'synthetic', label: 'test' },
      { url: 'https://service.test:8443/next', token: null, label: 'test' },
      { url: 'https://other.test/manual', token: null, label: 'test' },
      { url: 'https://service.test/host-override', token: null, label: null },
    ]);
  } finally {
    release();
    fetch.mockRestore();
  }
});

it('scopes Node header options and headers added after creating a request', async () => {
  const calls: IncomingHttpHeaders[] = [];
  const server = http.createServer((request, response) => {
    calls.push(request.headers);
    response.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const release = await installEgressGuard({ ...policy, egressCredentialOrigins: {
    'X-Token': ['http://127.0.0.1:42'], 'x-label': [origin], Authorization: [],
  } });
  const raw = ['Host', new URL(origin).host, 'X-Token', 'synthetic', 'X-Label', 'array'];
  try {
    await finish(() => http.get(origin, { headers: raw }));
    await finish(() => {
      const request = new http.ClientRequest(origin, { auth: 'user:synthetic', headers: { 'X-Token': 'old' } });
      request.setHeader('X-Token', 'synthetic');
      request.appendHeader('Authorization', 'synthetic');
      request.setHeaders(new Headers({ 'X-Token': 'synthetic', 'X-Label': 'late' }));
      request.end();
      return request;
    });
    await finish(() => {
      const request = http.request(origin, { headers: { 'X-Label': 'no longer scoped' } });
      request.setHeader('Host', 'other.test');
      request.appendHeader('X-Label', 'also outside scope');
      request.end();
      return request;
    });
    await finish(() => {
      const request = http.request(origin, {
        createConnection: () => createConnection(Number(new URL(origin).port), '127.0.0.1'),
        headers: { 'X-Label': 'synthetic custom connection' },
      });
      request.setHeader('X-Label', 'synthetic late credential');
      request.end();
      return request;
    });
    const standardAgent = new http.Agent();
    const customAgent = new class extends http.Agent {}();
    try {
      await finish(() => http.get(origin, { agent: standardAgent, headers: { 'X-Label': 'standard agent' } }));
      await finish(() => http.get(origin, { agent: customAgent, headers: { 'X-Label': 'fixture credential' } }));
    } finally {
      standardAgent.destroy();
      customAgent.destroy();
    }
    expect(calls.map((entry) => [entry['x-token'], entry['x-label'], entry.authorization])).toEqual([
      [undefined, 'array', undefined], [undefined, 'late', undefined], [undefined, undefined, undefined],
      [undefined, undefined, undefined],
      [undefined, 'standard agent', undefined], [undefined, undefined, undefined],
    ]);
    expect(raw).toEqual(['Host', new URL(origin).host, 'X-Token', 'synthetic', 'X-Label', 'array']);
  } finally {
    release();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

async function finish(start: () => http.ClientRequest) {
  const [response] = await once(start(), 'response');
  response.resume();
  await once(response, 'end');
}

it('honours all active scopes and rejects an invalid origin before installing', async () => {
  for (const invalid of ['https://service.test/path', 'https://service.test/path/..', 'https://service.test?']) {
    await expect(installEgressGuard({ ...policy, egressCredentialOrigins: { 'X-Token': [invalid] } }))
      .rejects.toThrow('exact HTTP or HTTPS origins');
  }
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
    new Response(new Request(input, init).headers.get('x-token') ?? 'removed'));
  const first = await installEgressGuard({ ...policy, egressCredentialOrigins: { 'X-Token': ['https://service.test:443'] } });
  const second = await installEgressGuard({ ...policy, egressCredentialOrigins: { 'x-token': [] } });
  try {
    const headers = { 'x-token': 'synthetic' };
    expect(await (await globalThis.fetch('https://service.test', { headers })).text()).toBe('removed');
    second();
    expect(await (await globalThis.fetch('https://service.test', { headers })).text()).toBe('synthetic');
  } finally {
    second();
    first();
    fetch.mockRestore();
  }
});
