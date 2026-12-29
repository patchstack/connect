// Links a protection to the probe runtime (see `link.js`). Loaded with the runtime, only by a guard that
// links probes: a guard with no instrumented code and no probe rules never evaluates it.
import { notify } from '../notify.js';
import { wallClock } from '../clock.js';
import {
  configureLinks,
  configureShared,
  describeEvent,
  endStartupProbes,
  fault,
  linkTable,
  probeCapability,
} from './link-table.js';
import { probeRuntime } from './load.js';
import { noteProbeRulePackages } from './rule-packages.js';
import { environmentValue, switchSetting } from './switch.js';

/** One detection per rule and probe in this window; later violations in it are counted into the next one. */
export const PROBE_DETECTION_INTERVAL_MS = 60_000;
const MAX_THROTTLED = 4096;
/** With probe events logged, at most this many lines a minute; the rest are counted into the next line. */
const LOG_LINES_PER_MINUTE = 60;

/** `PATCHSTACK_PROBES_LOG=1` (or `on`, `true`, `yes`): log every probe event in the application's own log. */
function logFromEnvironment() {
  return switchSetting('PATCHSTACK_PROBES_LOG', environmentValue('PATCHSTACK_PROBES_LOG'), false);
}

/**
 * @param {true | { onProbe?: (event: object) => void, manifest?: object }} config
 * @param {{ onError?: (error: Error) => void, record?: (detection: object) => void, now?: () => number }} hooks
 */
export function linkProbes(config, { onError, record, now = wallClock } = {}) {
  // The caller loads the runtime first (`loadProbeRuntime`); where it is not loaded, nothing is linked.
  const ps = probeRuntime();
  // Owners are numbered on the shared registry: a protection of another copy never takes this one's id.
  const table = linkTable(ps, true);
  const owner = `protection:${++table.next}`;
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
    console.info(describeEvent(event));
  };
  // An unsafe configuration is said in the application's log once per rule and probe even without logging:
  // it is about the application's setup, which only its owner can change.
  const configurationsSaid = new Set();
  const throttled = new Map();
  let last = { active: [], pending: [], uninstrumented: [], unaffected: [], missing: [], rejected: [], unsupported: [] };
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

  // Linked only with a runtime to link to. With a protection linked the process is past its start: startup
  // rules applied after this one stops are not held from the start (`applyStartupRules`).
  if (ps) table.started = true;
  if (ps) table.set(owner, {
    report(event) {
      try {
        detect(event);
        if (logging) log(event);
        else if ((event.unsafeConfiguration || event.blocked || (event.inconclusive && event.mode === 'block')) && !configurationsSaid.has(`${event.ruleId}\u0000${event.probe}`) && configurationsSaid.size < 1000) {
          // Said once per rule and call even without logging: a block (the 403 the client sees names no
          // rule), and a block rule that could not read what its check needs and let the call through, as
          // the application's owner may want the rule to say `inconclusive: "block"`.
          configurationsSaid.add(`${event.ruleId}\u0000${event.probe}`);
          console.warn(describeEvent(event));
        }
      } catch {
        // Reporting never changes what the call does.
      }
      if (onProbe) notify(onProbe, event, 'onProbe');
    },
    error: (error) => notify(onError, error, 'onError'),
  });
  if (ps) configureLinks(ps, table, config && typeof config === 'object' && config.manifest !== undefined ? { manifest: config.manifest } : {});

  return {
    apply(rules, mode, { site, trustProxy, rejected } = {}) {
      if (!ps) return last;
      // The site's values and the proxy trust come before the rules that read them. This protection's own,
      // kept on its link: the runtime holds the last link's (`configureShared`).
      try {
        const trust = typeof trustProxy === 'boolean' || typeof trustProxy === 'function';
        const link = table.get(owner);
        if (link && (site || trust)) {
          link.config = { ...link.config, ...(site ? { site } : {}), ...(trust ? { trustProxy } : {}) };
          configureShared(ps, table);
        }
      } catch (error) {
        // A runtime without them leaves checks that need them inconclusive.
        fault(error);
      }
      // No probe rules at all (`undefined`) says nothing about them: the ones running stay as they are, and
      // so does what was said about them. Only a list, `[]` too, replaces them.
      if (rules === undefined) return last;
      noteProbeRulePackages(rules);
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
          table.get(owner)?.report(event);
        });
      }
      for (const entry of [...last.rejected, ...last.unsupported]) {
        notify(onError, new Error(`Patchstack probe rule ${entry.id} is not active: ${entry.reason}`), 'onError');
      }
      // Rules refused before they reached the runtime (as the bundle was read), already reported there,
      // are listed with the runtime's own, so the rule-state header names every rule that is not running.
      const before = Array.isArray(rejected) ? rejected.filter((e) => e && typeof e === 'object' && typeof e.id === 'string') : [];
      if (before.length > 0) last = { ...last, rejected: [...before, ...last.rejected] };
      return last;
    },
    /** Run part of a request — a downstream handler — where a blocking probe rule may throw. */
    run(request, fn, ...args) {
      return ps ? ps.runInRequest(request, fn, ...args) : fn(...args);
    },
    /** Run a step of the open request whose caller catches what it throws (an Express layer). */
    dispatch(fn) {
      const frame = ps && typeof ps.requestFrame === 'function' ? ps.requestFrame() : null;
      return frame !== null && typeof ps.resumeRequest === 'function' ? ps.resumeRequest(frame, fn) : fn();
    },
    status: () => probeRuntime({ load: false })?.status() ?? null,
    capability: probeCapability,
    /**
     * Where the delivered probe rules stand now, for the rule fetch: `active`, `uninstrumented` (no
     * instrumented code of the package has loaded: rebuild with probes, or not loaded yet), `unaffected`
     * (the installed version is outside the range), `missing` (the named file has no such function),
     * `pending`, `unsupported` and `rejected`, ids URL-encoded, shortened to a bound. Read at the fetch,
     * so modules loaded since the rules were applied count.
     */
    activationState() {
      if (!ps) return null;
      let now = last;
      try {
        // Rejection is decided when the rules are applied; the rest moves as modules load.
        if (typeof ps.activation === 'function') now = { ...ps.activation(owner), rejected: last.rejected };
      } catch {
        now = last;
      }
      // Written by the runtime's own code (see `state.js`), loaded with it: a guard whose probes never load
      // carries none of it.
      return typeof ps.activationHeader === 'function' ? ps.activationHeader(now) : null;
    },
    detach() {
      // Only this protection's own rules, link and configuration: those of other protections, of any copy,
      // stay.
      const configured = table.get(owner)?.config;
      table.delete(owner);
      if (ps) {
        ps.activate([], { owner });
        try {
          if (configured) configureShared(ps, table);
        } catch (error) {
          fault(error);
        }
      }
      last = { active: [], pending: [], uninstrumented: [], unaffected: [], missing: [], rejected: [], unsupported: [] };
    },
  };
}
