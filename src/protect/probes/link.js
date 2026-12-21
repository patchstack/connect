// Connects a protection created with `probes` to the probe runtime: every rule bundle the guard applies —
// at startup and on each refresh — replaces this protection's probe rules, and the guard's mode decides
// whether a `block` rule may block. Several protections in one process each keep their own rules; the
// runtime applies them together.
import { notify } from '../notify.js';
import { installProbeRuntime, probeStatus } from './runtime.js';
import { PROBE_CONTRACT } from './probe-contract.js';
import { currentRegistry } from './stub.js';

/** Sent on rule fetches while probes are installed and enabled: the probe rule format this guard reads. */
export const PROBE_CAPABILITY = PROBE_CONTRACT.version;

/** One detection per rule and probe in this window; later violations in it are counted into the next one. */
export const PROBE_DETECTION_INTERVAL_MS = 60_000;
const MAX_THROTTLED = 4096;
/** The activation state header stays well under common header size limits. */
const MAX_STATE_CHARS = 2048;
/** With probe events logged, at most this many lines a minute; the rest are counted into the next line. */
const LOG_LINES_PER_MINUTE = 60;

/** `PATCHSTACK_PROBES_LOG=1` (or `on`, `true`, `yes`): log every probe event in the application's own log. */
function logFromEnvironment() {
  try {
    const value = typeof process !== 'undefined' ? process.env?.PATCHSTACK_PROBES_LOG : undefined;
    return typeof value === 'string' && /^(1|on|true|yes)$/i.test(value.trim());
  } catch {
    return false;
  }
}

/** One line for a probe event: what the rule did, to which call, and in which request. */
export function describeProbeEvent(event) {
  let verb = event.blocked ? 'blocked' : event.action === 'block' ? 'would block' : 'flagged';
  if (event.inconclusive) verb = 'could not finish checking';
  else if (event.unsafeConfiguration) verb = 'found an unsafe configuration passed to';
  else if (event.outsideRequest) verb = 'flagged';
  else if (event.action === 'block' && event.mode !== 'block') verb = 'would block (monitor mode)';
  const where = event.request ? ` in ${event.request.method ?? '?'} ${event.request.path ?? '?'}` : '';
  const why = event.outsideRequest ? ', outside a request it could answer, so not blocked' : '';
  return `[patchstack] probe rule ${event.ruleId} ${verb} ${event.probe}${where}${why}`;
}

/** The capability to claim on a rule fetch, or null while no instrumented module is loaded or probes are off. */
export function probeCapability() {
  const status = probeStatus();
  return status && !status.disabled && status.modules > 0 ? PROBE_CAPABILITY : null;
}

let owners = 0;

/**
 * How many protections have linked to the probe runtime in this global scope and not stopped, counted on
 * the shared registry: bundlers can load this module more than once (Next.js instrumentation and route
 * bundles each carry a copy), and every copy must see the same count.
 */
export function linkedProbeOwners() {
  const count = currentRegistry()?.linkedOwners;
  return typeof count === 'number' && count > 0 ? count : 0;
}

function countLink(ps, delta) {
  if (!ps) return;
  try {
    Object.defineProperty(ps, 'linkedOwners', { value: linkedProbeOwners() + delta, writable: true, configurable: true, enumerable: false });
  } catch {
    // A registry that takes no new property: protections then cannot see each other's links.
  }
}
// Every linked protection, by owner: an event goes to the protection whose rule raised it, an error to all.
const links = new Map();

function dispatchReport(event, owner) {
  links.get(owner)?.report(event);
}

function dispatchError(error) {
  for (const link of links.values()) link.error(error);
}

/**
 * @param {true | { onProbe?: (event: object) => void, manifest?: object }} config
 * @param {{ onError?: (error: Error) => void, record?: (detection: object) => void, now?: () => number, asyncHooks?: object | null }} hooks
 */
export function linkProbes(config, { onError, record, now = Date.now, asyncHooks = null } = {}) {
  const ps = installProbeRuntime();
  if (ps && asyncHooks) ps.useAsyncHooks(asyncHooks);
  const owner = `protection-${++owners}`;
  const onProbe = config && typeof config === 'object' && typeof config.onProbe === 'function' ? config.onProbe : null;
  const logging = (config && typeof config === 'object' && config.log === true) || logFromEnvironment();
  const logged = { since: now(), lines: 0, dropped: 0 };
  // Every event, while logging is on, up to LOG_LINES_PER_MINUTE lines a minute.
  const log = (event) => {
    const t = now();
    if (t - logged.since >= 60_000) {
      if (logged.dropped > 0) console.info(`[patchstack] ${logged.dropped} more probe events in the last minute were not logged`);
      logged.since = t;
      logged.lines = 0;
      logged.dropped = 0;
    }
    if (logged.lines >= LOG_LINES_PER_MINUTE) {
      logged.dropped++;
      return;
    }
    logged.lines++;
    console.info(describeProbeEvent(event));
  };
  // An unsafe configuration is said in the application's log once per rule and probe even without logging:
  // it is about the application's setup, which only its owner can change.
  const configurationsSaid = new Set();
  const throttled = new Map();
  let last = { active: [], pending: [], rejected: [], unsupported: [] };

  // Probe detections travel the detection path request rules use, at most one per rule and probe a minute.
  const detect = (event) => {
    if (typeof record !== 'function') return;
    const key = `${event.ruleId}\u0000${event.probe}`;
    const t = now();
    const seen = throttled.get(key);
    if (seen !== undefined && t - seen < PROBE_DETECTION_INTERVAL_MS) return;
    if (throttled.size >= MAX_THROTTLED) throttled.delete(throttled.keys().next().value);
    throttled.set(key, t);
    record({
      // An unsafe configuration is a finding of its own kind, never a block that did not happen.
      rule: event.unsafeConfiguration ? { id: event.ruleId, category: 'probe-configuration', action: 'log' } : { id: event.ruleId, category: 'probe', action: event.action },
      phase: 'probe',
      mode: event.blocked ? 'block' : 'dry-run',
      method: typeof event.request?.method === 'string' ? event.request.method : null,
      path: typeof event.request?.path === 'string' ? event.request.path : null,
    });
  };

  countLink(ps, 1);
  links.set(owner, {
    report(event) {
      try {
        detect(event);
        if (logging) log(event);
        else if (event.unsafeConfiguration && !configurationsSaid.has(`${event.ruleId}\u0000${event.probe}`) && configurationsSaid.size < 1000) {
          configurationsSaid.add(`${event.ruleId}\u0000${event.probe}`);
          console.warn(describeProbeEvent(event));
        }
      } catch {
        // Reporting never changes what the call does.
      }
      if (onProbe) notify(onProbe, event, 'onProbe');
    },
    error: (error) => notify(onError, error, 'onError'),
  });
  if (ps) {
    ps.configure({
      reportWithOwner: dispatchReport,
      onError: dispatchError,
      ...(config && typeof config === 'object' && config.manifest !== undefined ? { manifest: config.manifest } : {}),
    });
  }

  return {
    apply(rules, mode) {
      if (!ps) return last;
      // A guard in dry-run detects and never blocks; that holds for probes too.
      // Without `onProbe` or logging, events only feed the detection report, one per rule and probe a
      // minute: the runtime then skips building the rest.
      last = ps.activate(Array.isArray(rules) ? rules : [], {
        owner,
        forceMonitor: mode !== 'block',
        reportEveryMs: onProbe || logging ? 0 : PROBE_DETECTION_INTERVAL_MS,
        now,
      });
      for (const entry of [...last.rejected, ...last.unsupported]) {
        notify(onError, new Error(`Patchstack probe rule ${entry.id} is not active: ${entry.reason}`), 'onError');
      }
      return last;
    },
    /** Run part of a request — a downstream handler — where a blocking probe rule may throw. */
    run(request, fn, ...args) {
      return ps ? ps.runInRequest(request, fn, ...args) : fn(...args);
    },
    status: () => probeStatus(),
    capability: probeCapability,
    /**
     * Which delivered probe rules took effect — the package is instrumented and the version matched — for
     * the rule fetch: `active=…;pending=…;unsupported=…;rejected=…`, ids URL-encoded, shortened to a bound.
     */
    activationState() {
      if (!ps) return null;
      const ids = (list) => list.map((e) => encodeURIComponent(typeof e === 'string' ? e : e.id)).join(',');
      const parts = [
        `active=${ids(last.active)}`,
        `pending=${ids(last.pending)}`,
        `unsupported=${ids(last.unsupported)}`,
        `rejected=${ids(last.rejected)}`,
      ];
      let text = parts.join(';');
      if (text.length > MAX_STATE_CHARS) text = `${text.slice(0, MAX_STATE_CHARS).replace(/[,;=][^,;=]*$/, '')};truncated=1`;
      return text;
    },
    detach() {
      if (ps) ps.activate([], { owner });
      if (links.delete(owner)) countLink(ps, -1);
      last = { active: [], pending: [], rejected: [], unsupported: [] };
    },
  };
}
