import { afterEach, describe, expect, it, vi } from 'vitest';
import { postInputMap } from '../src/client.js';
import type { Config } from '../src/types.js';

const config = (environment: string): Config =>
  ({
    endpoint: 'https://api.test/monitor/pulse/manifest',
    siteUuid: '11111111-1111-4111-8111-111111111111',
    apiKey: null,
    pulseAuth: 'a-secret-40-chars-long-enough-for-this-1',
    timeoutMs: 5_000,
    environment,
  }) as Config;

afterEach(() => vi.unstubAllGlobals());

describe('map upload', () => {
  it('says which environment the map describes, outside the map itself', async () => {
    const fetchMock = vi.fn(async (url: unknown) =>
      new Response(String(url).endsWith('/token') ? '{"access_token":"tok"}' : '{"result":"stored","revision":1}'),
    );
    vi.stubGlobal('fetch', fetchMock);

    await postInputMap(config('sandbox'), { version: 3, endpoints: [] });

    const call = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).find(([url]) => String(url).includes('input-map'));
    const init = call![1];
    expect((init.headers as Record<string, string>)['X-Patchstack-Environment']).toBe('sandbox');
    expect(JSON.parse(String(init.body))).toEqual({ version: 3, endpoints: [] });
  });
});
