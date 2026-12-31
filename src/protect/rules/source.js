// Rule source: pick where the ruleset comes from — an explicit bundle, or the live API by site
// UUID (Patchstack for JavaScript) or token — fetch it (conditional/If-None-Match via the persisted etag), and fall
// back through last-known-good → bundled → empty. Fail-open: a fetch/parse error never throws.
// The `store` (see ./store.js) is passed in so a refresh reuses the same tiered cache.
//
// Every returned bundle carries `source: { ok, reason? }` — whether the RULES came from the source or
// from a fallback. Absorbing a failure into usable rules is right for protection and insufficient for a
// caller that has its own decision to make: a poller reading only thrown errors treats an outage as a
// healthy poll. The rules answer "what do I enforce"; `source` answers "are these current".
import { canonicalBuildId, readBuildStamp } from '../../build-id.js';
import { BUILD_SCOPE_PROPERTY } from './contract.js';
import { PatchstackRuleClient } from '../engine/index.js';
import { PulseRuleClient } from '../engine/pulse-client.js';
import { isUnsupportedVocabulary, validateBundle } from './validate.js';
import { notify } from '../notify.js';
import { loadProbeRuleValidator, probeRuleValidator } from '../probes/load.js';
import { siteFieldProblem } from '../probes/site.js';
import { readEnvelopeNow } from './store.js';

// A LIVE update is accepted ATOMICALLY. Dropping individual invalid rules is fine for a bundle we
// already trust (a cache entry, a bundled fallback), but for a fresh remote response it would let a
// broken update REPLACE known-good policy with partial or empty policy — turning "we validated it" into
// a loss of protection, and caching that loss. So: if any rule/whitelist fails validation, reject the
// whole update, keep last-known-good, report it, and do NOT write the cache. Opt in to the old
// behaviour with `acceptPartialBundle: true` (metrics still report every drop).
//
// One exception: a firewall rule refused only for naming vocabulary this guard does not know (see
// `isUnsupportedVocabulary`). That rule is newer than the guard, not broken, and refusing the update for it
// would hold every older guard on its previous rules until the package is upgraded. It alone is dropped and
// reported; the rest of the update applies and is cached.
//
// Where the guard already runs a rule with the same id, that previous version stays in force: a rule moved to
// newer vocabulary must not lose the protection the older form gave. An update whose rules are ALL unsupported
// and replaced by nothing is refused as a whole, since accepting it would leave the guard with no rules.
//
// Returns `{ refused, unsupported, accepted }`: `refused` non-empty means the whole update is refused;
// otherwise `accepted` is the response with the unsupported rules left out or kept at their previous version.
function liveUpdateVerdict(res, options, priorFirewall = []) {
  if (options.acceptPartialBundle) return { refused: [], unsupported: [], accepted: res };
  const { bundle, rejected } = validateBundle(
    {
      firewall: Array.isArray(res.firewall) ? res.firewall : [],
      whitelists: Array.isArray(res.whitelists) ? res.whitelists : [],
      whitelist_keys: res.whitelist_keys,
    },
    { allowGlobalWhitelists: options.allowGlobalWhitelists },
  );
  if (rejected.length === 0) return { refused: [], unsupported: [], accepted: res };
  if (!rejected.every(isUnsupportedVocabulary)) return { refused: rejected, unsupported: [], accepted: null };

  const previous = new Map();
  for (const rule of Array.isArray(priorFirewall) ? priorFirewall : []) {
    const id = ruleId(rule);
    if (id !== null && !previous.has(id)) previous.set(id, rule);
  }
  const kept = rejected.map((r) => previous.get(r.id)).filter((rule) => rule !== undefined);
  const firewall = [...bundle.firewall, ...kept];
  if (firewall.length === 0 && Array.isArray(res.firewall) && res.firewall.length > 0) {
    return { refused: rejected, unsupported: [], accepted: null };
  }

  return { refused: [], unsupported: rejected, accepted: { ...res, firewall } };
}

function ruleId(rule) {
  const id = rule?.id ?? rule?.rule_id;
  if (id === undefined || id === null) return null;
  try {
    return String(id).slice(0, 128);
  } catch {
    return null;
  }
}

function reportRejections(rejected, options, label) {
  const report = options.onRuleRejected;
  for (const r of rejected) {
    if (typeof report === 'function') {
      notify(report, { ...r, accepted: false }, 'onRuleRejected');
    }
  }
  const sample = rejected.slice(0, 3).map((r) => `${r.id} (${r.reason})`).join('; ');
  notify(options.onError, new Error(
    `${label}: rejected the entire update because ${rejected.length} rule(s) failed validation — ` +
    `keeping the previous ruleset and NOT caching this response: ${sample}${rejected.length > 3 ? ', …' : ''}`,
  ), 'onError');
}

function reportUnsupported(unsupported, options) {
  const report = options.onRuleRejected;
  if (typeof report === 'function') {
    for (const r of unsupported) notify(report, { ...r, unsupported: true }, 'onRuleRejected');
  }
  const sample = unsupported.slice(0, 3).map((r) => `${r.id} (${r.reason})`).join('; ');
  const message =
    `${unsupported.length} delivered rule(s) failed validation because they use rule features this version of ` +
    `@patchstack/connect does not support, and are NOT enforced (a rule this guard already ran keeps its previous ` +
    `version); the rest of the update was applied. Update ` +
    `@patchstack/connect to enforce them: ${sample}${unsupported.length > 3 ? ', …' : ''}`;
  if (typeof options.onError === 'function') notify(options.onError, new Error(message), 'onError');
  else if (typeof report !== 'function') warnOnce(message);
}

/** A bundle plus the outcome of the attempt that produced it. `source` is never written to the store. */
/**
 * Wrap a resolved bundle with where it came from and whether the resolution was clean.
 *
 * `origin` is separate from `ok` because they answer different questions and a caller needs both.
 * `ok: false` says the resolution hit a problem; `origin` says which leg actually supplied the rules
 * that are now running:
 *
 *   `api`      delivered by the platform on this call
 *   `cache`    last-known-good from the store — still platform-delivered, just not on this call
 *   `bundled`  the caller's own `rules` option, which the platform never saw
 *   `empty`    nothing at all
 *
 * Detection reporting depends on this distinction. Reporting is for sites the platform manages, so a
 * guard running bundled or empty rules has nothing to report against: the platform has no rule document
 * to attribute a hit to, and a detection naming a rule id it never issued is not evidence of anything.
 *
 * @param {object} bundle
 * @param {'api'|'cache'|'bundled'|'empty'} origin
 * @param {string} [reason]
 */
function fromSource(bundle, origin, reason, fetchedAt = null, interrupted = false) {
  return {
    ...bundle,
    source: reason === undefined ? { ok: true, origin } : { ok: false, origin, reason, ...(interrupted ? { interrupted } : {}) },
    fetchedAt,
  };
}

/**
 * When the rules a caller supplied were fetched, from the `_patchstack.fetched_at` stamp that setup writes
 * into a guard's rules file. Null when there is no stamp or it is not a time.
 */
export function bundledFetchedAt(rules) {
  const stamp = rules?._patchstack?.fetched_at;
  if (typeof stamp !== 'string') return null;
  const ms = Date.parse(stamp);

  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Which mapped coordinate document this guard carries, or why it cannot say.
 *
 * Read from the stamp in the bundled rules the guard shipped with, or from an explicit `buildId` for a
 * consumer wiring `createProtection` by hand. Never from the API response: the response is what the
 * identity is presented TO, and a value taken from it would let a refresh change which map the
 * guard claims to be.
 *
 * The reason matters as much as the value: a guard with no identity keeps running every ordinary rule,
 * and the reason is what gets reported when build-scoped rules are held back.
 */
function buildIdentity(options) {
  if (options.buildId !== undefined && options.buildId !== null) {
    const explicit = canonicalBuildId(options.buildId);

    return explicit === null
      ? { id: null, reason: 'the buildId option is not a complete 64-hex SHA-256 identity' }
      : { id: explicit };
  }
  const stamped = readBuildStamp(options.rules);
  if (stamped !== null) return { id: stamped };

  return {
    id: null,
    reason: options.rules
      ? 'the guard rules file carries no build identity — the build did not stamp one'
      : 'this guard was configured without bundled rules, so it carries no build identity',
  };
}

/**
 * Hold build-scoped rules in dry-run, and say so once.
 *
 * A scoped rule carries `build_scope`: the mapped document containing its coordinate — a route and a
 * field name. The rule may only enforce when the guard carries that map identity, confirmed by the
 * platform rather than assumed here.
 *
 * `build_scope`, never `source_revision`. That field is the revision of any served rule document —
 * numeric for a generated rule, a hash for a curated one — and reading it as a scoping marker would
 * hold ordinary versioned rules in dry-run, losing protection that never depended on a coordinate.
 *
 * A malformed `build_scope` is treated as scoped-and-unmatchable rather than as absent: a value nothing
 * can compare is not permission.
 *
 * Narrowing only. `enforcement: 'dry-run'` is the single value a rule may take to detect without
 * blocking, so this can never turn a dry-run rule into a blocking one, and every rule without a
 * `build_scope` is untouched.
 *
 * @param {object} bundle
 * @param {string|null} confirmed the map the platform confirmed, or null when nothing did
 * @param {string} reason why nothing was confirmed, for the notice
 * @param {object} options
 */
export function withScopedDryRun(bundle, confirmed, reason, options = {}) {
  let held = 0;
  let unusable = 0;
  const firewall = bundle.firewall.map((rule) => {
    if (rule === null || typeof rule !== 'object') return rule;
    if (!(BUILD_SCOPE_PROPERTY in rule)) return rule; // not scoped to a build at all
    const scope = rule[BUILD_SCOPE_PROPERTY];
    const target = canonicalBuildId(scope);
    if (target !== null && confirmed !== null && target === confirmed) return rule; // confirmed for us
    if (rule.enforcement === 'dry-run') return rule;
    held += 1;
    if (target === null) unusable += 1;

    return { ...rule, enforcement: 'dry-run' };
  });
  if (held === 0) return bundle;
  const explanations = [
    ...(unusable > 0 ? [`${unusable} rule(s) carry an unusable ${BUILD_SCOPE_PROPERTY}`] : []),
    ...(held > unusable ? [reason] : []),
  ];
  const message = `${held} build-scoped rule(s) are detecting only, not blocking: ${explanations.join('; ')}`;
  if (typeof options.onError === 'function') notify(options.onError, new Error(message), 'onError');
  else warnOnce(message);

  return { ...bundle, firewall };
}

// Rules that detect where they were delivered to block, and rules this guard cannot run, are protection
// gaps the application may not know it has, so without an `onError` to receive it the reason goes to the
// console — once per distinct reason, since the same bundle is re-resolved on every refresh.
const warned = new Set();
function warnOnce(message) {
  if (warned.has(message)) return;
  if (warned.size >= 256) warned.clear();
  warned.add(message);
  console.warn(`[patchstack] ${message}. Pass { onError } to handle this yourself.`);
}

/**
 * What the platform confirmed about a response, if anything.
 *
 * A verdict is only permission when it says `match` AND names the map that was presented. A bare
 * `match`, a match naming something else, an unknown word and an absent field all confirm nothing —
 * which is what lets this client ship before the endpoint implements the verdict without appearing to
 * corroborate every build in the meantime.
 */
function confirmedBy(res, presented) {
  if (presented === null) return null;
  const verdict = res?.build;
  if (verdict?.verdict !== 'match') return null;

  return canonicalBuildId(verdict.matchedBuildId) === presented ? presented : null;
}

/**
 * Set on the options of a guard that reads probe rules without running them yet: one waiting for
 * instrumented code to load, or setup writing them into the guard's rules file. Internal, so a symbol.
 */
export const HOLD_PROBE_RULES = Symbol.for('@patchstack/connect.holdProbeRules');

/**
 * What a refused update says about probe rules, validated once: the switch that turns them all off, or
 * its probe rules and the site's values, or nothing. `probes: []` says there are none: the last probe rule
 * is withdrawn even while the update's request rules are refused. An update without a `probes` field says
 * nothing about them, as a server that does not deliver probe rules answers: it keeps what the update
 * refused before it said (`previous`), so a second refusal does not bring back older probe rules. Null
 * where the guard does not read probe rules.
 */
function deliveredProbes(res, options, previous) {
  if (!(options.probes || options[HOLD_PROBE_RULES])) return null;
  if (res?.probes_off === true) return { probes_off: true };
  if (res?.probes === undefined) return previous?.delivered ?? null;
  return probeStateRead(normalizeBundle, res, options);
}

/**
 * The probe rules of `held` read as `normalize` reads them, with their refusals, and its site values
 * where they read as such.
 */
function probeStateRead(normalize, held, options) {
  const read = normalize({ firewall: [], probes: held.probes, probes_rejected: held.probes_rejected }, options);
  const site = held.site !== undefined && siteFieldProblem(held.site) === null ? { site: held.site } : {};
  return { probes: read.probes ?? [], ...(read.probes_rejected ? { probes_rejected: read.probes_rejected } : {}), ...site };
}

/**
 * The rules a guard keeps after refusing an update, with the update's probe rules (`deliveredProbes`) in
 * place of the kept bundle's: probe rules are validated one by one, apart from the request rules, so a
 * request rule the guard cannot run does not hold back probe rules it can. The kept request rules stay as
 * they were. Unchanged where the update said nothing about probe rules.
 */
function withDeliveredProbes(kept, delivered) {
  if (!delivered) return kept;
  // The switch that turns every probe rule off holds even on an update refused for its other rules.
  if (delivered.probes_off === true) return { ...kept, probes: [], probes_off: true };
  // An update that carries probe rules without the switch has switched them back on.
  const { site: _previous, probes_off: _off, probes_rejected: _rejected, ...rest } = kept;
  return { ...rest, ...delivered };
}

/**
 * The probe state the guard holds apart from its kept rules: that of the newest update it refused for its
 * request rules. In memory for the refused update this process saw (`refused`), or kept beside the cached
 * rules (`store.keepProbeState`) so a restart reads it too. Its probe rules are validated again, as every
 * cached rule is. Null where no refused update said anything about probe rules.
 *
 * The invariant every path that reads the cache keeps: the newest switch and probe rules the guard accepted
 * win over older ones, whichever part of the update they came with.
 */
function standingProbes(refused, prior, options) {
  if (refused?.delivered) return refused.delivered;
  if (!(options.probes || options[HOLD_PROBE_RULES])) return null;
  const kept = prior?.probeState?.delivered;
  if (!kept) return null;
  if (kept.probes_off === true) return { probes_off: true };
  return probeStateRead(normalizeCached, kept, options);
}

/**
 * The probe state an accepted update without a `probes` field leaves as it was (`probe-carry.js`), loaded
 * only where it is needed. Null where the update carries probe rules or the switch, or the guard does not
 * read probe rules.
 */
async function carriedProbes(res, options, prior, standing) {
  if (!(options.probes || options[HOLD_PROBE_RULES]) || res?.probes !== undefined || res?.probes_off === true) return null;
  return (await import('./probe-carry.js')).carriedProbes(options, prior, standing, heldRules);
}

/**
 * A cached bundle, normalised as a delivered one is, with the probe rules it had refused when it was
 * delivered (`probes_rejected`) kept: only the rules it accepted were cached, so validating them again finds
 * no refusal, and the guard's rule-state header would stop naming the refused ones on a 304 or a restart.
 */
function normalizeCached(b, options) {
  const out = normalizeBundle(b, options);
  if (!(options.probes || options[HOLD_PROBE_RULES]) || out.probes === undefined || !Array.isArray(b?.probes_rejected)) return out;
  const seen = new Set((out.probes_rejected ?? []).map((r) => `${r.id}\u0000${r.reason}`));
  const kept = [...(out.probes_rejected ?? [])];
  for (const r of b.probes_rejected.slice(0, MAX_KEPT_REJECTIONS)) {
    if (!r || typeof r !== 'object' || (typeof r.id !== 'string' && typeof r.id !== 'number') || typeof r.reason !== 'string') continue;
    const key = `${r.id}\u0000${r.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ id: r.id, reason: r.reason });
  }
  return kept.length > 0 ? { ...out, probes_rejected: kept } : out;
}

// At most this many refusals are read back from a cache: a delivered bundle holds at most as many probe rules.
const MAX_KEPT_REJECTIONS = 1024;

/**
 * The bundled rules, as a fallback where no fetched rules are at hand: its probe rules that change calls
 * (patch) or throw where no request handles it (`scope: "caller"`, `outsideRequest: "block"`) only report.
 * The bundle was written at build time; a rule withdrawn since must not come back enforcing on a cold
 * start that cannot reach the service.
 */
function withSnapshotProbesReporting(bundle) {
  if (!Array.isArray(bundle?.probes)) return bundle;
  const probes = bundle.probes.map((rule) =>
    // A rule without a mode blocks: the contract's default mode is block.
    rule && typeof rule === 'object' && rule.mode !== 'monitor' && (rule.action === 'patch' || rule.scope === 'caller' || rule.outsideRequest === 'block')
      ? { ...rule, mode: 'monitor' }
      : rule);
  return { ...bundle, probes };
}

/**
 * The rules a guard holds where the source gives it none it can use: the cached bundle, else the bundled
 * one (`withSnapshotProbesReporting`), else none, with the newest probe state it accepted (`delivered`, see
 * `standingProbes`) over them. `cached` and `local` scope the build-scoped request rules of each. Every path
 * that falls back goes through here: a refused update, a failed fetch, and a guard starting before its
 * protection exists (`heldProbeRules`).
 */
function heldRules(options, prior, delivered, { cached = (b) => b, local = (b) => b } = {}) {
  if (prior?.bundle) {
    return { origin: 'cache', bundle: withDeliveredProbes(cached(normalizeCached(prior.bundle, options)), delivered), fetchedAt: prior.fetchedAt ?? null };
  }
  if (options.rules) {
    return { origin: 'bundled', bundle: withDeliveredProbes(withSnapshotProbesReporting(local(normalizeBundle(options.rules, options))), delivered), fetchedAt: bundledFetchedAt(options.rules) };
  }
  return { origin: 'empty', bundle: withDeliveredProbes(emptyBundle(), delivered), fetchedAt: null };
}

/** What a fetch that failed says it falls back to. */
const FELL_BACK = { cache: 'using cached bundle', bundled: 'using bundled fallback', empty: 'no cache — running with no rules' };

/**
 * The rules a guard holds as its module loads, before its protection exists and without the network: what
 * `resolveRules` falls back to when the source cannot be reached, read now. The cached envelope counts only
 * for the configured source (`readEnvelopeNow`), and the newest probe state the guard accepted, its
 * `probes_off` too, holds over the rules it is kept beside. A guard with no live source holds its bundled
 * rules, as its protection does. Only what probe rules need is read: the request rules are left out, so
 * nothing about them is validated or said twice. Null where the probe rule validator cannot be had without
 * waiting (`loadProbeRuleValidator` first); never throws.
 */
export function heldProbeRules(options = {}) {
  try {
    const opts = { ...options, probes: false, [HOLD_PROBE_RULES]: true, onRuleRejected: () => {}, onError: () => {} };
    const live = (typeof options.siteUuid === 'string' && options.siteUuid !== '') || (typeof options.token === 'string' && options.token !== '');
    const probeView = (b) => (b && typeof b === 'object' ? { ...b, firewall: [], whitelists: [], whitelist_keys: {} } : b);
    const read = (prior) => {
      if (!live) return options.rules ? normalizeBundle(probeView(options.rules), opts) : emptyBundle();
      const delivered = standingProbes(null, prior, opts);
      return heldRules({ ...opts, rules: probeView(options.rules) }, prior?.bundle ? { ...prior, bundle: probeView(prior.bundle) } : prior, delivered).bundle;
    };
    const prior = live ? readEnvelopeNow(options) : null;
    const carries = (b) => Array.isArray(b?.probes) && b.probes.length > 0;
    // Probe rules are validated as they are read; without the validator at hand they would be dropped.
    if ([prior?.bundle, prior?.probeState?.delivered, live && !prior?.bundle ? options.rules : null, !live ? options.rules : null].some(carries) && !probeRuleValidator()) return null;
    return read(prior);
  } catch {
    return emptyBundle();
  }
}

/**
 * Load the probe rule validator where any of `bundles` carries probe rules this guard reads:
 * `normalizeBundle` then validates them synchronously. A validator that cannot be loaded is said by
 * `normalizeBundle` as it reads them.
 */
async function readyForProbeRules(options, ...bundles) {
  if (!(options.probes || options[HOLD_PROBE_RULES])) return;
  if (!bundles.some((b) => b && typeof b === 'object' && b.probes !== undefined && b.probes_off !== true)) return;
  try {
    await loadProbeRuleValidator();
  } catch {
    // Said where the rules are read.
  }
}

/** What `resolveRules` answers once its caller has moved on: nothing to apply. */
export const SUPERSEDED = Object.freeze({ superseded: true, source: Object.freeze({ ok: false }) });

export async function resolveRules(options, store, ctx = {}) {
  await readyForProbeRules(options, options.rules);
  // The INITIAL load is on the app's startup path, so the runtime gives it a short budget (see
  // bootTimeoutMs) and falls back to cache/bundled rather than delaying boot; refreshes get the full
  // budget. A timeout here is not a protection gap by itself — last-known-good still applies.
  const timeoutMs = ctx.timeoutMs;
  if (options.siteUuid) {
    const prior = await store.read(); // { bundle, etag, buildId, matchedBuildId, probeState } | null
    await readyForProbeRules(options, prior?.bundle, prior?.probeState?.delivered);
    const identity = buildIdentity(options);

    // Whether the cache was fetched for this same map. Governs the CONDITIONAL REQUEST only:
    // revalidating against another map's ETag would return 304 and hand that map's bundle
    // back as current. Two unidentified contexts count as the same one — that is every guard built
    // before stamping existed, and withholding revalidation from them would cost a full download per
    // refresh while changing nothing about what may enforce.
    const sameBuild = prior?.buildId === identity.id;

    // What the PLATFORM already confirmed for this same map, which is a different question and the
    // only one that licenses a build-scoped rule. Null for a cache from another map, a cache written
    // before verdicts existed, and a guard with no identity to confirm.
    const cacheConfirmed =
      identity.id !== null && sameBuild && prior?.matchedBuildId === identity.id ? identity.id : null;
    const unconfirmed =
      identity.reason ?? 'the platform did not confirm that these coordinates belong to this map';

    const served = (bundle, confirmed) => withScopedDryRun(bundle, confirmed, unconfirmed, options);
    // Rules the CALLER supplied. Not trusted by provenance — a locally supplied bundle can hold a
    // generated coordinate from an older map just as easily as a served one can. It enforces on its own
    // terms only when the rule names this very map, or when the caller takes responsibility with
    // `trustLocalRuleScope`.
    const local = (bundle) =>
      options.trustLocalRuleScope === true
        ? bundle
        : withScopedDryRun(bundle, identity.id, identity.reason ?? 'these rules name a different map', options);

    // The last update this guard refused, if it answered this same build. Revalidating against it rather
    // than the cached bundle means an unchanged refused update costs a 304, not a full download per check.
    const refused = store.refused?.() ?? null;
    const refusedHere = refused !== null && refused.buildId === identity.id ? refused : null;
    // The newest probe state accepted with a refused update, from this process or kept from an earlier one.
    const standing = standingProbes(refusedHere, prior, options);

    const client = new PulseRuleClient({
      siteUuid: options.siteUuid,
      baseUrl: options.pulseRulesUrl,
      etag: refusedHere ? refusedHere.etag : sameBuild ? prior?.etag : null,
      etagVariant: refusedHere ? refusedHere.variant : prior?.variant ?? null,
      timeoutMs,
      pulseAuth: ctx.pulseAuth,
      fetchImpl: options.ruleFetchImpl,
      detectionState: ctx.detectionState,
      buildId: identity.id,
      probes: ctx.probes ?? null,
      egress: ctx.egress === true,
      boot: ctx.boot === true,
    });
    const res = await client.getRules();
    // A caller that has stopped waiting for this answer (a newer refresh has started) leaves the store as
    // the newer one finds it: nothing read when this one started is written back.
    if (ctx.superseded?.()) return SUPERSEDED;
    await readyForProbeRules(options, res);
    const now = Date.now();
    // Reached the source and refused what it sent. Not ok: the running rules are not the delivered ones.
    // The refused update's probe rules still apply (see `withDeliveredProbes`).
    const scope = { cached: (bundle) => served(bundle, cacheConfirmed), local };
    const keepPrevious = (delivered) => {
      const held = heldRules(options, prior, delivered, scope);
      return fromSource(held.bundle, held.origin, 'update rejected', held.fetchedAt);
    };
    if (res.success && res.notModified && refusedHere) {
      // Still the update refused before, already reported.
      return keepPrevious(refusedHere.delivered);
    }
    if (res.success && res.notModified && prior?.bundle) {
      // The bundle is unchanged, but corroboration is request-specific and therefore refreshed even on
      // a 304. Persisting the new answer prevents a prior match surviving after the recorded map moves.
      const confirmed = confirmedBy(res, identity.id);
      const etag = res.etag ?? prior.etag ?? null;
      const variant = res.variant ?? prior.variant ?? null;
      store.noteRefused?.(null);
      await store.write(
        { bundle: prior.bundle, etag, variant, fetchedAt: now, buildId: identity.id, matchedBuildId: confirmed },
        {
          revalidated: etag === prior.etag && variant === prior.variant && prior.buildId === identity.id
            && (prior.matchedBuildId ?? null) === confirmed,
        },
      );
      // The source confirmed the cached rules as current, so their probe state is the newest: the write
      // above drops any kept from a refused update.
      return { ...fromSource(served(normalizeCached(prior.bundle, options), confirmed), 'cache', undefined, now),
        synchronization: { buildId: identity.id, matched: confirmed !== null, mapRules: confirmed === null ? 'unknown' : res.mapRules, etag } };
    }
    if (res.success && !res.notModified) {
      const confirmed = confirmedBy(res, identity.id);
      const verdict = liveUpdateVerdict(res, options, prior?.bundle?.firewall);
      if (verdict.refused.length > 0) {
        reportRejections(verdict.refused, options, 'rule update rejected');
        const delivered = deliveredProbes(res, options, { delivered: standing });
        store.noteRefused?.({ etag: res.etag ?? null, variant: res.variant ?? null, buildId: identity.id, delivered });
        await store.keepProbeState?.(delivered);
        return keepPrevious(delivered);
      }
      if (verdict.unsupported.length > 0) reportUnsupported(verdict.unsupported, options);
      store.noteRefused?.(null);
      const bundle = { ...(await carriedProbes(res, options, prior, standing)), ...normalizeBundle(verdict.accepted, options) };
      // The verdict is stored, not the claim: `matchedBuildId` is what the platform confirmed, so a
      // later run cannot read this cache as a corroboration the platform never gave.
      await store.write({ bundle, etag: res.etag ?? null, variant: res.variant ?? null, fetchedAt: now, buildId: identity.id, matchedBuildId: confirmed });
      return { ...fromSource(served(bundle, confirmed), 'api', undefined, now),
        synchronization: { buildId: identity.id, matched: confirmed !== null, mapRules: confirmed === null ? 'unknown' : res.mapRules, etag: res.etag ?? null } };
    }
    // A refused update's probe rules, or its switch, hold while the service cannot be reached.
    const held = heldRules(options, prior, standing, scope);
    // The host froze the process during the fetch: no failure to report, and the next request fetches again.
    const interrupted = res.interrupted === true;
    if (!interrupted) notify(options.onError, new Error(`Patchstack for JavaScript rule fetch failed (${res.error ?? 'no usable response'}); ${FELL_BACK[held.origin]}`), 'onError');
    return fromSource(held.bundle, held.origin, res.error ?? 'no usable response', held.fetchedAt, interrupted);
  }

  if (options.token) {
    // This source has no build-corroboration response. A scoped rule received through it therefore has
    // no permission to block; ordinary rules are unchanged. Locally supplied fallbacks can still prove
    // their own scope against the stamp they carry, or be explicitly trusted by the caller.
    const identity = buildIdentity(options);
    const remote = (bundle) =>
      withScopedDryRun(
        bundle,
        null,
        'the token-authenticated rules service did not corroborate this map',
        options,
      );
    const local = (bundle) =>
      options.trustLocalRuleScope === true
        ? bundle
        : withScopedDryRun(bundle, identity.id, identity.reason ?? 'these rules name a different map', options);
    const prior = await store.read();
    await readyForProbeRules(options, prior?.bundle, prior?.probeState?.delivered);
    const refused = store.refused?.() ?? null;
    const standing = standingProbes(refused, prior, options);
    // This service is not told whether the guard reads probe rules, and a guard that does not drops them
    // before caching. So the stored variant says so locally, and a cache written by a guard that read
    // them differently is fetched in full rather than revalidated.
    const readsProbes = Boolean(options.probes || options[HOLD_PROBE_RULES]);
    const tagged = (variant) => (variant === null || !readsProbes ? variant : `${variant};probes`);
    const priorVariant = prior?.variant ?? null;
    const sameReading = priorVariant === null || priorVariant.endsWith(';probes') === readsProbes;
    const client = new PatchstackRuleClient({
      token: options.token,
      baseUrl: options.baseUrl,
      etag: refused ? refused.etag : sameReading ? prior?.etag : null,
      etagVariant: refused ? refused.variant : sameReading && priorVariant !== null && readsProbes ? priorVariant.slice(0, -';probes'.length) : priorVariant,
      timeoutMs,
    });
    const res = await client.getRules();
    // A caller that has stopped waiting for this answer (a newer refresh has started) leaves the store as
    // the newer one finds it: nothing read when this one started is written back.
    if (ctx.superseded?.()) return SUPERSEDED;
    await readyForProbeRules(options, res);
    const now = Date.now();
    const scope = { cached: remote, local };
    const keepPrevious = (delivered) => {
      const held = heldRules(options, prior, delivered, scope);
      return fromSource(held.bundle, held.origin, 'update rejected', held.fetchedAt);
    };
    if (res.success && res.notModified && refused) return keepPrevious(refused.delivered);
    if (res.success && res.notModified && prior?.bundle) {
      const etag = res.etag ?? prior.etag ?? null;
      const variant = tagged(res.variant ?? null) ?? prior.variant ?? null;
      store.noteRefused?.(null);
      await store.write(
        { bundle: prior.bundle, etag, variant, fetchedAt: now },
        { revalidated: etag === prior.etag && variant === prior.variant },
      );
      return fromSource(remote(normalizeCached(prior.bundle, options)), 'cache', undefined, now);
    }
    if (res.success && !res.notModified) {
      const verdict = liveUpdateVerdict(res, options, prior?.bundle?.firewall);
      if (verdict.refused.length > 0) {
        reportRejections(verdict.refused, options, 'rule update rejected');
        const delivered = deliveredProbes(res, options, { delivered: standing });
        store.noteRefused?.({ etag: res.etag ?? null, variant: res.variant ?? null, buildId: null, delivered });
        await store.keepProbeState?.(delivered);
        return keepPrevious(delivered);
      }
      if (verdict.unsupported.length > 0) reportUnsupported(verdict.unsupported, options);
      store.noteRefused?.(null);
      const bundle = { ...(await carriedProbes(res, options, prior, standing)), ...normalizeBundle(verdict.accepted, options) };
      await store.write({ bundle, etag: res.etag ?? null, variant: tagged(res.variant ?? null), fetchedAt: now });
      return fromSource(remote(bundle), 'api', undefined, now);
    }
    const held = heldRules(options, prior, standing, scope);
    notify(options.onError, new Error(`rule fetch failed (${res.error ?? 'no usable response'}); ${FELL_BACK[held.origin]}`), 'onError');
    return fromSource(held.bundle, held.origin, res.error ?? 'no usable response', held.fetchedAt);
  }
  // No live source configured, so the bundle IS the source and cannot be behind one. That says nothing
  // about whether a coordinate in it still describes the running source: supplying a rule locally
  // establishes intent, not freshness. A build-scoped rule here enforces only when it names this very
  // map, or when the caller has taken responsibility with `trustLocalRuleScope`.
  if (options.rules) {
    const identity = buildIdentity(options);
    const bundle = normalizeBundle(options.rules, options);
    const fetchedAt = bundledFetchedAt(options.rules);
    if (options.trustLocalRuleScope === true) return fromSource(bundle, 'bundled', undefined, fetchedAt);

    return fromSource(
      withScopedDryRun(bundle, identity.id, identity.reason ?? 'these rules name a different map', options),
      'bundled',
      undefined,
      fetchedAt,
    );
  }

  return fromSource(emptyBundle(), 'empty');
}

// Every rule path (live fetch, cache, bundled fallback) funnels through here, so this is where the
// delivered policy is VALIDATED before the engine ever executes it: bounded rule count / conditions /
// nesting / pattern length, known phases + actions. A rule that fails is dropped with a reported reason
// (`onRuleRejected`) rather than silently kept — an unenforceable rule must never look enforced.
export function normalizeBundle(b, options = {}) {
  const enforcement = b?.enforcement ?? b?.mode;
  const { bundle: checked, rejected } = validateBundle(
    {
      firewall: Array.isArray(b.firewall) ? b.firewall : [],
      whitelists: Array.isArray(b.whitelists) ? b.whitelists : [],
      whitelist_keys: b.whitelist_keys,
    },
    { allowGlobalWhitelists: options.allowGlobalWhitelists },
  );
  if (rejected.length > 0) {
    const report = options.onRuleRejected;
    if (typeof report === 'function') {
      for (const r of rejected) {
        notify(report, r, 'onRuleRejected');
      }
    } else {
      const sample = rejected.slice(0, 3).map((r) => `${r.id} (${r.reason})`).join('; ');
      // eslint-disable-next-line no-console
      console.warn(
        `[patchstack] ${rejected.length} delivered rule(s) rejected as invalid/oversized and are NOT enforced: ${sample}` +
          (rejected.length > 3 ? ', …' : ''),
      );
    }
  }
  // Experimental probe rules ride along in their own field. They are read only by a guard with probes on,
  // or holding them until instrumented code loads (`HOLD_PROBE_RULES`): otherwise the field is dropped unread,
  // so nothing about probes runs or is reported. They are validated per rule by the probe runtime's rules,
  // and a bundle without them normalises as before.
  // `probes_off: true` switches every probe rule off, whatever else the bundle, the local
  // mode or the environment says: the service's way to stop them everywhere at once.
  const probesOff = b?.probes_off === true;
  const probes = probesOff
    ? { accepted: [], rejected: [] }
    : b?.probes === undefined || !(options.probes || options[HOLD_PROBE_RULES]) ? null : readProbeRules(b.probes, options);
  // Rejections are reported by a guard that runs probe rules; one only holding them says nothing yet, and
  // keeps them (`probes_rejected`) for the rule-state header of the runtime that links them later.
  if (probes && probes.rejected.length > 0 && options.probes) {
    const report = options.onRuleRejected;
    for (const r of probes.rejected) {
      if (typeof report === 'function') notify(report, r, 'onRuleRejected');
    }
  }
  return {
    firewall: checked.firewall,
    whitelists: checked.whitelists,
    whitelist_keys: checked.whitelist_keys,
    ...(enforcement === 'block' || enforcement === 'dry-run' ? { enforcement } : {}),
    ...(probes ? { probes: probes.accepted } : {}),
    // The probe rules refused here, `{ id, reason }`, so the guard's rule-state header names them too.
    ...(probes && probes.rejected.length > 0 ? { probes_rejected: probes.rejected } : {}),
    ...(probesOff ? { probes_off: true } : {}),
    // The service's opt-in to the outbound-call screen (see the runtime's `egress`), kept only when it is on.
    ...(b?.egress_enabled === true ? { egress_enabled: true } : {}),
    // The site's own hostnames and values for probe rules, kept only when they read as such.
    ...((options.probes || options[HOLD_PROBE_RULES]) && b?.site !== undefined && siteFieldProblem(b.site) === null
      ? { site: b.site } : {}),
  };
}

/**
 * The probe rules validated by the probe runtime's validator (`resolveRules` loads it before it reads a
 * bundle that carries any). Where it could not be loaded they cannot be validated, so none is kept, and
 * that is said rather than passed over.
 */
function readProbeRules(rules, options) {
  const validate = probeRuleValidator();
  if (validate) return validate(rules);
  notify(options.onError, new Error('Patchstack: probe rules were not read, as the probe rule validator could not be loaded'), 'onError');
  return null;
}

export function emptyBundle() {
  return { firewall: [], whitelists: [], whitelist_keys: {} };
}
