import { safeBaseUrl } from '../safe-origin.js';
import { readBoundedJson } from './response-json.js';
import { ruleRequestHeaders, ruleVariant } from './rule-request.js';

const DEFAULT_BASE_URL = 'https://api.patchstack.com';
const DEFAULT_CACHE_TTL = 300_000;
// Randomly shorten the effective TTL by up to this fraction so many long-lived clients don't all
// revalidate on the same tick (spreads load against the rules API).
const JITTER_FRACTION = 0.1;

// Token-authenticated rules client. Conditional fetch (If-None-Match / 304) and the persisted
// `etag` mirror PulseRuleClient; both are a no-op until the API emits an ETag and honors the
// conditional request — with no ETag in the response the client behaves as before (full fetch).
export class PatchstackRuleClient {
  #token;
  #baseUrl;
  #cacheTtl;
  #cache = null;
  #cacheTime = null;
  #ttlEffective = 0;
  #etag;
  #etagVariant;
  #timeoutMs;

  constructor({ token, baseUrl, cacheTtl, etag, etagVariant, timeoutMs } = {}) {
    // Bounded so app STARTUP can't hang on a slow API (see the boot budget in rules/source.js).
    this.#timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30_000;
    this.#token = token ?? process.env.PATCHSTACK_WAF_TOKEN;
    this.#baseUrl = safeBaseUrl(baseUrl ?? process.env.PATCHSTACK_WAF_API_URL, DEFAULT_BASE_URL, 'rule endpoint');
    this.#cacheTtl = Number.isFinite(cacheTtl) && cacheTtl > 0 ? cacheTtl : DEFAULT_CACHE_TTL;
    this.#etag = etag ?? null;
    // As in PulseRuleClient: the etag is sent only for the rule variant it was served for.
    this.#etagVariant = etagVariant;

    if (!this.#token) {
      throw new Error('Patchstack WAF token is required. Pass { token } or set PATCHSTACK_WAF_TOKEN env var.');
    }
  }

  async getRules() {
    const now = Date.now();

    if (this.#cache && this.#cacheTime !== null && (now - this.#cacheTime) < this.#ttlEffective) {
      return this.#cache;
    }

    const url = `${this.#baseUrl}/api/get-rules/3`;

    try {
      const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.#token}`,
        'LicenseID': '1', // Hard-coded, is never actually used but needed by the API
        ...ruleRequestHeaders(),
      };
      const variant = ruleVariant(headers);
      const conditional = Boolean(this.#etag) && (this.#etagVariant === undefined || this.#etagVariant === variant);
      if (conditional) headers['If-None-Match'] = this.#etag;

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(this.#timeoutMs)
      });

      // A 304 only answers a conditional request; an unasked-for one confirms nothing.
      if (response.status === 304 && !conditional) {
        return { success: false, error: 'API returned 304 to an unconditional request', firewall: [], whitelists: [], whitelist_keys: {} };
      }
      if (response.status === 304) {
        this.#touch(now); // revalidated — reset the clock (fresh jitter)
        return this.#cache ?? {
          success: true, notModified: true, etag: response.headers?.get?.('etag') ?? this.#etag, variant,
          firewall: [], whitelists: [], whitelist_keys: {},
        };
      }

      if (!response.ok) {
        return {
          success: false,
          error: `API returned ${response.status}: ${response.statusText}`,
          firewall: [],
          whitelists: [],
          whitelist_keys: {}
        };
      }

      const data = await readBoundedJson(response);

      // A 200 that isn't a genuine rule envelope must not be treated as "no rules". Report failure
      // so the caller falls back to the cache / bundled rules rather than caching an empty bundle.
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
        // Experimental probe rules, carried only when the API sends them; validated with the bundle.
        ...(data.experimental_probes !== undefined ? { experimental_probes: data.experimental_probes } : {}),
        ...(data.experimental_site !== undefined ? { experimental_site: data.experimental_site } : {}),
        // The service's opt-in to screening outbound calls with its egress rules, carried only when it is on.
        ...(data.experimental_egress_enable === true ? { experimental_egress_enable: true } : {}),
        // The switch that turns every probe rule off, carried only when it is on.
        ...(data.experimental_probes_off === true ? { experimental_probes_off: true } : {})
      };

      this.#cache = result;
      this.#etag = result.etag;
      this.#etagVariant = variant;
      this.#touch(now);

      return result;
    } catch (err) {
      return {
        success: false,
        error: err.name === 'TimeoutError'
          ? 'Request timed out'
          : err.message,
        firewall: [],
        whitelists: [],
        whitelist_keys: {}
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
