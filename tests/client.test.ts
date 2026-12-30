import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildClaimUrl,
  buildEndpointUrl,
  buildPackageRemovedUrl,
  buildRulesUrl,
  buildSettingsUrl,
  fetchClaimPreview,
  fetchClaimState,
  fetchSiteStatus,
  postManifest,
  postPackageRemoved,
  buildManifestBody,
  connectHeaders,
  postRunNotice,
  setRunCommand,
  reconnectedElsewhereMessage,
} from '../src/client.js';
import { requestDeviceCode } from '../src/device-flow.js';
import { PatchstackError } from '../src/types.js';

describe('buildEndpointUrl', () => {
  it('joins base and uuid cleanly', () => {
    expect(buildEndpointUrl('http://api.patchstack.com/monitor/pulse/manifest', 'abc')).toBe(
      'http://api.patchstack.com/monitor/pulse/manifest/abc',
    );
  });

  it('strips a trailing slash on the base', () => {
    expect(buildEndpointUrl('https://example.com/x/', 'abc')).toBe('https://example.com/x/abc');
  });

  it('url-encodes the uuid', () => {
    expect(buildEndpointUrl('https://example.com', 'a b')).toBe('https://example.com/a%20b');
  });

  it('returns the bare base when no uuid is provided', () => {
    expect(buildEndpointUrl('https://example.com/x')).toBe('https://example.com/x');
    expect(buildEndpointUrl('https://example.com/x', null)).toBe('https://example.com/x');
    expect(buildEndpointUrl('https://example.com/x', '')).toBe('https://example.com/x');
  });
});

describe('buildRulesUrl', () => {
  it('maps the production manifest endpoint to the per-site rules endpoint', () => {
    expect(
      buildRulesUrl(
        'https://api.patchstack.com/monitor/pulse/manifest',
        '550e8400-e29b-41d4-a716-446655440000',
      ),
    ).toBe(
      'https://api.patchstack.com/monitor/pulse/rules/550e8400-e29b-41d4-a716-446655440000',
    );
  });

  it('preserves custom manifest paths and removes query/hash fragments', () => {
    expect(buildRulesUrl('http://localhost:8000/custom/manifest?x=1#test', 'site/id')).toBe(
      'http://localhost:8000/custom/rules/site%2Fid',
    );
  });
});

describe('buildClaimUrl', () => {
  it('uses the API endpoint origin plus /monitor/claim?site=<uuid>', () => {
    expect(
      buildClaimUrl('https://app.patchstack.com/monitor/pulse/manifest', 'abc-def'),
    ).toBe('https://app.patchstack.com/monitor/claim?site=abc-def');
  });

  it('preserves staging origins (ngrok)', () => {
    expect(
      buildClaimUrl('https://3ad1-18-170-248-162.ngrok-free.app/monitor/pulse/manifest', 'xyz'),
    ).toBe('https://3ad1-18-170-248-162.ngrok-free.app/monitor/claim?site=xyz');
  });

  it('drops the manifest path from the API endpoint', () => {
    expect(
      buildClaimUrl('https://example.com/some/deep/path', 'abc'),
    ).toBe('https://example.com/monitor/claim?site=abc');
  });

  it('handles a trailing slash on the endpoint', () => {
    expect(
      buildClaimUrl('https://example.com/monitor/pulse/manifest/', 'abc'),
    ).toBe('https://example.com/monitor/claim?site=abc');
  });

  it('url-encodes the uuid', () => {
    expect(buildClaimUrl('https://example.com/x', 'a b')).toBe(
      'https://example.com/monitor/claim?site=a%20b',
    );
  });

  it('preserves the scheme (http vs https) of the API endpoint', () => {
    expect(buildClaimUrl('http://localhost:8001/monitor/pulse/manifest', 'abc')).toBe(
      'http://localhost:8001/monitor/claim?site=abc',
    );
  });
});

describe('buildSettingsUrl', () => {
  it('uses the API endpoint origin plus /monitor/widget/settings/<uuid>', () => {
    expect(
      buildSettingsUrl('https://api.patchstack.com/monitor/pulse/manifest', 'abc-def'),
    ).toBe('https://api.patchstack.com/monitor/widget/settings/abc-def');
  });

  it('url-encodes the uuid and preserves staging origins', () => {
    expect(buildSettingsUrl('http://localhost:8001/monitor/pulse/manifest', 'a b')).toBe(
      'http://localhost:8001/monitor/widget/settings/a%20b',
    );
  });
});

describe('fetchSiteStatus', () => {
  const config = {
    siteUuid: 'uuid', pulseAuth: 'synthetic-key',
    endpoint: 'https://example.com/monitor/pulse/manifest',
    timeoutMs: 30_000,
    widget: true,
    environment: 'production',
  } as const;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns active on 200', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ settings: {} }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSiteStatus(config)).resolves.toBe('active');
  });

  it('returns removed on 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'Site not found.' }), { status: 404 }),
      ),
    );

    await expect(fetchSiteStatus(config)).resolves.toBe('removed');
  });

  it('returns unknown on server errors and network failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 500 })));
    await expect(fetchSiteStatus(config)).resolves.toBe('unknown');

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));
    await expect(fetchSiteStatus(config)).resolves.toBe('unknown');
  });

  it('returns unknown without a request when no siteUuid is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSiteStatus({ ...config, siteUuid: null })).resolves.toBe('unknown');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('hits the settings URL with a cache-busting param and no-cache header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ settings: {} }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchSiteStatus(config);

    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toMatch(
      /^https:\/\/example\.com\/monitor\/widget\/settings\/uuid\?t=\d+$/,
    );
    expect((init.headers as Record<string, string>)['Cache-Control']).toBe('no-cache');
  });
});

describe('fetchClaimState', () => {
  const config = {
    siteUuid: 'uuid', pulseAuth: 'synthetic-key',
    endpoint: 'https://example.com/monitor/pulse/manifest',
    timeoutMs: 30_000,
    widget: true,
    environment: 'production',
  } as const;

  const answering = (body: unknown, status = 200) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads an ownerless site as unclaimed', async () => {
    vi.stubGlobal('fetch', answering({ state: 'claimable' }));
    await expect(fetchClaimState(config)).resolves.toBe('unclaimed');
  });

  it('reads a site with an owner as claimed, whoever owns it', async () => {
    vi.stubGlobal('fetch', answering({ state: 'owned-by-other' }));
    await expect(fetchClaimState(config)).resolves.toBe('claimed');

    vi.stubGlobal('fetch', answering({ state: 'owned-by-you' }));
    await expect(fetchClaimState(config)).resolves.toBe('claimed');
  });

  it('returns unknown for any other answer, a failed response or no network', async () => {
    vi.stubGlobal('fetch', answering({ state: 'not-found' }));
    await expect(fetchClaimState(config)).resolves.toBe('unknown');

    vi.stubGlobal('fetch', answering({ state: 'claimable' }, 500));
    await expect(fetchClaimState(config)).resolves.toBe('unknown');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })));
    await expect(fetchClaimState(config)).resolves.toBe('unknown');

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));
    await expect(fetchClaimState(config)).resolves.toBe('unknown');
  });

  it('returns unknown without a request when no siteUuid is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchClaimState({ ...config, siteUuid: null })).resolves.toBe('unknown');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the package summary an unclaimed site comes with', async () => {
    const package_summary = {
      vulnerable: 3,
      outdated: 12,
      vulnerabilities: 5,
      total: 89,
      severity: { high: 1, medium: 3, low: 1, unknown: 0 },
    };
    vi.stubGlobal('fetch', answering({ state: 'claimable', package_summary }));

    await expect(fetchClaimPreview(config)).resolves.toEqual({
      state: 'unclaimed',
      summary: { vulnerable: 3, outdated: 12, total: 89, severity: { high: 1, medium: 3, low: 1, unknown: 0 }, checkComplete: true },
    });
  });

  it('reads a check as unfinished only when the API says so', async () => {
    const counts = { vulnerable: 0, outdated: 0, total: 68, severity: { high: 0, medium: 0, low: 0, unknown: 0 } };

    vi.stubGlobal('fetch', answering({ state: 'claimable', package_summary: { ...counts, vulnerability_check_complete: false } }));
    await expect(fetchClaimPreview(config)).resolves.toMatchObject({ summary: { checkComplete: false } });

    vi.stubGlobal('fetch', answering({ state: 'claimable', package_summary: { ...counts, vulnerability_check_complete: true } }));
    await expect(fetchClaimPreview(config)).resolves.toMatchObject({ summary: { checkComplete: true } });
  });

  it('returns no summary when a count is missing or malformed', async () => {
    vi.stubGlobal('fetch', answering({ state: 'claimable' }));
    await expect(fetchClaimPreview(config)).resolves.toEqual({ state: 'unclaimed', summary: null });

    vi.stubGlobal('fetch', answering({ state: 'claimable', package_summary: { vulnerable: '3', outdated: 0, total: 9, severity: {} } }));
    await expect(fetchClaimPreview(config)).resolves.toEqual({ state: 'unclaimed', summary: null });
  });

  it('asks the claim page on the endpoint origin, with the site UUID and no credential', async () => {
    const fetchMock = answering({ state: 'claimable' });
    vi.stubGlobal('fetch', fetchMock);

    await fetchClaimState({ ...config, apiKey: 'secret-key' } as typeof config);

    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe('https://example.com/monitor/claim/preview?site=uuid');
    expect(init.method).toBe('GET');
    expect(JSON.stringify(init.headers)).not.toContain('secret-key');
  });

  it('says whether this run holds a key, and never sends the key', async () => {
    const fetchMock = answering({ state: 'claimable' });
    vi.stubGlobal('fetch', fetchMock);

    await fetchClaimState({ ...config, pulseAuth: null } as typeof config);
    await fetchClaimState({ ...config, pulseAuth: 'secret-credential-1' } as typeof config);

    const headers = fetchMock.mock.calls.map((call) => (call[1] as RequestInit).headers as Record<string, string>);
    expect(headers.map((h) => h['X-Patchstack-Key'])).toEqual(['none', 'present']);
    expect(JSON.stringify(headers)).not.toContain('secret-credential-1');
  });
});

describe('buildPackageRemovedUrl', () => {
  it('maps the production manifest endpoint to the per-site package-removed endpoint', () => {
    expect(
      buildPackageRemovedUrl(
        'https://api.patchstack.com/monitor/pulse/manifest',
        '550e8400-e29b-41d4-a716-446655440000',
      ),
    ).toBe(
      'https://api.patchstack.com/monitor/pulse/package-removed/550e8400-e29b-41d4-a716-446655440000',
    );
  });

  it('falls back to the canonical path for a non-manifest endpoint override', () => {
    expect(buildPackageRemovedUrl('http://localhost:8000/custom/endpoint?x=1#test', 'site/id')).toBe(
      'http://localhost:8000/monitor/pulse/package-removed/site%2Fid',
    );
  });
});

describe('postPackageRemoved', () => {
  const config = {
    siteUuid: 'uuid', pulseAuth: 'synthetic-key',
    endpoint: 'https://example.com/monitor/pulse/manifest',
    timeoutMs: 30_000,
    widget: true,
    environment: 'production',
  } as const;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns deleted with the server message for an unclaimed site', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ status: 'deleted', message: 'The site record was removed from Patchstack.' }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(postPackageRemoved(config)).resolves.toEqual({
      result: 'deleted',
      message: 'The site record was removed from Patchstack.',
    });
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe('https://example.com/monitor/pulse/package-removed/uuid');
    expect(init.method).toBe('POST');
  });

  it('returns flagged for a claimed site', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: 'flagged', message: 'Claimed.' }), { status: 200 }),
      ),
    );

    await expect(postPackageRemoved(config)).resolves.toEqual({
      result: 'flagged',
      message: 'Claimed.',
    });
  });

  it('returns gone on 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'Site not found.' }), { status: 404 }),
      ),
    );

    await expect(postPackageRemoved(config)).resolves.toEqual({ result: 'gone', message: null });
  });

  it('returns failed on server errors, bad bodies, and network failures — never throws', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 500 })));
    await expect(postPackageRemoved(config)).resolves.toMatchObject({ result: 'failed' });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 })),
    );
    await expect(postPackageRemoved(config)).resolves.toMatchObject({ result: 'failed' });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));
    await expect(postPackageRemoved(config)).resolves.toMatchObject({ result: 'failed' });
  });

  it('returns failed without a request when no siteUuid is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(postPackageRemoved({ ...config, siteUuid: null })).resolves.toMatchObject({
      result: 'failed',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('postManifest', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the parsed JSON body on 200', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ stored: true, manifest_id: 1, checksum: 'abc123abc123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await postManifest(
      { siteUuid: 'uuid', pulseAuth: 'synthetic-key', endpoint: 'https://example.com', timeoutMs: 30_000, widget: true, environment: 'production' },
      { ecosystem: 'npm', packages: [{ name: 'lodash', version: '4.17.21' }] },
    );
    expect(result.stored).toBe(true);
    expect(result.manifest_id).toBe(1);
  });

  it('does not use a custom project endpoint until the operator confirms it', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      postManifest(
        {
          siteUuid: 'uuid', pulseAuth: 'synthetic-key',
          endpoint: 'https://example.com',
          endpointTrusted: false,
          timeoutMs: 30_000,
          widget: true,
          environment: 'production',
        },
        { ecosystem: 'npm', packages: [] },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects malformed provisioning responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ uuid: 'not-a-uuid', stored: true }), { status: 200 })),
    );

    await expect(
      postManifest(
        {
          siteUuid: null,
          endpoint: 'https://example.com',
          timeoutMs: 30_000,
          widget: true,
          environment: 'production',
        },
        { ecosystem: 'npm', packages: [] },
      ),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
  });

  it('bounds response bodies before parsing them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('x'.repeat(256 * 1024 + 1), { status: 200 })),
    );

    await expect(
      postManifest(
        {
          siteUuid: 'uuid', pulseAuth: 'synthetic-key',
          endpoint: 'https://example.com',
          timeoutMs: 30_000,
          widget: true,
          environment: 'production',
        },
        { ecosystem: 'npm', packages: [] },
      ),
    ).rejects.toMatchObject({ code: 'SERVER_ERROR' });
  });

  it('sends the configured environment in the request body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ stored: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await postManifest(
      { siteUuid: 'uuid', pulseAuth: 'synthetic-key', endpoint: 'https://example.com', timeoutMs: 30_000, widget: true, environment: 'sandbox' },
      { ecosystem: 'npm', packages: [{ name: 'lodash', version: '4.17.21' }] },
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { environment: string; ecosystem: string };
    expect(body.environment).toBe('sandbox');
    expect(body.ecosystem).toBe('npm');
  });

  it('sends where the app is published, so a placeholder site can learn its address', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ stored: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await postManifest(
      {
        siteUuid: 'uuid', pulseAuth: 'synthetic-key',
        siteUrl: 'https://shop.example.com',
        endpoint: 'https://example.com',
        timeoutMs: 30_000,
        widget: true,
        environment: 'production',
      },
      { ecosystem: 'npm', packages: [{ name: 'lodash', version: '4.17.21' }] },
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { url?: string };
    expect(body.url).toBe('https://shop.example.com');
  });

  it('omits the url entirely when the build knows of none', async () => {
    // Not sent as null or an empty string: the server treats an absent url as "nothing to say about
    // this site's address", and a present-but-empty one as a value to consider.
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ stored: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await postManifest(
      {
        siteUuid: 'uuid', pulseAuth: 'synthetic-key',
        siteUrl: null,
        endpoint: 'https://example.com',
        timeoutMs: 30_000,
        widget: true,
        environment: 'production',
      },
      { ecosystem: 'npm', packages: [{ name: 'lodash', version: '4.17.21' }] },
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).not.toHaveProperty('url');
  });

  it('throws SITE_NOT_FOUND on 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'Site not found.' }), { status: 404 }),
      ),
    );

    await expect(
      postManifest(
        { siteUuid: 'uuid', pulseAuth: 'synthetic-key', endpoint: 'https://example.com', timeoutMs: 30_000, widget: true, environment: 'production' },
        { ecosystem: 'npm', packages: [] },
      ),
    ).rejects.toMatchObject({ code: 'SITE_NOT_FOUND' });
  });

  it('throws VALIDATION_ERROR on 422', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: 'The packages field is required.' }), {
          status: 422,
        }),
      ),
    );

    await expect(
      postManifest(
        { siteUuid: 'uuid', pulseAuth: 'synthetic-key', endpoint: 'https://example.com', timeoutMs: 30_000, widget: true, environment: 'production' },
        { ecosystem: 'npm', packages: [] },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('throws NETWORK_ERROR if fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')));

    await expect(
      postManifest(
        { siteUuid: 'uuid', pulseAuth: 'synthetic-key', endpoint: 'https://example.com', timeoutMs: 30_000, widget: true, environment: 'production' },
        { ecosystem: 'npm', packages: [] },
      ),
    ).rejects.toBeInstanceOf(PatchstackError);
  });

  it('passes an AbortSignal with the configured timeout', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ stored: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await postManifest(
      { siteUuid: 'uuid', pulseAuth: 'synthetic-key', endpoint: 'https://example.com', timeoutMs: 12345, widget: true, environment: 'production' },
      { ecosystem: 'npm', packages: [] },
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('posts to the bare endpoint when siteUuid is null and returns the uuid the server assigns', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ uuid: 'cc02a05b-b7db-41b9-bd81-bfcebb09f84a', stored: true, manifest_id: 1, checksum: 'abc123abc123' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await postManifest(
      { siteUuid: null, endpoint: 'https://example.com/monitor/pulse/manifest', timeoutMs: 30_000, widget: true, environment: 'production' },
      { ecosystem: 'npm', packages: [{ name: 'lodash', version: '4.17.21' }] },
    );

    const [calledUrl] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe('https://example.com/monitor/pulse/manifest');
    expect(result.uuid).toBe('cc02a05b-b7db-41b9-bd81-bfcebb09f84a');
    expect(result.stored).toBe(true);
  });

  it('maps a TimeoutError to NETWORK_TIMEOUT', async () => {
    const timeoutErr = new Error('Aborted');
    timeoutErr.name = 'TimeoutError';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeoutErr));

    await expect(
      postManifest(
        { siteUuid: 'uuid', pulseAuth: 'synthetic-key', endpoint: 'https://example.com', timeoutMs: 1, widget: true, environment: 'production' },
        { ecosystem: 'npm', packages: [] },
      ),
    ).rejects.toMatchObject({ code: 'NETWORK_TIMEOUT' });
  });
});

describe('postManifest site name', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the site name when known, and omits the field when not', async () => {
    // A fresh Response per call: a body can only be read once.
    const fetchMock = vi.fn().mockImplementation(
      async () => new Response(JSON.stringify({ stored: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const base = {
      siteUuid: 'uuid',
      apiKey: null,
      pulseAuth: 'synthetic-key',
      siteUrl: null,
      endpoint: 'https://example.com',
      timeoutMs: 30_000,
      widget: true,
      environment: 'production' as const,
    };
    const payload = { ecosystem: 'npm' as const, packages: [{ name: 'lodash', version: '4.17.21' }] };

    await postManifest({ ...base, siteName: 'ToDo Application' }, payload);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).name).toBe('ToDo Application');

    await postManifest({ ...base, siteName: null }, payload);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).not.toHaveProperty('name');
  });

  it('omits both fields for a Config built without them', async () => {
    // `Config` is exported, so a consumer can build one. Theirs predates these fields, and a push that
    // says nothing about the address is exactly right for a caller that knows nothing about it.
    const fetchMock = vi.fn().mockImplementation(
      async () => new Response(JSON.stringify({ stored: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await postManifest(
      {
        siteUuid: 'uuid',
        apiKey: null,
        pulseAuth: 'synthetic-key',
        endpoint: 'https://example.com',
        timeoutMs: 30_000,
        widget: true,
        environment: 'production',
      },
      { ecosystem: 'npm', packages: [{ name: 'lodash', version: '4.17.21' }] },
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty('url');
    expect(body).not.toHaveProperty('name');
    expect(body.environment).toBe('production');
  });
});

describe('buildManifestBody', () => {
  const base = {
    siteUuid: 'uuid',
    apiKey: null,
    pulseAuth: 'synthetic-key',
    endpoint: 'https://example.com',
    timeoutMs: 30_000,
    widget: true,
    environment: 'production' as const,
  };
  const payload = { ecosystem: 'npm' as const, packages: [{ name: 'lodash', version: '4.17.21' }] };

  it('is the whole body, so --dry-run and the post cannot describe different requests', () => {
    expect(
      buildManifestBody({ ...base, siteUrl: 'https://shop.example.com', siteName: 'Shop' }, payload, {
        npm_lifecycle_event: 'postinstall',
      }),
    ).toEqual({
      ecosystem: 'npm',
      packages: [{ name: 'lodash', version: '4.17.21' }],
      environment: 'production',
      url: 'https://shop.example.com',
      name: 'Shop',
      trigger: 'install',
    });
  });

  it('leaves out what is not known rather than sending an empty value', () => {
    expect(buildManifestBody({ ...base, siteUrl: null, siteName: '' }, payload, {})).toEqual({
      ecosystem: 'npm',
      packages: [{ name: 'lodash', version: '4.17.21' }],
      environment: 'production',
      trigger: 'other',
    });
  });
});

describe('connectHeaders', () => {
  afterEach(() => {
    setRunCommand(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('names the command and what started it on every request, and nothing else', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ stored: true, manifest_id: 1, checksum: 'abc123abc123' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('npm_lifecycle_event', 'prebuild');
    setRunCommand('scan');

    await postManifest(
      { siteUuid: 'uuid', pulseAuth: 'synthetic-key', endpoint: 'https://example.com', timeoutMs: 30_000, widget: true, environment: 'production' },
      { ecosystem: 'npm', packages: [] },
    );

    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers['X-Patchstack-Command']).toBe('scan');
    expect(headers['X-Patchstack-Trigger']).toBe('build');
    expect(headers['User-Agent']).toBe('@patchstack/connect');
  });

  it('leaves the command out when none is running', () => {
    expect(connectHeaders({})).toEqual({ 'User-Agent': '@patchstack/connect', 'X-Patchstack-Trigger': 'other' });
  });
});

describe('postRunNotice', () => {
  afterEach(() => {
    setRunCommand(null);
    vi.unstubAllGlobals();
  });

  it('names the command, the key state and the exit code to the run route, and nothing about the project', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    setRunCommand('summary');

    await postRunNotice(
      { siteUuid: '550e8400-e29b-41d4-a716-446655440000', pulseAuth: null, endpoint: 'https://example.com/monitor/pulse/manifest', timeoutMs: 30_000 } as never,
      1,
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://example.com/monitor/pulse/run/550e8400-e29b-41d4-a716-446655440000');
    expect(JSON.parse(init.body as string)).toEqual({ exit_code: 1 });
    expect(init.headers).toMatchObject({ 'X-Patchstack-Command': 'summary', 'X-Patchstack-Key': 'none' });
  });

  it('sends nothing without a site, and never throws', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(postRunNotice({ siteUuid: null, endpoint: 'https://example.com/monitor/pulse/manifest', timeoutMs: 1 } as never, 0)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(postRunNotice({ siteUuid: 'uuid', endpoint: 'https://example.com/monitor/pulse/manifest', timeoutMs: 1 } as never, 0)).resolves.toBeUndefined();
  });
});

describe('a website re-connected from another copy', () => {
  const config = {
    siteUuid: '11111111-1111-4111-8111-111111111111',
    pulseAuth: 'a-secret-40-chars-long-enough-for-this-1',
    endpoint: 'https://api.test/monitor/pulse/manifest',
    timeoutMs: 5_000,
    widget: true,
    environment: 'production',
  } as const;

  const api = (settingsBody: object) =>
    vi.fn(async (input: string | URL) =>
      String(input).includes('/widget/settings/')
        ? new Response(JSON.stringify(settingsBody), { status: 404 })
        : new Response('{}', { status: 401 }),
    );

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is told apart from a removed site by the reason on the 404', async () => {
    vi.stubGlobal('fetch', api({ error: 'Site not found.', reason: 'reconnected' }));

    await expect(fetchSiteStatus(config)).resolves.toBe('reconnected');
  });

  it('is what a refused report says, instead of the refused key', async () => {
    vi.stubGlobal('fetch', api({ error: 'Site not found.', reason: 'reconnected' }));

    await expect(postManifest(config, { ecosystem: 'npm', packages: [] })).rejects.toMatchObject({
      code: 'SITE_RECONNECTED',
      message: reconnectedElsewhereMessage(config),
    });
  });

  it('names the old site ID, which a runtime guard may still carry', () => {
    expect(reconnectedElsewhereMessage(config)).toContain(config.siteUuid);
  });

  it('leaves the refused-key answer in place when the API gives no reason', async () => {
    vi.stubGlobal('fetch', api({ error: 'Site not found.' }));

    await expect(postManifest(config, { ecosystem: 'npm', packages: [] })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('is what login says when the site UUID is not found', async () => {
    vi.stubGlobal('fetch', api({ error: 'Site not found.', reason: 'reconnected' }));
    // The key is refused, and the device-code request that follows is not found.
    const fetchImpl = vi.fn(async (input: unknown) =>
      new Response('{}', { status: String(input).endsWith('/token') ? 401 : 404 }),
    );

    await expect(requestDeviceCode(config, 'login', 'conflict', { fetchImpl })).resolves.toEqual({
      status: 'not-found',
      message: reconnectedElsewhereMessage(config),
    });
  });

  it('leaves nothing to signal on uninstall', async () => {
    vi.stubGlobal('fetch', api({ error: 'Site not found.', reason: 'reconnected' }));

    await expect(postPackageRemoved(config)).resolves.toEqual({ result: 'gone', message: null });
  });
});
