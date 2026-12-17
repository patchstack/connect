import { safeBaseUrl } from '../safe-origin.js';
import { pulseAuthHeader } from '../../pulse-token.js';
import { canonicalBuildId } from '../../build-id.js';
import { readBoundedJson } from './response-json.js';

const DEFAULT_BASE_URL = 'https://api.patchstack.com/monitor/pulse';
const DEFAULT_CACHE_TTL = 300_000;
const BUILD_VERDICT_HEADER = 'X-Patchstack-Build-Match';
const BUILD_IDENTITY_HEADER = 'X-Patchstack-Build-ID';
const PER_RULE_DRY_RUN_HEADER = 'X-Patchstack-Per-Rule-Dry-Run';
const REQUEST_PATH_HEADER = 'X-Patchstack-Request-Path';
const RESPONSE_BODY_FRAMING_HEADER = 'X-Patchstack-Response-Body-Framing';
const DEEP_KEY_HEADER = 'X-Patchstack-Deep-Key';
const RAW_REQUEST_HEADER = 'X-Patchstack-Raw-Request';
const VALIDATION_BUDGET_HEADER = 'X-Patchstack-Validation-Budget';
const ERROR_NORMALIZATION_HEADER = 'X-Patchstack-Error-Normalization';
// Randomly shorten the effective TTL by up to this fraction so many long-lived clients don't all
// revalidate on the same tick (spreads load / avoids a thundering herd against the rules API).
const JITTER_FRACTION = 0.1;

// Per-site rules client for Patchstack for JavaScript apps. The site UUID addresses the site in the path; it is
// not a credential — the endpoint requires a verified token bound to that same site, so a fetch without
// one is refused. Fail-open regardless: any error returns success:false + empty rules so
// createProtection falls back to the disk cache or the bundled rules.
//
// Conditional fetch: pass a prior `etag` (persisted with the last cached bundle) and the client
// sends `If-None-Match`; a 304 returns `{ notModified: true }` so the caller reuses its cache
// without re-downloading, and a 200 returns the new bundle plus its `etag` to persist. This is a
// no-op until the rules API emits an ETag and honors If-None-Match — with no ETag in the response
// the client simply behaves as before (a full fetch every refresh).
export class PulseRuleClient {
  #siteUuid;
  #timeoutMs;
  #baseUrl;
  #cacheTtl;
  #cache = null;
  #cacheTime = null;
  #ttlEffective = 0;
  #etag;
  #pulseAuth;
  #fetchImpl;

  #detectionState;
  #buildId;

  constructor({ siteUuid, baseUrl, cacheTtl, etag, timeoutMs, pulseAuth, detectionState, buildId, fetchImpl } = {}) {
    // Bounded so app STARTUP can't hang on a slow API: hosted platforms fail a deploy whose health
    // check is slow, and we always have a cache/bundled fallback to boot from.
    this.#timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30_000;
    this.#siteUuid = siteUuid ?? process.env.PATCHSTACK_SITE_UUID;
    // Rules are executed policy — refuse a plaintext remote override (see safe-origin.js).
    this.#baseUrl = safeBaseUrl(baseUrl ?? process.env.PATCHSTACK_PULSE_RULES_URL, DEFAULT_BASE_URL, 'rule endpoint');
    this.#cacheTtl = Number.isFinite(cacheTtl) && cacheTtl > 0 ? cacheTtl : DEFAULT_CACHE_TTL;
    this.#etag = etag ?? null;
    this.#pulseAuth = pulseAuth ?? null;
    this.#fetchImpl = fetchImpl;
    // Whether this guard reports detections, declared on a request it already makes.
    //
    // Detections are only sent when a rule fires, so silence at the server means one of three things —
    // nothing matched, reporting is off, or reports are not arriving — and nothing distinguishes them.
    // Saying "reporting is on" on the rules fetch does, without a new outbound path or any request data:
    // the fetch is already periodic, already authenticated, and already carries this site's identity.
    //
    // A capability, not a timestamp: the server records when IT saw this, because a client clock is a
    // value from outside and "alive as of" is exactly the claim a stale or wrong clock would fake.
    this.#detectionState = typeof detectionState === 'string' ? detectionState : null;
    // Which mapped coordinate document this guard carries. Declared on a request that already exists,
    // already carries this site's identity and is already authenticated — the same reasoning as the
    // detection capability above.
    //
    // Presenting it establishes nothing on its own. The server answers with a verdict (see
    // `buildVerdictOf`), and only an explicit confirmation lets a build-scoped rule enforce. A guard
    // that read its own claim as an answer would enforce a coordinate from a build it is not.
    this.#buildId = canonicalBuildId(buildId);
    if (!this.#siteUuid) {
      throw new Error('Patchstack site UUID is required. Pass { siteUuid } or set PATCHSTACK_SITE_UUID.');
    }
  }

  async getRules() {
    const now = Date.now();
    if (this.#cache && this.#cacheTime !== null && now - this.#cacheTime < this.#ttlEffective) {
      return this.#cache;
    }
    const url = `${this.#baseUrl}/rules/${encodeURIComponent(this.#siteUuid)}`;
    try {
      const fetchRules = this.#fetchImpl ?? globalThis.fetch;
      // Sent without an `Authorization` header when no credential resolved or the exchange failed.
      // The server refuses that, and the refusal is handled the same way as any other failure: fall
      // back to cached or bundled rules. Attempting it anyway is deliberate — protection must never
      // hinge on the token path, and the runtime warns at boot when no credential resolves.
      const auth = await pulseAuthHeader(
        { pulseAuth: this.#pulseAuth, endpoint: this.#baseUrl, timeoutMs: this.#timeoutMs },
        fetchRules,
      );
      const headers = { Accept: 'application/json', ...auth };
      // Claimed only on an authenticated request. Fetching rules must never hinge on getting a token
      // (protection comes first), but CLAIMING a capability may: an unauthenticated request is one whose
      // statements about this site carry no weight, and this header asserts the reassuring thing — that
      // reporting is on.
      //
      // A courtesy, never the guarantee: a client-side gate only removes the accidental case. Anything
      // acting on this header has to require a verified token itself before believing it.
      // The state itself, not a bit. "No events arrived" has several causes — nothing matched, an
      // explicit opt-out, never enrolled, no credential — and a boolean collapses them into the
      // reassuring reading. Sent on the fetch the guard already makes, so the platform learns the state
      // without waiting for a rule to fire.
      if (this.#detectionState !== null && typeof auth.Authorization === 'string') {
        headers['X-Patchstack-Detections'] = this.#detectionState;
      }
      // Gated on the credential for the same reason: a build identity is only worth acting on when the
      // request that carried it proved which site it belongs to.
      if (this.#buildId !== null && typeof auth.Authorization === 'string') {
        headers['X-Patchstack-Build'] = this.#buildId;
      }
      // Advertise the optional rule semantics this guard can honor to the authenticated rules service.
      if (typeof auth.Authorization === 'string') {
        headers[PER_RULE_DRY_RUN_HEADER] = '1';
        headers[REQUEST_PATH_HEADER] = '1';
        headers[RESPONSE_BODY_FRAMING_HEADER] = '1';
        headers[DEEP_KEY_HEADER] = '1';
        headers[RAW_REQUEST_HEADER] = '1';
        headers[VALIDATION_BUDGET_HEADER] = '2';
        headers[ERROR_NORMALIZATION_HEADER] = '1';
      }
      if (this.#etag) headers['If-None-Match'] = this.#etag;
      const response = await fetchRules(url, { method: 'GET', headers, signal: AbortSignal.timeout(this.#timeoutMs) });

      if (response.status === 304) {
        this.#touch(now); // revalidated — reset the clock (fresh jitter)
        // The bundle body is unchanged, while the request-specific build verdict remains fresh response
        // metadata. Reading it on a 304 prevents an earlier match surviving after the recorded map moves.
        const result = {
          ...(this.#cache ?? { firewall: [], whitelists: [], whitelist_keys: {} }),
          success: true,
          notModified: true,
          etag: response.headers?.get?.('etag') ?? this.#etag,
          build: buildVerdictOf(response.headers),
          mapRules: mapRulesStateOf(response.headers),
        };
        this.#cache = result;
        this.#etag = result.etag;
        return result;
      }
      if (!response.ok) {
        return { success: false, error: `API returned ${response.status}`, firewall: [], whitelists: [], whitelist_keys: {} };
      }
      const data = await readBoundedJson(response);
      // A 200 that isn't a genuine rule envelope (schema drift, a proxy/interstitial page, an
      // {error} body) must not be treated as "no rules". Report failure so the caller falls back to
      // the cache / bundled rules rather than caching an empty bundle.
      if (!data || !Array.isArray(data.firewall)) {
        return { success: false, error: 'unexpected response shape (no firewall array)', firewall: [], whitelists: [], whitelist_keys: {} };
      }
      const result = {
        success: true,
        notModified: false,
        etag: response.headers?.get?.('etag') ?? null,
        firewall: data.firewall,
        whitelists: Array.isArray(data.whitelists) ? data.whitelists : [],
        whitelist_keys: data.whitelist_keys ?? {},
        ...enforcementField(data),
        // Carried through so the caller can decide what a build-scoped rule may do. Response metadata,
        // rather than bundle content, because it varies with the build asking and is also present on 304.
        build: buildVerdictOf(response.headers),
        mapRules: mapRulesStateOf(response.headers),
      };
      this.#cache = result;
      this.#etag = result.etag;
      this.#touch(now);
      return result;
    } catch (err) {
      return {
        success: false,
        error: err.name === 'TimeoutError' ? 'Request timed out' : err.message,
        firewall: [], whitelists: [], whitelist_keys: {},
      };
    }
  }

  #touch(now) {
    this.#cacheTime = now;
    this.#ttlEffective = this.#cacheTtl - Math.floor(Math.random() * this.#cacheTtl * JITTER_FRACTION);
  }

  clearCache() {
    this.#cache = null;
    this.#cacheTime = null;
    this.#etag = null;
  }
}

/**
 * The server's verdict on the map identity this request presented.
 *
 * Three answers, and only one of them is permission: `match` means the platform confirms the coordinates
 * it is serving belong to the map named in `buildId`. `missing` and `mismatch` are refusals it
 * states rather than implies.
 *
 * Anything else — an absent field, an unknown word, a server that has never heard of this header — is
 * read as `unknown`, which is treated exactly like a refusal. That is what makes deploying the client
 * ahead of the server safe: an older platform corroborates nothing instead of appearing to corroborate
 * everything.
 *
 * `matchedBuildId` is what the server says it matched, and the caller requires it to equal what was
 * presented. Accepting a bare `match` would be trusting the shape of the answer rather than its content.
 *
 * @param {unknown} headers
 * @returns {{ verdict: 'match'|'missing'|'mismatch'|'unknown', matchedBuildId: string|null }}
 */
export function buildVerdictOf(headers) {
  const get = headers !== null && typeof headers === 'object' && typeof headers.get === 'function'
    ? (name) => headers.get(name)
    : () => null;
  const stated = get(BUILD_VERDICT_HEADER);
  const verdict = stated === 'match' || stated === 'missing' || stated === 'mismatch' ? stated : 'unknown';
  const matched = get(BUILD_IDENTITY_HEADER);

  return { verdict, matchedBuildId: typeof matched === 'string' ? matched : null };
}

/** Readiness is distinct from map acceptance, and is refreshed even on an unchanged bundle. */
export function mapRulesStateOf(headers) {
  const value = headers?.get?.('X-Patchstack-Map-Rules');
  return value === 'ready' || value === 'pending' ? value : 'unknown';
}

/** @param {unknown} data @returns {{ enforcement?: 'block'|'dry-run' }} */
function enforcementField(data) {
  if (!data || typeof data !== 'object') return {};
  const v = data.enforcement ?? data.mode;
  return v === 'block' || v === 'dry-run' ? { enforcement: v } : {};
}
