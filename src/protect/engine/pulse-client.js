import { safeBaseUrl } from '../safe-origin.js';
import { clearPulseToken, pulseAuthHeader } from '../../pulse-token.js';
import { canonicalBuildId } from '../../build-id.js';
import { readBoundedJson } from './response-json.js';
import { ruleRequestHeaders, ruleVariant, monotonicNow } from './rule-request.js';
import { activeClock } from './active-clock.js';

const DEFAULT_BASE_URL = 'https://api.patchstack.com/monitor/pulse';
// Said once per process: where there is no `process`, the rule endpoint cannot come from the environment.
let warnedNoEnv = false;
const DEFAULT_CACHE_TTL = 300_000;
const BUILD_VERDICT_HEADER = 'X-Patchstack-Build-Match';
const BUILD_IDENTITY_HEADER = 'X-Patchstack-Build-ID';
const PER_RULE_DRY_RUN_HEADER = 'X-Patchstack-Per-Rule-Dry-Run';
const REQUEST_PATH_HEADER = 'X-Patchstack-Request-Path';
const RESPONSE_BODY_FRAMING_HEADER = 'X-Patchstack-Response-Body-Framing';
const DEEP_KEY_HEADER = 'X-Patchstack-Deep-Key';
const RAW_REQUEST_HEADER = 'X-Patchstack-Raw-Request';
// This guard runs the egress rules the service delivers with its `egress_enabled` opt-in.
const EGRESS_HEADER = 'X-Patchstack-Egress';
// Experimental dormant probes: the probe rule format this guard reads, and which probe rules took effect.
const PROBES_HEADER = 'X-Patchstack-Probes';
const PROBE_RULES_HEADER = 'X-Patchstack-Probe-Rules';
const PROBE_COVERAGE_HEADER = 'X-Patchstack-Probe-Coverage';
// Randomly shorten the effective TTL by up to this fraction so many long-lived clients don't all
// revalidate on the same tick (spreads load / avoids a thundering herd against the rules API).
const JITTER_FRACTION = 0.1;
// After a freshly exchanged token is refused too, how long before a refused token is retried with a new one.
const REFUSED_RETRY_MS = 600_000;
const freshTokenRefused = new Map();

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
  #etagVariant;
  #egress;
  #probes;
  #boot;

  constructor({ siteUuid, baseUrl, cacheTtl, etag, etagVariant, timeoutMs, pulseAuth, detectionState, buildId, fetchImpl, probes, egress, boot } = {}) {
    this.#boot = boot === true;
    // Bounded so app STARTUP can't hang on a slow API: hosted platforms fail a deploy whose health
    // check is slow, and we always have a cache/bundled fallback to boot from.
    this.#timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30_000;
    this.#siteUuid = siteUuid ?? (typeof process !== 'undefined' ? process.env?.PATCHSTACK_SITE_UUID : undefined);
    // Rules are executed policy — refuse a plaintext remote override (see safe-origin.js).
    this.#baseUrl = safeBaseUrl(baseUrl ?? (typeof process !== 'undefined' ? process.env?.PATCHSTACK_PULSE_RULES_URL : undefined), DEFAULT_BASE_URL, 'rule endpoint');
    if (baseUrl == null && typeof process === 'undefined' && !warnedNoEnv) {
      warnedNoEnv = true;
      console.warn(`[patchstack] no process.env here (a Worker without nodejs_compat?): PATCHSTACK_PULSE_RULES_URL is not read, and rules come from ${DEFAULT_BASE_URL}; pass pulseRulesUrl to use another endpoint`);
    }
    this.#cacheTtl = Number.isFinite(cacheTtl) && cacheTtl > 0 ? cacheTtl : DEFAULT_CACHE_TTL;
    this.#etag = etag ?? null;
    // The rule variant `etag` was served for (see `ruleVariant`). Left undefined, the etag is sent as given;
    // otherwise it is sent only when this request asks for the same variant.
    this.#etagVariant = etagVariant;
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
    // Whether this guard reads the service's egress opt-in: not where egress is switched off.
    this.#egress = egress === true;
    // Dormant probes, unless switched off: `{ capability, coverage, state }`, each a header value or null.
    this.#probes = probes && typeof probes === 'object' ? probes : null;
    if (!this.#siteUuid) {
      throw new Error('Patchstack site UUID is required. Pass { siteUuid } or set PATCHSTACK_SITE_UUID.');
    }
  }

  /**
   * The rules, or `success: false`. A fetch that failed after the process stood still (a hosted function
   * frozen between requests) says nothing about the service: it is tried again at once, and where that ends
   * the same way the answer says `interrupted`, for the caller not to back off from it. A boot does not try
   * again: nothing protects the app until it is over. It takes one standstill for an app busy starting.
   */
  async getRules() {
    const first = await this.#fetchOnce();

    return first.interrupted === true && !this.#boot ? this.#fetchOnce() : first;
  }

  async #fetchOnce() {
    const now = Date.now();
    if (this.#cache && this.#cacheTime !== null && now - this.#cacheTime < this.#ttlEffective) {
      return this.#cache;
    }
    // One budget for the whole call: the credential exchange, the rules request and a retry after a
    // refused token all come out of it, so a boot is never held longer than the timeout it was given.
    const clock = activeClock(this.#timeoutMs, this.#boot ? 1 : 0);
    const settle = async (answer) => {
      const result = await this.#settle(answer, now);

      return !result.success && clock.interrupted() ? { ...result, interrupted: true } : result;
    };
    try {
      const first = await this.#request(clock);
      // A cached token can stop being valid before it expires: the credential may have been rotated or
      // revoked. The server's 401 is authoritative over the local expiry, so the token is dropped and a
      // fresh one asked for once, within what is left of the budget.
      // A fresh token refused as well means the credential itself is refused; asking again on every check
      // would cost an exchange and a second request each time, so the retry waits out REFUSED_RETRY_MS.
      if (first.response.status === 401 && first.authenticated) {
        clearPulseToken({ pulseAuth: this.#pulseAuth, endpoint: this.#baseUrl });
        const key = `${this.#baseUrl}\n${this.#pulseAuth}`;
        const refusedAt = freshTokenRefused.get(key);
        if (clock.remaining() > 0 && !clock.interrupted() && (refusedAt === undefined || monotonicNow() - refusedAt >= REFUSED_RETRY_MS)) {
          const second = await this.#request(clock);
          if (second.response.status === 401 && second.authenticated) {
            clearPulseToken({ pulseAuth: this.#pulseAuth, endpoint: this.#baseUrl });
            if (freshTokenRefused.size >= 64) freshTokenRefused.clear();
            freshTokenRefused.set(key, monotonicNow());
          } else {
            freshTokenRefused.delete(key);
          }

          return await settle(second);
        }
      }

      return await settle(first);
    } catch (err) {
      return {
        success: false,
        error: err.name === 'TimeoutError' ? 'Request timed out' : err.message,
        firewall: [], whitelists: [], whitelist_keys: {},
        ...(clock.interrupted() ? { interrupted: true } : {}),
      };
    } finally {
      clock.stop();
    }
  }

  async #request(clock) {
    const url = `${this.#baseUrl}/rules/${encodeURIComponent(this.#siteUuid)}`;
    const fetchRules = this.#fetchImpl ?? globalThis.fetch;
    // Sent without an `Authorization` header when no credential resolved or the exchange failed.
    // The server refuses that, and the refusal is handled the same way as any other failure: fall
    // back to cached or bundled rules. Attempting it anyway is deliberate — protection must never
    // hinge on the token path, and the runtime warns at boot when no credential resolves.
    const auth = await withinBudget(
      // The exchange keeps its own full timeout: it is shared with concurrent callers, and one caller with
      // little time left stops waiting for it here rather than cutting it short for all of them.
      pulseAuthHeader({ pulseAuth: this.#pulseAuth, endpoint: this.#baseUrl, timeoutMs: this.#timeoutMs }, fetchRules),
      clock.signal,
    );
    const headers = { Accept: 'application/json', ...auth, ...ruleRequestHeaders() };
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
      if (this.#egress) headers[EGRESS_HEADER] = '1';
      // Claimed unless probes are switched off: the capability names the probe rule format alone, and
      // the coverage (which instrumented code is loaded, or why none is) and the state of the rules
      // travel beside it, so the service can tell a guard that needs a rebuild from one that is current.
      if (typeof this.#probes?.capability === 'string') {
        headers[PROBES_HEADER] = this.#probes.capability;
        if (typeof this.#probes.coverage === 'string') headers[PROBE_COVERAGE_HEADER] = this.#probes.coverage;
        if (typeof this.#probes.state === 'string') headers[PROBE_RULES_HEADER] = this.#probes.state;
      }
    }
    // Which rules this request asks for. A bundle is only revalidated against the same variant: a 304
    // answers "unchanged since the bundle you hold", and a bundle served for other capabilities or another
    // contract is not the one this request would be given.
    const variant = ruleVariant(headers);
    const conditional = Boolean(this.#etag) && (this.#etagVariant === undefined || this.#etagVariant === variant);
    if (conditional) headers['If-None-Match'] = this.#etag;
    clock.signal.throwIfAborted();
    const response = await fetchRules(url, { method: 'GET', headers, signal: clock.signal });

    return { response, variant, conditional, authenticated: typeof auth.Authorization === 'string' };
  }

  async #settle({ response, variant, conditional }, now) {
    // A 304 only answers a conditional request. One that arrives unasked for (a misbehaving proxy) would
    // otherwise confirm a cached ruleset this request never named.
    if (response.status === 304 && !conditional) {
      return { success: false, error: 'API returned 304 to an unconditional request', firewall: [], whitelists: [], whitelist_keys: {} };
    }
    if (response.status === 304) {
      this.#touch(now); // revalidated — reset the clock (fresh jitter)
      // The bundle body is unchanged, while the request-specific build verdict remains fresh response
      // metadata. Reading it on a 304 prevents an earlier match surviving after the recorded map moves.
      const result = {
        ...(this.#cache ?? { firewall: [], whitelists: [], whitelist_keys: {} }),
        success: true,
        notModified: true,
        etag: response.headers?.get?.('etag') ?? this.#etag,
        variant,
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
      variant,
      firewall: data.firewall,
      whitelists: Array.isArray(data.whitelists) ? data.whitelists : [],
      whitelist_keys: data.whitelist_keys ?? {},
      ...enforcementField(data),
      // Experimental probe rules, carried only when the API sends them; validated with the bundle.
      ...(data.probes !== undefined ? { probes: data.probes } : {}),
      ...(data.site !== undefined ? { site: data.site } : {}),
      // The service's opt-in to screening outbound calls with its egress rules, carried only when it is on.
      ...(data.egress_enabled === true ? { egress_enabled: true } : {}),
      // The switch that turns every probe rule off, carried only when it is on.
      ...(data.probes_off === true ? { probes_off: true } : {}),
      // Carried through so the caller can decide what a build-scoped rule may do. Response metadata,
      // rather than bundle content, because it varies with the build asking and is also present on 304.
      build: buildVerdictOf(response.headers),
      mapRules: mapRulesStateOf(response.headers),
    };
    this.#cache = result;
    this.#etag = result.etag;
    this.#etagVariant = variant;
    this.#touch(now);
    return result;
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

/**
 * Settle `promise`, or fail as timed out once `signal` aborts. The credential exchange is shared between
 * callers and carries its own timeout, so a caller with less time left than that stops waiting for it here.
 */
function withinBudget(promise, signal) {
  let expire;
  const expired = new Promise((_, reject) => {
    expire = () => reject(signal.reason);
    if (signal.aborted) expire();
    else signal.addEventListener('abort', expire, { once: true });
  });

  return Promise.race([promise, expired]).finally(() => signal.removeEventListener('abort', expire));
}

/** @param {unknown} data @returns {{ enforcement?: 'block'|'dry-run' }} */
function enforcementField(data) {
  if (!data || typeof data !== 'object') return {};
  const v = data.enforcement ?? data.mode;
  return v === 'block' || v === 'dry-run' ? { enforcement: v } : {};
}
