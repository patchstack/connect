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
  else if (event.action === 'patch') verb = event.patched ? 'patched' : event.patchError ? 'could not patch' : 'would patch (monitor mode)';
  else if (event.unsafeConfiguration) verb = 'found an unsafe configuration passed to';
  else if (event.outsideRequest) verb = 'flagged';
  else if (event.action === 'block' && event.mode !== 'block') verb = 'would block (monitor mode)';
  const where = event.request ? ` in ${event.request.method ?? '?'} ${event.request.path ?? '?'}` : '';
  let why = event.outsideRequest ? ', outside a request it could answer, so not blocked' : '';
  if (event.action === 'patch') {
    if (event.patchError) why = `: ${event.patchError}; the call ran unchanged`;
    else if (Array.isArray(event.changes) && event.changes.length > 0) {
      why = `: ${event.changes.slice(0, 4).map((c) => `${c.op} ${c.at} ${c.before} -> ${c.after}`).join('; ')}`;
    }
  }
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

/** The owner of the probe rules a guard applies as its module loads, before its protection exists. */
const STARTUP_OWNER = 'startup';
/** Startup events kept for the protection that takes the rules over, which reports them as its own. */
const STARTUP_EVENTS = 64;
let startupEvents = [];

/**
 * The `configuration` rules of the newest bundle given: the last that is a rules bundle at all, as the
 * protection itself prefers the bundle it fetched to the one it shipped with, so a rule withdrawn since
 * is not applied from an older copy.
 */
function startupRules(bundles) {
  const list = Array.isArray(bundles) ? bundles : [bundles];
  for (let i = list.length - 1; i >= 0; i--) {
    const bundle = list[i];
    if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.firewall)) continue;
    const rules = Array.isArray(bundle.experimental_probes) ? bundle.experimental_probes : [];
    return rules.filter((rule) => rule && typeof rule === 'object' && rule.action === 'configuration');
  }
  return [];
}

/**
 * Apply the `configuration` probe rules a guard already holds — from the last bundle it fetched, else
 * its bundled rules — as its module loads. The protection is built on the first request, after the
 * application has set itself up; a rule about a setting the application makes at startup (a trusted
 * proxy range, a key it loads) would see nothing by then. Only configuration rules start here, and only
 * to report: nothing blocks or changes a call before the protection, with its mode and its options, is
 * built. The first protection that links takes them over, and reports what they found as its own; one
 * that applies no probe rules ends them. Where no protection is ever built, they stay on and keep saying
 * what they find in the application's log. Never throws; false where nothing applied.
 */
export function startProbeRules(bundles) {
  try {
    if (links.size > 0 || linkedProbeOwners() > 0) return false;
    const rules = startupRules(bundles);
    if (rules.length === 0) return false;
    const ps = installProbeRuntime();
    if (!ps || probeStatus()?.disabled) return false;
    const said = new Set();
    startupEvents = [];
    links.set(STARTUP_OWNER, {
      report(event) {
        if (startupEvents.length < STARTUP_EVENTS) startupEvents.push(event);
        // What a configuration rule finds is said in the application's log at once, as a linked
        // protection says it.
        const key = `${event.ruleId}\u0000${event.probe}`;
        if (event.unsafeConfiguration && !said.has(key) && said.size < 1000) {
          said.add(key);
          console.warn(describeProbeEvent(event));
        }
      },
      error: () => {},
    });
    ps.configure({ reportWithOwner: dispatchReport, onError: dispatchError });
    ps.activate(rules, { owner: STARTUP_OWNER, forceMonitor: true, reportEveryMs: 0 });
    return true;
  } catch {
    return false;
  }
}

/** End the startup probe rules; the events they raised go to `take`, when given. */
export function endStartupProbes(take) {
  try {
    installProbeRuntime()?.activate([], { owner: STARTUP_OWNER });
  } catch {
    // No runtime: nothing was started.
  }
  const events = startupEvents;
  startupEvents = [];
  links.delete(STARTUP_OWNER);
  if (typeof take === 'function') for (const event of events) take(event);
}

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
  let tookOver = false;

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
      // A patch changes the call rather than stopping it: a finding of its own kind too.
      rule: event.unsafeConfiguration
        ? { id: event.ruleId, category: 'probe-configuration', action: 'log' }
        : event.action === 'patch'
          ? { id: event.ruleId, category: 'probe-patch', action: 'log' }
          : { id: event.ruleId, category: 'probe', action: event.action },
      phase: 'probe',
      mode: event.blocked || event.patched ? 'block' : 'dry-run',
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
      // This protection's rules are on: the ones its guard applied as it loaded give way, and what they
      // found is reported here.
      if (!tookOver) {
        tookOver = true;
        endStartupProbes((event) => {
          const said = event.unsafeConfiguration ? `${event.ruleId}\u0000${event.probe}` : null;
          if (said) configurationsSaid.add(said);
          links.get(owner)?.report(event);
        });
      }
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
