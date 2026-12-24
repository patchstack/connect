import { beforeEach, describe, expect, it, vi } from 'vitest';
import { postInputMap, postManifest } from '../src/client.js';
import { clearPulseToken, getPulseToken, pulseFetch } from '../src/pulse-token.js';
import type { Config } from '../src/types.js';

const config = {
  endpoint: 'https://api.patchstack.com/monitor/pulse/manifest',
  siteUuid: '11111111-1111-4111-8111-111111111111',
  apiKey: null,
  pulseAuth: 'the-secret-40-chars-long-ish-value-here-987',
  timeoutMs: 5_000,
  environment: 'production',
} as Config;

const payload = { packages: [] } as unknown as Parameters<typeof postManifest>[1];

/** Answers the token exchange with each entry in turn, then repeats the last. Records every URL asked. */
function server(...exchanges: Array<() => Response>) {
  const urls: string[] = [];
  let asked = 0;
  const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith('/token')) return exchanges[Math.min(asked++, exchanges.length - 1)]!();
    const authorised = (init?.headers as Record<string, string>).Authorization !== undefined;
    return new Response('{"stored":true}', { status: authorised ? 200 : 401 });
  });
  vi.stubGlobal('fetch', fetchImpl);
  return { urls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const issued = () => new Response('{"access_token":"tok","expires_in":3600}');
const busy = (retryAfter?: string) => () =>
  new Response('{}', { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } });
const answered = (status: number, body = '{}') => () => new Response(body, { status });

beforeEach(() => {
  clearPulseToken();
  vi.unstubAllGlobals();
});

describe('a token exchange that is rate limited', () => {
  it('says Patchstack is busy, and sends nothing without a token', async () => {
    const { urls } = server(busy('60'));

    const error = await postManifest(config, payload).then(() => null, (e: Error & { code?: string }) => e);

    expect(error?.code).toBe('RATE_LIMITED');
    expect(error?.message).toMatch(/busy.*in 60 seconds/);
    expect(error?.message).not.toMatch(/login|revoked|did not accept/);
    expect(urls).toEqual(['https://api.patchstack.com/monitor/pulse/token']);
  });

  it('waits out a short Retry-After once', async () => {
    const { urls, fetchImpl } = server(busy('0'), issued);

    const response = await pulseFetch(config, config.endpoint, {}, fetchImpl);

    expect(response.status).toBe(200);
    expect(urls).toHaveLength(3);
  });

  it.each([
    ['still limited', '0', 2],
    ['a long wait', '6', 1],
    ['no Retry-After', undefined, 1],
  ])('gives up with %s', async (_name, retryAfter, exchanges) => {
    const { urls, fetchImpl } = server(busy(retryAfter));

    await expect(pulseFetch(config, config.endpoint, {}, fetchImpl)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(urls).toHaveLength(exchanges);
  });

  it('says so for a map upload too', async () => {
    server(busy());

    const outcome = await postInputMap(config, { version: 3, endpoints: [] });

    expect(outcome).toMatchObject({ result: 'failed', message: expect.stringContaining('busy') });
  });
});

describe('other exchange failures', () => {
  it.each([
    ['a server error', answered(503)],
    ['a page in place of a token', answered(200, '<html></html>')],
  ])('reports %s as a server error, not a refused key', async (_name, exchange) => {
    const { urls } = server(exchange);

    await expect(postManifest(config, payload)).rejects.toMatchObject({ code: 'SERVER_ERROR' });
    expect(urls).toHaveLength(1);
  });

  it.each([
    ['NETWORK_ERROR', new TypeError('fetch failed')],
    ['NETWORK_TIMEOUT', new DOMException('timed out', 'TimeoutError')],
  ])('reports an unanswered exchange as %s', async (code, cause) => {
    const { urls } = server(() => {
      throw cause;
    });

    await expect(postManifest(config, payload)).rejects.toMatchObject({ code });
    expect(urls).toHaveLength(1);
  });

  it.each([401, 403])('still reports a %i from the exchange as a refused key', async (status) => {
    server(answered(status));

    await expect(postManifest(config, payload)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: expect.stringContaining('did not accept'),
    });
  });

  it('leaves getPulseToken returning null rather than throwing', async () => {
    const { fetchImpl } = server(busy('60'));

    await expect(getPulseToken(config, fetchImpl)).resolves.toBeNull();
  });
});
