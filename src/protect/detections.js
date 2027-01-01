import { pulseFetch } from '../pulse-token.js';
import { ACTIONS } from './rules/contract.js';
import { clientIpFields } from './client-ip.js';
import { outsideRender } from './outside-render.js';
import { wallClock } from './clock.js';
import { monotonicNow } from './engine/rule-request.js';
import { readRuleParameters, ruleParameters } from './rule-parameters.js';
import { isSafeOrigin } from './safe-origin.js';

/**
 * Detection reporter: every rule that fired, whether or not it blocked.
 *
 * Separate from `firewall-log.js`, which posts ENFORCED blocks in the WordPress-compatible shape
 * (`fid`, `request_uri`, `ip`, `user_agent`). That path answers "what did we stop". This one answers a
 * question nothing else could: **what would this rule have stopped**, for a rule that carries
 * `enforcement: dry-run` and therefore blocks nothing.
 *
 * Without it, a rule that is quietly wrong and a rule that is protecting look identical from the
 * outside, because neither produces a block to report.
 *
 * ## The payload is deliberately small
 *
 * `rule_id`, route PATH, the parameters the rule reads, a timestamp, whether it was enforced, the phase,
 * the rule's category and the action it declares, the bundle identity, and the rule's own revision where
 * the bundle carried one. That is enough to count hits per rule, compare them against traffic, and
 * decide whether a rule is wrong.
 *
 * The category and the declared action say what KIND of rule matched, so a redaction and a blocked
 * request are not one number. Both come from the rule and are `null` when it declares neither.
 * Neither is `enforced`: a rule declaring `block` while only observing enforces nothing.
 *
 * It also carries the values of the parameters the matched rule NAMES, under a plan derived from that
 * rule — because counting that a rule fired is not enough to act on it. What may be captured is the
 * rule's own doing: a rule reading the whole request permits nothing, response values are never
 * captured, and raw request bytes need a reviewed opt-in on the rule. Every value is bounded in number
 * and length, and what a bound leaves out is counted, so a short list is never mistaken for a complete
 * one.
 *
 * The user agent is the one exception, and travels whether or not a rule names it.
 * That is so on a request or response detection, where there is a client to attribute. It is part of that baseline, because a
 * detection nobody can attribute is of little use. An EGRESS detection carries no user agent and no
 * client address at all: the call was the application's own, so there is no visitor to attribute it to.
 *
 * What it never carries: **the value of any OTHER parameter the matched rule does not name**, any
 * response value, or the query string's values AS BASELINE METADATA — `route` and `query_keys` describe
 * a URL without disclosing what was in it, while a rule naming `egress.url` captures that URL as the rule
 * read it, which is the rule-scoped policy rather than an exception to it. A channel that reports detections is a different thing from a
 * copy of an application's traffic, and the plan is what keeps the difference.
 *
 * The route is the request PATH; the query travels as parameter NAMES only, because `?token=…` is a
 * value and the rule that fired may never have named it.
 */

const DEFAULT_BASE_URL = 'https://api.patchstack.com/monitor/pulse';
const DEFAULT_FLUSH_MS = 5000;
const MAX_BATCH = 50;
/** Bounded so a detection storm costs memory it cannot grow out of. Oldest go first. */
const MAX_QUEUE = 500;

/**
 * Delivery bounds.
 *
 * A retry exists because the common failure is transient — a restart, a rate limit, a dropped
 * connection — and losing evidence to a five-second outage is avoidable. It is bounded because the
 * failure that is NOT transient must not turn into a loop: after `MAX_ATTEMPTS` the batch is dropped and
 * counted, which is visible, where an unbounded retry would be an app quietly spending itself on a
 * refusing endpoint.
 *
 * Only one send is ever in flight. That keeps memory bounded to the queue plus one batch, keeps the
 * retry sequence unambiguous, and means a slow endpoint applies back pressure to the queue rather than
 * to the number of open sockets.
 */
const MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 1000;
const RETRY_CAP_MS = 30_000;
/**
 * A refusal that will refuse again is terminal; these are the ones worth trying later.
 *
 * Any 5xx counts, not a chosen few. A server error is the endpoint saying the fault is its own, and
 * picking a subset would leave the rest abandoned on the first attempt while the documented contract
 * says a server error is retried — a difference nothing in the output would reveal.
 */
const RETRYABLE_EXPLICIT = new Set([408, 425, 429]);
export function worthRetrying(status) {
  if (status === null) return true; // Unreachable: nothing has said the endpoint is unwilling.

  return RETRYABLE_EXPLICIT.has(status) || (status >= 500 && status <= 599);
}

/**
 * How long one attempt may take before it is abandoned and retried.
 *
 * Only one send is in flight, so a request that never settles would hold that slot for the life of the
 * process: the queue would fill, every later event would be dropped for pressure, and the health
 * counters would show a single attempt that never failed. A hung connection has to look like a failure.
 */
const ATTEMPT_TIMEOUT_MS = 10_000;


/**
 * How long `stop()` will wait for the drain before resolving anyway.
 *
 * A shutdown that waits without a bound is a shutdown that can hang, and a host handling SIGTERM has its
 * own deadline. So the promise resolves either when nothing is outstanding or when this elapses — never
 * later. Waiting is the caller's option, not an obligation: ignoring the promise leaves the old
 * behaviour exactly as it was.
 */
const STOP_BUDGET_MS = 5_000;

/**
 * How long `settle()` keeps an edge host's runtime alive waiting for a report to land before resolving
 * anyway. Shorter than `stop()`'s: this runs per request under `ctx.waitUntil`, whose own ceiling is the
 * real bound, and a report that has not left within one attempt's timeout will travel on the next request.
 */
const SETTLE_BUDGET_MS = 10_000;

/**
 * The shape a category has to have to mean anything to the platform receiving it.
 *
 * No length bound here: the bound is applied separately, so a category that is a real slug and merely
 * too long can be told apart from one that was never a category. Only the first has anything to say
 * about the bound.
 *
 * A slug. `unknown` is excluded because that is the word the platform files an ABSENT class under, so a
 * category spelled that way would be sent as a real class and then counted as a missing one — two
 * spellings of one thing, disagreeing about which they are.
 */
const CATEGORY_PATTERN = /^[a-z][a-z0-9-]*$/;
const RESERVED_CATEGORY = 'unknown';

/**
 * A rule's declared class, as it can be reported.
 *
 * Four outcomes, and the difference between the last two is the point:
 *
 * - absent → `null`, unmarked. The rule declared nothing, which is a true report.
 * - unrecognisable → `null`, unmarked. Not a class this platform has a meaning for, so reporting it
 *   would put arbitrary text where a class belongs — and nothing was lost, which is what the mark is
 *   about.
 * - recognisable but too long → `null`, MARKED. There was a class here and it could not be carried: it
 *   cannot be shortened without becoming a different class, and one sent as a class would be a category
 *   nobody authored, counted beside real ones.
 * - recognisable and short enough → carried as it is.
 *
 * Recognition is tested BEFORE the length, and the order is the whole of what the mark means. Reversed,
 * any long enough run of nonsense is reported as "there was a class here that would not fit" — which is
 * a claim about a class that never existed, and the reader has no way to see it is false. Only a value
 * that would have been carried at a shorter length has anything to say about the bound.
 *
 * Recognition happens here rather than only at the far end. Both sides work from the same contract, and
 * a value the receiver will refuse costs an event's budget to be discarded — while travelling as though
 * it were known, which is the part that misleads: `Uppercase` or `has spaces` would arrive looking like
 * a class and be filed as a missing one.
 *
 * @param {unknown} declared
 * @param {(value: string) => boolean} recognised
 * @returns {{ value: string | null, dropped: boolean }}
 */
function declaredClass(declared, recognised) {
  if (typeof declared !== 'string' || declared === '') return { value: null, dropped: false };
  if (!recognised(declared)) return { value: null, dropped: false };
  if (declared.length > MAX_CLASS_CHARS) return { value: null, dropped: true };

  return { value: declared, dropped: false };
}

/** @param {string} value */
const recognisedCategory = (value) => value !== RESERVED_CATEGORY && CATEGORY_PATTERN.test(value);

/**
 * The actions a rule may declare, from the rule contract this package already enforces.
 *
 * Imported rather than restated: a list written out here would be a second copy of the vocabulary, and
 * the copy that fell behind would file a real action as unrecognisable.
 *
 * @param {string} value
 */
const recognisedAction = (value) => ACTIONS.includes(value);

/**
 * Size bounds, applied per event and per batch.
 *
 * Every field is an identifier rather than traffic, but an identifier can still be long: a route is
 * whatever the application routes, and a broad rule can read many parameters. A capped field carries
 * a `truncated` list naming what was shortened, so a reader can tell a shortened value from a complete
 * one instead of drawing conclusions from a route that looks like a different route.
 */
const MAX_ROUTE_CHARS = 256;
const MAX_PARAMETERS = 25;
const MAX_PARAMETER_CHARS = 64;
/**
 * Identifiers are capped too, and marked when capped.
 *
 * These come from the rule bundle rather than from traffic, so a long one is our own bug rather than an
 * attack — but an event has to be bounded by every field it carries, not by most of them. Marked rather
 * than silently shortened, because a shortened identifier no longer matches the rule it names and a
 * reader must not use it as a key believing it does.
 */
const MAX_IDENTIFIER_CHARS = 256;
/**
 * The bound on a rule's declared class, set by what the platform accepts rather than by what fits.
 *
 * A longer identifier can be shortened and still be useful: a route that was cut is still the route
 * prefix. A class cannot. `secret-exposure` shortened is a different class, and a shortened one sent as
 * a class would be a category nobody authored, counted alongside real ones.
 *
 * So a class beyond the bound is reported as ABSENT and marked, not shortened. The platform would refuse
 * it anyway — sending a value known to be unacceptable only spends the event's budget to have it
 * discarded, and sending a truncated one spends it to have the wrong thing recorded.
 */
const MAX_CLASS_CHARS = 64;

/**
 * The shape an event identity has to have to be reported: 32 lowercase hexadecimal characters.
 *
 * What this establishes is that the value is the SHAPE this guard mints, and no more than that. It is
 * not evidence the value means nothing — a hash of an address or an account name has the same shape, and
 * no check on the value could tell one from a token drawn from randomness. What keeps it meaningless is
 * where it comes from, one function away, and that is not something a consumer can read off the value.
 *
 * It is still worth refusing everything else. A value that is plainly something else — a path, an
 * address, a name — is dropped rather than sent, whatever set it, and the field keeps to one
 * representation: another needs a version or a tag saying so, and a decision about what it may contain.
 */
const EVENT_PATTERN = /^[0-9a-f]{32}$/;

/** An identity as it can be reported, or null when there is nothing reportable. */
function eventIdentity(value) {
  return typeof value === 'string' && EVENT_PATTERN.test(value) ? value : null;
}
/**
 * Bounds re-applied to captured evidence at the wire.
 *
 * Chosen so one worst-case event stays well inside `MAX_BODY_BYTES`: a batch always sends at least one
 * event, so an event that cannot fit could never be delivered at all.
 */
const MAX_CAPTURED_VALUES = 10;
const MAX_CAPTURED_VALUE_CHARS = 512;
/** Query-string parameter NAMES from the request line. Names, never values — see `queryKeysOf`. */
const MAX_QUERY_KEYS = 10;
const MAX_METHOD_CHARS = 16;
/**
 * The body bound, set where a full batch can actually reach it.
 *
 * A bound above anything the other caps allow is not a bound, it is a comment: the count and the field
 * caps together put a full batch of worst-case events over this, so the split is a path traffic reaches
 * rather than a branch nothing can enter. It is also a modest request body, which is the point — an
 * endpoint or proxy that refuses an oversized body would refuse every retry of it too.
 */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * The query string's parameter names, without any of its values.
 *
 * A reviewer needs the shape of the URL that was requested, and the query is where a URL carries values.
 * Sending it verbatim would put the values of parameters the matched rule never named onto the wire —
 * exactly what the capture plan exists to prevent — so what travels is the path plus the NAMES of the
 * query parameters, which describe the request without disclosing what was in it.
 *
 * `total` counts DISTINCT names, matching the deduplicated `keys` it accompanies.
 *
 * @returns {{ keys: string[], total: number }}
 */
export function queryKeysOf(path) {
  if (typeof path !== 'string') return { keys: [], total: 0 };
  const start = path.indexOf('?');
  if (start === -1) return { keys: [], total: 0 };

  let names;
  try {
    // `URLSearchParams`, because that is how the guard itself addresses a query parameter: `+` is a
    // space, percent sequences are decoded, and an invalid one is left as written. Decoding by hand here
    // would report `first+name` for a parameter every rule addresses as `first name` — a name that
    // matches nothing a reviewer could look up.
    names = [...new URLSearchParams(path.slice(start + 1)).keys()];
  } catch {
    return { keys: [], total: 0 };
  }

  const seen = new Set();
  const keys = [];
  for (const name of names) {
    // A parameter with no name addresses nothing, so there is nothing to report.
    if (name === '') continue;
    if (seen.has(name)) continue;
    seen.add(name);
    // Counted past the cap as well as under it, so a reader knows the list is short rather than complete.
    if (keys.length < MAX_QUERY_KEYS) keys.push(name);
  }

  // DISTINCT names, matching the list above: a parameter repeated three times is one name to look up, and
  // a total that counted repeats would not describe the list it accompanies.
  return { keys, total: seen.size };
}

/**
 * Capture, bounded for the wire.
 *
 * The extractor bounds what it takes, but a parameter NAME comes from the rule and rules carry no length
 * limit — so a label alone can carry an event past the body bound, and a batch always sends at least one
 * event. This is the last gate before the wire, so it re-applies every bound rather than trusting whatever
 * produced the capture, and marks what it shortened.
 */
function boundCapture(capture) {
  if (!capture || typeof capture !== 'object' || Array.isArray(capture)) return null;

  const truncated = [];
  // Own properties only, each snapshotted once.
  //
  // A capture is an ordinary object, so a write to `Object.prototype` supplies any field it does not
  // carry itself — and `Object.prototype.raw = { value: … }` would have a plan that permitted nothing
  // transmit that value. Reading each field once also stops a getter answering differently between the
  // check and the send. This guard shields applications against prototype pollution; its own reporting
  // must not be the way one lands.
  const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);

  const declaredPlan = own(capture, 'plan');
  // Validated, not coerced. `String(x)` runs whatever `toString` an object carries, which turns a value
  // this channel refuses into reportable content — and the refusal is the whole point of the type rule.
  const plan = typeof declaredPlan === 'string' ? capText(declaredPlan, MAX_IDENTIFIER_CHARS) : null;
  if (plan === null) return null;
  if (plan.truncated) truncated.push('plan');

  const out = { plan: plan.value };
  // Counted apart, because they mean different things: one says the event was full, the other says the
  // value was not something this channel reports.
  let overCap = 0;
  let rejected = 0;

  const declaredValues = own(capture, 'values');
  if (Array.isArray(declaredValues) && declaredValues.length > 0) {
    const values = [];
    for (const entry of declaredValues) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        rejected += 1;
        continue;
      }
      const declaredParameter = own(entry, 'parameter');
      const text = scalarText(own(entry, 'value'));
      if (typeof declaredParameter !== 'string' || text === null) {
        rejected += 1;
        continue;
      }
      if (values.length >= MAX_CAPTURED_VALUES) {
        overCap += 1;
        continue;
      }

      const label = capText(declaredParameter, MAX_PARAMETER_CHARS);
      const value = capText(text, MAX_CAPTURED_VALUE_CHARS);
      if (label.truncated && !truncated.includes('parameter')) truncated.push('parameter');
      if (value.truncated && !truncated.includes('value')) truncated.push('value');
      values.push({
        parameter: label.value,
        value: value.value,
        ...(own(entry, 'truncated') === true || value.truncated ? { truncated: true } : {}),
      });
    }
    if (overCap > 0) truncated.push('values');
    if (values.length > 0) out.values = values;
  }

  const declaredRaw = own(capture, 'raw');
  if (declaredRaw !== undefined && declaredRaw !== null) {
    const rawValue = declaredRaw && typeof declaredRaw === 'object' ? own(declaredRaw, 'value') : undefined;
    if (typeof rawValue === 'string') {
      const raw = capText(rawValue, MAX_CAPTURED_VALUE_CHARS);
      out.raw = {
        value: raw.value,
        ...(own(declaredRaw, 'truncated') === true || raw.truncated ? { truncated: true } : {}),
      };
    } else {
      // Raw evidence that is not raw evidence is accounted for the same way any refused value is.
      rejected += 1;
    }
  }

  const declaredCount = (key) => {
    const value = own(capture, key);

    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  };
  // What this gate excluded is added to what the producer already excluded, in the matching counter: the
  // documented promise is that a bound's exclusions and a type's refusals are countable separately, and a
  // reader cannot otherwise tell eleven values from two hundred, or a full event from a refused one.
  const totals = {
    omitted: declaredCount('omitted') + overCap,
    unsupported: declaredCount('unsupported') + rejected,
    failed: declaredCount('failed'),
  };
  for (const [key, total] of Object.entries(totals)) {
    if (total > 0) out[key] = total;
  }
  if (own(capture, 'unavailable') === true) out.unavailable = true;
  if (truncated.length > 0) out.truncated = truncated;

  return out;
}

/** A value as text, or null when its type is not one this channel reports. */
function scalarText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);

  return null;
}

/** A per-reporter identity, so idempotency keys from two guards cannot collide. */
function makeInstanceId() {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === 'string' && uuid !== '') return uuid;
  } catch {
    // A runtime without usable web crypto falls through to the counter below.
  }

  return `${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffff).toString(36)}`;
}

/** A field shortened to fit, and whether it had to be. */
function capText(value, limit) {
  const text = typeof value === 'string' ? value : '';

  return text.length > limit ? { value: text.slice(0, limit), truncated: true } : { value: text, truncated: false };
}

/**
 * How long to wait before attempting again.
 *
 * `Retry-After` is honoured when the endpoint sets one, because it is the endpoint saying what it can
 * take — but capped, so a header cannot park a batch indefinitely. Otherwise exponential from
 * `RETRY_BASE_MS` with jitter, so many guards retrying after one shared outage do not return in step.
 */
export function retryDelayMs(attempts, retryAfter, random = Math.random) {
  const advertised = parseRetryAfter(retryAfter);
  if (advertised !== null) return Math.min(advertised, RETRY_CAP_MS);

  const backoff = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_CAP_MS);

  // ±25%, then capped again: jitter applied to a capped value can exceed the cap, so the cap goes last.
  return Math.min(RETRY_CAP_MS, Math.round(backoff * (0.75 + random() * 0.5)));
}

function parseRetryAfter(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;

  return Math.max(0, at - Date.now());
}

const encoder = new TextEncoder();

/** The size of a string on the wire. `length` counts UTF-16 code units, which is not that. */
export function byteLength(text) {
  return encoder.encode(text).length;
}

/**
 * As many events as fit the byte bound, and the rest.
 *
 * The bound is on the REQUEST, so `wrap` builds the body that will actually be sent — envelope, drop
 * count and reporting state included — and it is measured in bytes rather than characters. Measuring the
 * events alone, or measuring `length`, both understate the request: one leaves out the envelope, the
 * other counts a multi-byte character as one. Either would let a body past the bound on the wire while
 * the check reported it as fitting.
 *
 * At least one event always goes, since a batch of none makes no progress and would meet the same bound
 * on every retry.
 */
export function splitToFit(events, maxBytes, wrap = (batch) => ({ detections: batch })) {
  const batch = events.slice();
  const rest = [];
  while (batch.length > 1 && byteLength(JSON.stringify(wrap(batch))) > maxBytes) {
    rest.unshift(batch.pop());
  }

  return [batch, rest];
}

/** A timer that cannot hold a process open: a pending retry must never be why a command does not exit. */
function unattended(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref();

  return timer;
}

/**
 * The rule's own revision, from the served rule.
 *
 * Read off the delivered rule rather than derived: whoever served it knows what document this is, and a
 * value computed here would be this client's opinion of it. Accepts a string or a number, because the two
 * kinds of rule that carry one number their revisions differently.
 *
 * @param {any} rule
 * @returns {string | null}
 */
export function revisionOf(rule) {
  const revision = rule?.source_revision;
  if (typeof revision === 'string' && revision !== '') return revision;
  if (typeof revision === 'number' && Number.isFinite(revision)) return String(revision);

  return null;
}

/**
 * The request path with the query string removed.
 *
 * A path is a route; a query string is data. `/api/preview?url=http://169.254.169.254/` names both the
 * endpoint and the attack payload, and only the first belongs in a counting channel.
 *
 * @param {unknown} path
 * @returns {string | null}
 */
export { ruleParameters };

export function routeOf(path) {
  if (typeof path !== 'string' || path === '') return null;
  const cut = path.search(/[?#]/);

  return cut === -1 ? path : path.slice(0, cut);
}

/**
 * @param {{
 *   siteUuid?: string,
 *   baseUrl?: string,
 *   pulseAuth?: unknown,
 *   rulesEtag?: string | null,
 *   fetchImpl?: typeof fetch,
 *   flushMs?: number,
 *   maxQueue?: number,
 * }} opts
 */
export function createDetectionReporter(opts) {
  const siteUuid = opts.siteUuid ?? (typeof process !== 'undefined' ? process.env?.PATCHSTACK_SITE_UUID : undefined);
  if (!siteUuid) {
    // Nothing to report against. A no-op rather than a throw: reporting is never worth failing a boot.
    // It answers the whole interface, so a caller never has to know which kind it holds.
    return {
      record() {}, flush() {}, settle: () => Promise.resolve(), pending: () => false, sending: () => false, stop: () => Promise.resolve(), setRulesEtag() {}, setCredential() {}, announce() {}, dropped: () => 0,
      health: () => ({
        sent: 0, delivered: 0, failed: 0, dropped: 0, retried: 0, reauthorized: 0, lastDeliveredAt: null,
        capability: { announced: 0, acknowledged: 0, failed: 0, retried: 0, lastAcknowledgedAt: null },
      }),
    };
  }

  const configured = opts.baseUrl ?? (typeof process !== 'undefined' ? process.env?.PATCHSTACK_PULSE_RULES_URL : undefined);
  const baseUrl = typeof configured === 'string' && isSafeOrigin(configured)
    ? configured.replace(/\/$/, '')
    : DEFAULT_BASE_URL;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const flushMs = Number.isFinite(opts.flushMs) && opts.flushMs > 0 ? opts.flushMs : DEFAULT_FLUSH_MS;
  const maxQueue = Number.isFinite(opts.maxQueue) && opts.maxQueue > 0 ? opts.maxQueue : MAX_QUEUE;

  // The bundle identity stamped onto each event. MUTABLE, because the guard's rules are: a refresh
  // hot-swaps the ruleset in place, and a reporter holding the boot-time value would attribute a hit
  // produced by the new bundle to the old one — sending a reviewer to a rule document that is not the
  // one that fired. Updated by the runtime only after an accepted swap (see `setRulesEtag`).
  let rulesEtag = opts.rulesEtag ?? null;

  // Delivery health. The capability declaration says a guard INTENDS to report; these say whether
  // anything arrived. Counts and one timestamp only — a clean app and a broken delivery path are
  // otherwise indistinguishable, and distinguishing them needs no request data at all.
  let sent = 0;
  let delivered = 0;
  let failed = 0;
  let droppedTotal = 0;
  /** @type {string | null} */
  let lastDeliveredAt = null;

  // Capability accounting, kept apart from the event counters above.
  //
  // The event counters are measured in EVENTS. A state announcement carries none, so letting it advance
  // `lastDeliveredAt` or `failed` produces readings that cannot describe any real delivery — `sent: 0`
  // with `failed: 1` — and makes a capability acknowledgement indistinguishable from a delivered
  // detection. They answer different questions and are counted separately.
  let capabilityAnnounced = 0;
  let capabilityAcknowledged = 0;
  let capabilityFailed = 0;
  /** @type {string | null} */
  let lastCapabilityAckAt = null;

  /** @type {Array<Record<string, unknown>>} */
  let queue = [];
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null;
  let stopped = false;
  let dropped = 0;
  let retried = 0;
  let capabilityRetried = 0;
  let flushRequested = false;
  let draining = false;
  /** @type {(() => void) | null} */
  let drainResolve = null;
  /** @type {Promise<void> | null} */
  let drainPromise = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let budgetTimer = null;
  /** Bumped when a drain is terminated, so a late response cannot move a counter after the fact. */
  let epoch = 0;
  let reauthorized = 0;

  // One send at a time, and one batch's worth of state while it runs.
  let sending = false;
  // When the batch in flight must have moved on: its attempt timed out, or its retry begun. The timers that do
  // so end with the request they were set in on some hosts (a Worker), and only the clock tells then.
  let overdueAt = Infinity;

  /**
   * Callers awaiting a quiet reporter — `settle()`, which an edge host uses to keep its runtime alive
   * until a report lands (see `ctx.waitUntil`). Resolved together the moment nothing is in flight, queued
   * or scheduled, and cleared; a per-call timeout also resolves its own, so a host's wait is always
   * bounded whatever the network does.
   *
   * @type {Array<() => void>}
   */
  let settleWaiters = [];
  /** Nothing to send and nothing on the way: the batch a `settle()` was waiting for has been dealt with. */
  const reporterIdle = () =>
    !sending && inFlight === null && retryTimer === null && queue.length === 0 && pendingState === null;
  const notifyIdle = () => {
    if (settleWaiters.length === 0 || !reporterIdle()) return;
    const waiters = settleWaiters;
    settleWaiters = [];
    for (const resolve of waiters) resolve();
  };
  /**
   * @type {{
   *   key: string, events: Array<Record<string, unknown>>, dropped: number,
   *   state: string | null, attempts: number,
   * } | null}
   */
  let inFlight = null;

  /**
   * The newest reporting state not yet declared, and only the newest.
   *
   * States supersede rather than accumulate: what the platform needs is the state this guard is in now,
   * so a queue of them would deliver a history nobody asked for and end by declaring the same thing
   * anyway. A state arriving while a send runs replaces whatever was waiting, and travels with the next
   * send — attached to a batch of events when there is one, alone when there is not.
   *
   * @type {string | null}
   */
  let pendingState = null;
  const instanceId = makeInstanceId();
  let sequence = 0;

  /** Events up to the batch and byte bounds, leaving the rest queued. */
  /** The exact request body for a batch: what is measured is what is sent. */
  const bodyFor = (events, droppedWith, state) => ({
    detections: events,
    // The count of what never made it, sent WITH the batch rather than inferred from a gap: a consumer
    // computing a false-positive rate needs to know its denominator is short, and silence about that
    // would make a truncated sample look like a complete one.
    dropped: droppedWith,
    ...(state !== null ? { reporting_state: state } : {}),
  });

  const takeBatch = (droppedWith, state) => {
    const [batch, rest] = splitToFit(queue.splice(0, MAX_BATCH), MAX_BODY_BYTES, (events) =>
      bodyFor(events, droppedWith, state),
    );
    if (rest.length > 0) queue.unshift(...rest);

    return batch;
  };

  /**
   * The credential exchange's own bound: this reporter's, not the application's.
   *
   * It matches an attempt, because the exchange is a separate request that an attempt's abort signal does
   * not reach — bounded any longer, a token call would hold the single send slot past the point the
   * attempt was meant to end. It must also BE a number: the exchange builds its timeout from this value,
   * and an absent one makes that construction throw, which the exchange reports as "no token" and every
   * site-addressed endpoint then refuses.
   *
   * Deliberately not a knob. Nothing in the public options feeds a value here, so reading one would be a
   * setting a caller cannot set — always undefined, always falling through to a default.
   */
  const authConfig = { pulseAuth: opts.pulseAuth, endpoint: baseUrl, timeoutMs: ATTEMPT_TIMEOUT_MS };
  const detectionsUrl = `${baseUrl}/detections/${encodeURIComponent(siteUuid)}`;

  const post = async (body, key, signal, transport) =>
    // Through the shared Patchstack for JavaScript path, which attaches the token and — on a 401 — discards it and retries
    // once with a fresh one. A cached token can stop being valid before it expires, and the server's
    // refusal is authoritative over our own clock; the batch's own headers, this key included, are
    // carried through both sends, so the redelivery is still recognisable as the same batch.
    pulseFetch(
      authConfig,
      detectionsUrl,
      {
        method: 'POST',
        ...(signal ? { signal } : {}),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': '@patchstack/connect',
          // The same key on every attempt of one batch: an acknowledgement can be lost after the server
          // has already taken the batch, and a redelivery has to be identifiable as the same one.
          'Idempotency-Key': key,
        },
        body: JSON.stringify(body),
      },
      transport,
    );

  /** Give up on the batch in flight, counting what it carried. */
  const abandon = () => {
    if (!inFlight) return;
    failed += inFlight.events.length;
    if (inFlight.state !== null) capabilityFailed += 1;
    inFlight = null;
  };

  const settle = () => {
    if (!inFlight) return;
    if (inFlight.events.length > 0) {
      delivered += inFlight.events.length;
      lastDeliveredAt = new Date().toISOString();
    }
    if (inFlight.state !== null) {
      capabilityAcknowledged += 1;
      lastCapabilityAckAt = new Date().toISOString();
    }
    inFlight = null;
  };

  /**
   * One attempt at the batch in flight, then either done, retried, or given up on.
   *
   * Fail-open throughout: no path here rejects, throws into the caller, or blocks a request. A delivery
   * problem is counted and nothing more.
   */
  const attempt = async () => {
    if (!inFlight) return;
    const mine = epoch;
    sending = true;
    overdueAt = monotonicNow() + ATTEMPT_TIMEOUT_MS;
    inFlight.attempts += 1;
    if (inFlight.attempts > 1) {
      // Counted against whatever the request carries. A state-only request carries no events, so letting
      // it advance the event counter would report retries of deliveries that never happened — the same
      // conflation the delivered/acknowledged split exists to prevent. A request carrying both counts on
      // both, because both were retried.
      if (inFlight.events.length > 0) retried += 1;
      if (inFlight.state !== null) capabilityRetried += 1;
    }

    const body = bodyFor(inFlight.events, inFlight.dropped, inFlight.state);

    let status = null;
    let retryAfter = null;
    // A hung request must look like a failure rather than holding the only send slot forever.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    inFlight.controller = controller;
    // The timeout also settles the attempt itself: a transport that ignores the abort (a fetch a framework
    // holds open) would otherwise keep the only send slot, and every later batch with it, for good.
    let timedOut = null;
    const expired = new Promise((_, reject) => {
      timedOut = reject;
    });
    expired.catch(() => {});
    const timeout = unattended(setTimeout(() => {
      controller?.abort();
      timedOut(new Error('timed out'));
    }, ATTEMPT_TIMEOUT_MS));
    // Owned by the batch, so termination can cancel it. A transport that ignores an abort would otherwise
    // leave this scheduled past the shutdown that already reported itself finished.
    inFlight.timeout = timeout;
    // The credential path may send the same batch twice: once with a token the server refuses, once with
    // a reissued one. That is a redelivery of this batch, so it is counted rather than invisible.
    let sends = 0;
    const counted = (url, init) => {
      if (String(url) === detectionsUrl) {
        sends += 1;
        // Counted as the second send is made, and only while this attempt still owns the numbers. After
        // `terminate()` the health has been reported as final, and a refresh completing later must not
        // move it.
        if (sends > 1 && mine === epoch) reauthorized += 1;
      }

      return fetchImpl(url, init);
    };
    try {
      const delivery = post(body, inFlight.key, controller?.signal, counted);
      const res = await Promise.race([delivery, expired]);
      if (mine !== epoch) return; // the drain was terminated while this was open
      if (res && res.ok) {
        settle();
        if (timeout) clearTimeout(timeout);
        finish();

        return;
      }
      status = typeof res?.status === 'number' ? res.status : 0;
      retryAfter = res?.headers?.get?.('retry-after') ?? null;
    } catch {
      // Unreachable, timed out, or aborted: worth another attempt, since nothing says the endpoint is
      // unwilling. An abort from `stop()` is not retried, because `stopped` closes that path below.
      status = null;
    } finally {
      if (timeout) clearTimeout(timeout);
      // Only if it is still THIS attempt's. On the acknowledged path `settle()` and `finish()` run inside
      // the block above, so by the time this executes `inFlight` can already be the NEXT batch — and
      // clearing its controller would leave that batch with nothing to abort it by.
      if (inFlight && inFlight.controller === controller) {
        inFlight.controller = null;
        inFlight.timeout = null;
      }
    }

    if (mine !== epoch) return;

    const retryable = worthRetrying(status);
    // Not after `stop()`: the guard is going away, and a timer that outlives it would keep a process
    // alive to deliver a report nobody is waiting for.
    if (retryable && inFlight.attempts < MAX_ATTEMPTS && !stopped) {
      const delay = retryDelayMs(inFlight.attempts, retryAfter);
      sending = false;
      overdueAt = monotonicNow() + delay;
      retryTimer = unattended(
        setTimeout(() => {
          retryTimer = null;
          void outsideRender(attempt);
        }, delay),
      );

      return;
    }

    abandon();
    finish();
  };

  /** Whatever accumulated while that send ran. */
  const finish = () => {
    sending = false;
    kick();
    notifyIdle();
  };

  const arm = () => {
    if (!timer) {
      timer = unattended(
        setTimeout(() => {
          timer = null;
          flushRequested = true;
          kick();
        }, flushMs),
      );
    }
  };

  /**
   * Whether there is reason to send NOW, as opposed to reason to send eventually.
   *
   * Without this the buffer would empty every time a send completed, because whatever accumulated during
   * one request would immediately become the next — and the flush interval, which exists so a busy app
   * makes one request instead of fifty, would apply only to the first batch of a guard's life.
   */
  // While draining there is no "eventually": everything left goes now, or is accounted for.
  const due = () => draining || pendingState !== null || queue.length >= MAX_BATCH || flushRequested;

  /**
   * Take the batch in flight up again where the host ended its attempt, or the wait for its retry, with the
   * request it began in: sent again under the same key, or given up on once its attempts are used up.
   */
  const resume = () => {
    if (!inFlight || stopped || monotonicNow() <= overdueAt) return;
    epoch += 1; // what is left of the old attempt no longer counts
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    sending = false;
    if (inFlight.attempts < MAX_ATTEMPTS) void outsideRender(attempt);
    else abandon();
  };

  /** Start a send if one is due and nothing is already in flight; otherwise wait for the interval. */
  const kick = () => {
    resume();
    if (sending || inFlight) return;
    if (typeof fetchImpl !== 'function') {
      // Nothing can be sent, so a drain makes no progress and the queue is accounted for here.
      if (draining) drained();
      notifyIdle();

      return;
    }
    // After `stop()` the only sends are the drain's own. `record` and `announce` also refuse once stopped,
    // so this is the second of two independent refusals rather than the only one — deliberately, because
    // the property it protects is that a torn-down guard opens no connections and arms no timers.
    if (stopped && !draining) return;
    if (queue.length === 0 && pendingState === null) {
      flushRequested = false;
      if (draining) drained();
      notifyIdle();

      return;
    }
    if (!due()) {
      arm();

      return;
    }
    flushRequested = false;

    const droppedWith = dropped;
    dropped = 0;
    droppedTotal += droppedWith;

    const state = pendingState;
    pendingState = null;

    const events = takeBatch(droppedWith, state);
    sent += events.length;
    // Counted where the declaration is committed to a request, so coalesced states count once — the
    // number describes declarations this guard undertook to make, not calls received. A state still
    // waiting when a shutdown ends counts here too, against a matching failure.
    if (state !== null) capabilityAnnounced += 1;

    sequence += 1;
    inFlight = { key: `${instanceId}-${sequence}`, events, dropped: droppedWith, state, attempts: 0 };
    void outsideRender(attempt);
  };

  /**
   * End the drain now, because the shutdown budget is spent.
   *
   * Resolving alone would have been the promise claiming a completion that had not happened: the request
   * would still be open, the queue unaccounted, and later batches free to follow. So the attempt is
   * abandoned and counted, the queue is accounted for, and `epoch` moves — which is what stops a response
   * that lands afterwards from moving any counter, since by then the numbers have already been reported
   * as final.
   */
  const terminate = () => {
    epoch += 1;
    if (inFlight) {
      inFlight.controller?.abort();
      if (inFlight.timeout) clearTimeout(inFlight.timeout);
      failed += inFlight.events.length;
      if (inFlight.state !== null) capabilityFailed += 1;
      inFlight = null;
    }
    // A state that was waiting for a request it will now never get. Counted, because "the platform was
    // not told my final state" is exactly what a reader of these numbers is trying to find out.
    if (pendingState !== null) {
      pendingState = null;
      capabilityAnnounced += 1;
      capabilityFailed += 1;
    }
    sending = false;
    drained();
  };

  /** Nothing left to send: whatever never left is counted rather than forgotten, and the wait ends. */
  const drained = () => {
    draining = false;
    if (queue.length > 0) {
      droppedTotal += queue.length;
      queue = [];
    }
    if (budgetTimer) {
      clearTimeout(budgetTimer);
      budgetTimer = null;
    }
    const resolve = drainResolve;
    drainResolve = null;
    if (resolve) resolve();
  };

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    flushRequested = true;
    kick();
  };

  return {
    /**
     * @param {{
     *   rule?: { id?: string, rule_v2?: unknown },
     *   phase?: string,
     *   mode?: string,
     *   path?: string,
     * }} detection
     */
    record(detection) {
      if (stopped) return;
      const ruleId = detection?.rule?.id;
      if (ruleId === undefined || ruleId === null || ruleId === '') return;

      if (queue.length >= maxQueue) {
        queue.shift();
        dropped++;
      }

      // Capped, with a note of what was capped. Every field is an identifier rather than traffic, but a
      // route is whatever the application routes and a broad rule can read many parameters — and a reader
      // who cannot tell a shortened route from a complete one will read it as a different route.
      // `null` survives: there being no route is not the same as the route being empty, and a cap that
      // turned one into the other would invent a known path where none was established.
      const query = queryKeysOf(detection.path);
      const method = typeof detection.method === 'string' ? capText(detection.method, MAX_METHOD_CHARS) : null;
      const userAgent =
        typeof detection.userAgent === 'string' && detection.userAgent !== ''
          ? capText(detection.userAgent, MAX_IDENTIFIER_CHARS)
          : null;
      const queryKeys = query.keys.map((name) => capText(name, MAX_PARAMETER_CHARS));
      // Computed once: calling the gate twice would let a getter or a proxy answer differently between
      // the check and the send.
      const capture = boundCapture(detection.capture);
      const rawRoute = routeOf(detection.path);
      const route = typeof rawRoute === 'string' ? capText(rawRoute, MAX_ROUTE_CHARS) : { value: rawRoute, truncated: false };
      const { parameters: allParameters, complete: sawEveryParameter } = readRuleParameters(detection.rule);
      const parameters = allParameters.slice(0, MAX_PARAMETERS).map((name) => capText(name, MAX_PARAMETER_CHARS));
      const truncated = [];
      if (route.truncated) truncated.push('route');
      if (method?.truncated) truncated.push('method');
      if (userAgent?.truncated) truncated.push('user_agent');
      if (query.total > queryKeys.length || queryKeys.some((entry) => entry.truncated)) {
        truncated.push('query_keys');
      }
      // Marked when the walk was cut short as well as when this cap shortened the list: an unmarked
      // short list claims the rule reads less than it does.
      if (!sawEveryParameter || allParameters.length > MAX_PARAMETERS || parameters.some((entry) => entry.truncated)) {
        truncated.push('parameters');
      }

      const id = capText(String(ruleId), MAX_IDENTIFIER_CHARS);
      const revision = capText(revisionOf(detection.rule) ?? '', MAX_IDENTIFIER_CHARS);
      const etag = capText(rulesEtag ?? '', MAX_IDENTIFIER_CHARS);
      // Both declared fields come from the RULE, which is the only thing that declares them.
      //
      // A detection also carries a top-level `category` copied from the rule at each site that raises
      // one. Reading that copy would make this report depend on every one of those copies staying
      // right: a site that forgot one, or set it from something else, would report a class the rule
      // does not have — and it would look exactly like a correct report. The rule is the source, so
      // there is nothing to keep in step.
      const classCategory = declaredClass(detection.rule?.category, recognisedCategory);
      const classAction = declaredClass(detection.rule?.action, recognisedAction);
      for (const [name, field] of [
        ['rule_id', id],
        ['rule_revision', revision],
        ['rules_etag', etag],
      ]) {
        if (field.truncated) truncated.push(name);
      }
      // Marked when a class was there and could not be carried, so its absence is never read as a rule
      // that declared nothing.
      for (const [name, field] of [
        ['category', classCategory],
        ['action', classAction],
      ]) {
        if (field.dropped) truncated.push(name);
      }

      queue.push({
        rule_id: id.value,
        route: route.value,
        parameters: parameters.map((entry) => entry.value),
        // Present only when something was shortened, so its absence is not a claim of its own.
        ...(truncated.length > 0 ? { truncated } : {}),
        // Only when parameters were actually left out. Reporting a total because some OTHER field was
        // shortened states that parameters were omitted when none were.
        // Only when the walk saw the whole rule. Shortened by the cap, this is the true total; cut short
        // by the nesting bound, it is the count of what was seen, and sending that as the total states a
        // size nobody established. The mark travels either way, so a short list is always marked as one.
        ...(truncated.includes('parameters') && sawEveryParameter
          ? { parameters_total: allParameters.length }
          : {}),
        method: method === null ? null : method.value,
        // The rest of the URL, as names only. `route` is the path; together they say what was requested
        // without saying what was in it.
        query_keys: queryKeys.map((entry) => entry.value),
        // Present only when the list is short, so its absence is not a claim of its own.
        ...(query.total > queryKeys.length ? { query_keys_total: query.total } : {}),
        // Who asked. Capped, since it is client-supplied text and this is an event with a size bound.
        user_agent: userAgent === null ? null : userAgent.value,
        // What KIND of match this was: which phase it happened in, what class of thing the rule is for,
        // and what the rule DECLARES it does about it.
        //
        // Three separate facts, and none of them is `enforced` below. A rule declaring `block` while
        // observing reports exactly that — `action: 'block'`, `enforced: false` — which is what a
        // dry-run window consists of. Reading either off the other would describe such a window as
        // protection that never happened, or as rules that do nothing.
        //
        // `null` where the rule says nothing, never a guess. A consumer can tell "this rule is for
        // secret exposure" from "we cannot say what this rule is for", and a filled-in value would take
        // that distinction away for the sake of a tidier field.
        phase: detection.phase ?? null,
        // `null` where the rule declared nothing, and also where what it declared could not be carried:
        // both are "we cannot say what this rule is for", which is a different fact from a class we do
        // know, and `truncated` distinguishes the second from the first.
        category: classCategory.value,
        action: classAction.value,
        // Which call this detection belongs to, so a consumer can tell one call two rules saw from two
        // separate calls. Two rules matching one call is the ordinary case — a rule that enforces and a
        // rule that only observes are meant to match the same thing — so without this, adding these up
        // reports one call more than once.
        //
        // Nothing about the request goes into it: it is only ever compared with other identities, so
        // deriving it from the address or the path would carry something about whoever made the request
        // into a place nothing needs it. That is a property of how it is minted, not of its shape.
        event: eventIdentity(detection.event),
        // The state this detection was handled under, which is the whole point: `false` is a rule that
        // saw traffic it would have stopped.
        enforced: detection.mode === 'block',
        rules_etag: rulesEtag === null ? null : etag.value,
        // The revision of THIS rule, as the bundle delivered it. The bundle identity above answers "which
        // bundle", which changes whenever anything in it changes — so it cannot say whether the counts for
        // one rule describe the document that rule has now. Passed through untouched, and null when the
        // bundle carried none.
        rule_revision: revisionOf(detection.rule) === null ? null : revision.value,
        // What the rule was permitted to show, and what it showed. Present only when a plan was derived,
        // which is to say only for a phase that has a reading to derive from.
        ...(capture ? { capture } : {}),
        // The client address and where it came from. `client_ip` is omitted entirely when there is none,
        // so a present-but-empty field cannot read as a failed lookup of a real address; the provenance is
        // always present, because "this could not be established" is the part a reader needs.
        ...clientIpFields({ ip: detection.ip ?? null, source: detection.clientIpSource ?? 'unavailable' }),
        detected_at: new Date(wallClock()).toISOString(),
      });

      // `kick` decides whether this is due now or waits for the interval, so the batch bound and the
      // interval cannot disagree about when a full queue goes out.
      kick();
    },
    flush,
    /** Report with another credential from the next send on: the key was refused while the app runs. */
    setCredential(pulseAuth) {
      authConfig.pulseAuth = pulseAuth;
    },
    /**
     * Whether any recorded detection is still queued for delivery (not yet handed to a send). The request
     * seam uses this to tell a buffer the background flush has not drained — which on a host that freezes
     * between requests is the norm, its timer never firing — from one it has.
     */
    pending: () => queue.length > 0,
    /** Whether a send, or a declaration waiting for one, has not finished: see `deliverReports` in runtime.js. */
    sending: () => inFlight !== null || pendingState !== null,
    /**
     * Resolve once everything recorded so far has been delivered (or given up on), WITHOUT stopping the
     * reporter — the primitive an edge host hands to `ctx.waitUntil` so a serverless runtime stays alive
     * until the report lands instead of being frozen the moment it answers the visitor. On a long-lived
     * runtime nothing calls this; the flush interval delivers on its own.
     *
     * Bounded: a `budgetMs` timeout resolves the wait regardless, so a slow or dead network cannot hold
     * the host's runtime open past what it allows. Anything still queued when the budget elapses is left
     * for the next request's flush — this declines to wait longer, it does not drop. Unlike `stop()` it
     * leaves the reporter running and keeps the queue.
     *
     * @param {number} [budgetMs]
     * @returns {Promise<void>}
     */
    settle(budgetMs = SETTLE_BUDGET_MS) {
      if (stopped) return drainPromise ?? Promise.resolve();
      if (reporterIdle()) return Promise.resolve();

      return new Promise((resolve) => {
        let done = false;
        const finishWait = () => {
          if (done) return;
          done = true;
          resolve();
        };
        settleWaiters.push(finishWait);
        unattended(setTimeout(finishWait, budgetMs));
        // Send what is queued now rather than at the interval, so the wait is for delivery, not for the
        // timer the flush interval exists to impose on a busy app.
        flush();
      });
    },
    /**
     * Tell the platform which reporting state this guard settled on.
     *
     * The state also travels on the rules fetch, but that request is made BEFORE the fetch decides
     * whether the rules are the platform's — so a site booting with an empty cache declares that it holds
     * no managed rules, then receives them. Without this, the corrected state would wait for the next
     * refresh, and a guard with refreshing switched off has none.
     *
     * Goes through the same transport as events, so it inherits the retry, the idempotency key and the
     * single-flight bound. Only the newest state is kept: calling this twice before a send declares the
     * second, because what the platform needs is the state now, not how it got there. A declaration that
     * exhausts its retries is dropped rather than held — the state travels on every rules fetch too, so
     * the next one corrects it.
     *
     * @param {string} state
     */
    announce(state) {
      if (stopped || typeof fetchImpl !== 'function' || typeof state !== 'string') return;
      pendingState = state;
      // Sent on a microtask, so declarations made in the same turn coalesce into one: by the time this
      // runs, `pendingState` holds the last of them. Sending on the call would commit the first state
      // before the second could supersede it, and the platform would be told a state this guard had
      // already left. A second microtask finds nothing pending and does nothing.
      queueMicrotask(() => {
        if (!stopped) kick();
      });
    },
    /**
     * Stop reporting, leaving nothing stranded and nothing scheduled.
     *
     * Three things can be outstanding, and each needs an answer:
     *
     * - a batch waiting on a retry timer — it holds the only send slot, so clearing the timer alone would
     *   leave it neither delivered nor counted. It gets one final attempt, with no retry behind it.
     * - a request in flight — it is aborted, and its completion drains what is left rather than starting
     *   open-ended work.
     * - events still queued — drained a batch at a time, each attempted once.
     *
     * Whatever remains unsent when the drain runs out is counted as dropped, so every recorded event ends
     * up delivered, refused or dropped, and none simply disappears.
     *
     * The drain is asynchronous, so this returns a promise that settles when nothing is outstanding —
     * which a host shutting down can await instead of racing the last batch against process exit. It is
     * best-effort and bounded: a runtime that terminates the process regardless, or a drain slower than
     * `STOP_BUDGET_MS`, still ends the wait. Ignoring the promise behaves exactly as before.
     */
    stop() {
      if (stopped) return drainPromise ?? Promise.resolve();
      stopped = true;
      drainPromise = new Promise((resolve) => {
        drainResolve = resolve;
      });
      budgetTimer = unattended(setTimeout(() => {
        budgetTimer = null;
        terminate();
      }, STOP_BUDGET_MS));
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      draining = true;

      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
        void outsideRender(attempt);

        return drainPromise;
      }
      if (sending) {
        // Its completion continues the drain. Aborting turns a hung request into a failure now rather
        // than a slot held until the process exits.
        inFlight?.controller?.abort();

        return drainPromise;
      }
      flushRequested = true;
      kick();

      return drainPromise;
    },
    /**
     * Point later events at the bundle now running. Called after an ACCEPTED swap only — a rejected
     * or failed refresh keeps the previous rules, so it must keep the previous identity too.
     *
     * Already-queued events are not rewritten: the stamp is taken when an event is recorded, which is
     * the only moment the two are known to agree.
     *
     * @param {string | null | undefined} next
     */
    setRulesEtag(next) {
      rulesEtag = next ?? null;
    },
    dropped: () => dropped,
    /**
     * Delivery health, counted in events: attempted, acknowledged, refused or unreachable, and dropped
     * for queue pressure — plus when a batch was last acknowledged. No request data of any kind.
     */
    health: () => ({
      sent,
      delivered,
      failed,
      dropped: droppedTotal + dropped,
      // Attempts beyond the first, counted in ATTEMPTS rather than events: a path that only ever
      // succeeds on a second try is working, and is worth telling apart from one that never retries.
      retried,
      // Redeliveries the credential path made after a refused token, which are not backoff retries and
      // would otherwise appear nowhere: a rotated or revoked credential is worth seeing as itself.
      reauthorized,
      lastDeliveredAt,
      // Separate, because a capability announcement delivers no events. Reading zero here alongside a
      // non-zero `delivered` is a normal state, and so is the reverse.
      capability: {
        announced: capabilityAnnounced,
        acknowledged: capabilityAcknowledged,
        failed: capabilityFailed,
        retried: capabilityRetried,
        lastAcknowledgedAt: lastCapabilityAckAt,
      },
    }),
  };
}
