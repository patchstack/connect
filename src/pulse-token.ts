import { PatchstackError, type Config } from './types.js';
import { isSafeOrigin } from './protect/safe-origin.js';
import { assertConnectableEndpoint, isHeaderValue } from './endpoint-policy.js';
import { readBoundedJson } from './bounded-response.js';
import { connectHeaders } from './report-context.js';

/**
 * Bearer tokens for the authenticated Patchstack for JavaScript endpoints (ADR-0018).
 *
 * Deliberately separate from the block-log token flow in
 * `src/protect/firewall-log.js`: that path talks to the auth/ Lambda's
 * /oauth/token and must keep working exactly as it does today.
 */

const TOKEN_SKEW_MS = 60_000;
/** The longest `Retry-After` worth sitting through. These requests run inside builds. */
const MAX_RETRY_WAIT_MS = 5_000;

/** Build the Patchstack for JavaScript token URL corresponding to a manifest endpoint override. */
export function buildTokenUrl(manifestEndpoint: string): string {
  const url = new URL(manifestEndpoint);
  const path = url.pathname.replace(/\/$/, '');
  url.pathname = path.endsWith('/manifest')
    ? `${path.slice(0, -'/manifest'.length)}/token`
    : '/monitor/pulse/token';
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** Split the WP-format `{secret}-{oauth.id}` credential on its last hyphen. */
export function parsePulseAuth(credential: string): { clientId: string; clientSecret: string } | null {
  const index = credential.lastIndexOf('-');
  if (index <= 0 || index === credential.length - 1) return null;

  const clientId = credential.slice(index + 1);
  if (!/^\d+$/.test(clientId)) return null;

  return { clientId, clientSecret: credential.slice(0, index) };
}

const cached = new Map<string, { token: string; expiresAt: number }>();
const inflight = new Map<string, { exchange: Promise<string | null>; startedAt: number }>();

function cacheKey(tokenUrl: string, credential: string): string {
  return `${tokenUrl}\n${credential}`;
}

/** Drops the cached token. Exported for tests and for 401 handling. */
export function clearPulseToken(config?: Config): void {
  if (!config || typeof config.pulseAuth !== 'string') {
    cached.clear();
    inflight.clear();
    return;
  }

  try {
    const key = cacheKey(buildTokenUrl(config.endpoint), config.pulseAuth);
    cached.delete(key);
    inflight.delete(key);
  } catch {
    // An invalid endpoint cannot have produced a cached entry.
  }
}

/**
 * Resolve a bearer token for `config.pulseAuth`, exchanging one if needed.
 *
 * Returns null whenever a token cannot be obtained, for whatever reason, and never throws.
 */
export async function getPulseToken(
  config: Config,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  return exchangeToken(config, fetchImpl).catch(() => null);
}

/** How long a 429 asks us to wait, or null when it does not say. */
function retryAfterMs(response: Response): number | null {
  const header = response.headers.get('Retry-After')?.trim();
  if (!header) return null;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

function rateLimited(waitMs: number | null): PatchstackError {
  const when = waitMs === null || waitMs === 0 ? 'in a minute' : `in ${Math.ceil(waitMs / 1000)} seconds`;
  return new PatchstackError(
    `Patchstack is busy and could not handle the request right now, so nothing was sent. Your API key is not the problem. Try again ${when}.`,
    'RATE_LIMITED',
  );
}

/**
 * The token, or null when there is none to be had: no usable credential, or one Patchstack refused
 * (401 or 403). A request sent without it is then refused on the caller's own error path.
 *
 * Throws when the exchange did not answer that question — rate limited, a server error, no answer —
 * because a request sent without a token would be refused as if the key were wrong.
 */
async function exchangeToken(config: Config, fetchImpl: typeof fetch): Promise<string | null> {
  // Not `=== null`: Config is public, so callers can hand us an object that
  // predates this field, and an unusable credential must never throw here.
  if (typeof config.pulseAuth !== 'string' || config.pulseAuth.length === 0) return null;
  if (config.endpointTrusted === false) return null;

  let tokenUrl: string;
  try {
    tokenUrl = buildTokenUrl(config.endpoint);
  } catch {
    return null;
  }
  if (!isSafeOrigin(tokenUrl)) return null;

  const key = cacheKey(tokenUrl, config.pulseAuth);
  const existing = cached.get(key);

  if (existing !== undefined && Date.now() < existing.expiresAt - TOKEN_SKEW_MS) {
    return existing.token;
  }
  const pending = inflight.get(key);
  // One older than its own timeout is not coming: a Worker ends what a request began with its response.
  if (pending !== undefined && performance.now() - pending.startedAt <= config.timeoutMs) return pending.exchange;

  const credentials = parsePulseAuth(config.pulseAuth);
  if (credentials === null) return null;

  let exchange!: Promise<string | null>;
  exchange = (async () => {
    const request = () =>
      fetchImpl(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...connectHeaders(),
        },
        body: JSON.stringify({
          grant_type: 'client_credentials',
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
        }),
        signal: AbortSignal.timeout(config.timeoutMs),
      });

    try {
      let response = await request();
      if (response.status === 429) {
        const waitMs = retryAfterMs(response);
        if (waitMs === null || waitMs > MAX_RETRY_WAIT_MS) throw rateLimited(waitMs);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        response = await request();
        if (response.status === 429) throw rateLimited(retryAfterMs(response));
      }

      if (response.status === 401 || response.status === 403) return null;

      const body = response.ok
        ? ((await readBoundedJson(response).catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null)
        : null;
      if (!isHeaderValue(body?.access_token)) {
        throw new PatchstackError(
          `Patchstack could not handle the request right now (HTTP ${response.status}), so nothing was sent. Try again in a few minutes.`,
          'SERVER_ERROR',
        );
      }

      const expiresIn = Number(body?.expires_in);
      const ttlMs = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000;
      cached.set(key, { token: body!.access_token as string, expiresAt: Date.now() + ttlMs });

      return body!.access_token as string;
    } finally {
      if (inflight.get(key)?.exchange === exchange) inflight.delete(key);
    }
  })();
  inflight.set(key, { exchange, startedAt: performance.now() });

  return exchange;
}

/**
 * `Authorization` header for a Patchstack for JavaScript request, or `{}` when unauthenticated.
 * Spread into an existing header object so call sites stay one line.
 */
export async function pulseAuthHeader(
  config: Config,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, string>> {
  const token = await getPulseToken(config, fetchImpl);
  return token === null ? {} : { Authorization: `Bearer ${token}` };
}

/**
 * Send a Patchstack for JavaScript request, attaching the bearer token and retrying once if the
 * server rejects it.
 *
 * A cached token can stop being valid before it expires — the credential may
 * have been rotated or revoked meanwhile — so the server's 401 is authoritative
 * over our own clock. Without this a long-running process would keep presenting
 * a dead token until its local expiry.
 *
 * Only 401 retries: a 403 is a scope or site mismatch, which a fresh token
 * would not fix.
 *
 * Nothing is sent, and the exchange's error is thrown, when the exchange was
 * rate limited, failed or went unanswered.
 */
export async function pulseFetch(
  config: Config,
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  assertConnectableEndpoint(config, url);

  const send = async () => {
    const token = await exchangeToken(config, fetchImpl);
    const auth: Record<string, string> = token === null ? {} : { Authorization: `Bearer ${token}` };
    const response = await fetchImpl(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...auth },
    });

    return { response, authenticated: auth.Authorization !== undefined };
  };

  const first = await send();

  // Retrying an unauthenticated request would just repeat it: the 401 was
  // about something other than our token.
  if (first.response.status === 401 && first.authenticated) {
    clearPulseToken(config);

    return (await send()).response;
  }

  return first.response;
}
