// Links a protection to the probe runtime (see `link.js`). Loaded with the runtime, only by a guard that
// links probes: a guard with no instrumented code and no probe rules never evaluates it.
import { notify } from '../notify.js';
import {
  configureLinks,
  configureShared,
  describeProbeEvent,
  endStartupProbes,
  fault,
  linkTable,
  MAX_STATE_CHARS,
  probeCapability,
} from './link-table.js';
import { probeRuntime } from './load.js';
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

const TRUNCATED = ';truncated=1';

/**
 * A rule-state header within its bound. `keys` are the header's keys in order: one with `always` is
 * written even with nothing in it (`active=`), any other only when it holds something. `items` are the
 * entries in the order they are kept when the header must be cut: each is one entry (`text`) of `key`, and
 * `also` names the keys that annotate it with the same text (an active id's `restart` and `partial`, a
 * rejected id's `nonlinear`). An entry is kept with all its annotations or not at all, so an id never
 * appears without what is said about it; the first that does not fit ends the header, which then says
 * `;truncated=1`, all within MAX_STATE_CHARS.
 */
export function stateHeader(keys, items) {
  const lists = new Map(keys.map((k) => [k.name, []]));
  const write = () => keys
    .filter((k) => k.always || lists.get(k.name).length > 0)
    .map((k) => `${k.name}=${lists.get(k.name).join(',')}`)
    .join(';');
  for (const item of items) for (const name of [item.key, ...(item.also ?? [])]) lists.get(name).push(item.text);
  const whole = write();
  if (whole.length <= MAX_STATE_CHARS) return whole;
  for (const list of lists.values()) list.length = 0;
  const room = MAX_STATE_CHARS - TRUNCATED.length;
  // The length so far, kept in step with `lists`: a key's first entry adds the key itself where it was not
  // written yet, any later one a comma.
  let length = write().length;
  for (const item of items) {
    let added = 0;
    for (const name of [item.key, ...(item.also ?? [])]) {
      const key = keys.find((k) => k.name === name);
      const empty = lists.get(name).length === 0;
      added += item.text.length + (empty ? (key.always ? 0 : name.length + 2) : 1);
    }
    if (length + added > room) break;
    for (const name of [item.key, ...(item.also ?? [])]) lists.get(name).push(item.text);
    length += added;
  }
  return write() + TRUNCATED;
}

/**
 * @param {true | { onProbe?: (event: object) => void, manifest?: object }} config
 * @param {{ onError?: (error: Error) => void, record?: (detection: object) => void, now?: () => number }} hooks
 */
export function linkProbes(config, { onError, record, now = Date.now } = {}) {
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
    console.info(describeProbeEvent(event));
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
          console.warn(describeProbeEvent(event));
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
    apply(rules, mode, { site, trustProxy } = {}) {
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
      // Half of a surrogate pair cannot be URL-encoded: it is sent as U+FFFD, so one odd id never stops the header.
      const ids = (list) => (list ?? []).map((e) => encodeURIComponent(String(typeof e === 'string' ? e : e.id).replace(/\p{Cs}/gu, '\uFFFD'))).join(',');
      // A rule that needs probes the build did not write (patch sites, return probes) is listed apart, as
      // needing a rebuild, from one this version cannot run at all.
      const unsupported = now.unsupported ?? [];
      const split = {
        ...now,
        unsupported: unsupported.filter((e) => typeof e === 'string' || !e.rebuild),
        rebuild: unsupported.filter((e) => typeof e !== 'string' && e.rebuild),
      };
      // Rules refused for a pattern outside the linear-time subset, named apart (also among `rejected`):
      // the rule needs rewriting, not a newer client. Only when there are any, before `rejected`.
      // Active patch and configuration rules that came after their package loaded (`restart`): they apply
      // to calls from now on, and objects built before keep their state until a restart. Active rules that
      // some loaded copies of their package, in range, run without, or that matched more functions than a
      // rule may probe (`partial`). Each only when there are any, after `active`. A header cut short keeps
      // an id with these together or leaves it out.
      const nonlinear = (now.rejected ?? []).filter((e) => typeof e === 'object' && /linear-time pattern/.test(String(e.reason)));
      const keys = [
        { name: 'active', always: true }, { name: 'restart' }, { name: 'partial' },
        ...['uninstrumented', 'unaffected', 'missing', 'pending', 'rebuild', 'unsupported'].map((name) => ({ name, always: true })),
        { name: 'nonlinear' }, { name: 'rejected', always: true },
      ];
      const annotated = (list, notes) => {
        const sets = notes.map(([name, entries]) => [name, new Set(ids(entries).split(',').filter(Boolean))]);
        return ids(list).split(',').filter(Boolean).map((text) => ({ text, also: sets.filter(([, set]) => set.delete(text)).map(([name]) => name) }));
      };
      const activeNotes = [['restart', now.restart], ['partial', now.partial]];
      const active = annotated(split.active, activeNotes).map((e) => ({ key: 'active', ...e }));
      // An annotation whose id is not among the active ones (it should be) still goes out, after them.
      const strays = activeNotes.flatMap(([name, entries]) => ids(entries).split(',').filter(Boolean)
        .filter((text) => !active.some((e) => e.text === text)).map((text) => ({ key: name, text })));
      const others = ['uninstrumented', 'unaffected', 'missing', 'pending', 'rebuild', 'unsupported']
        .flatMap((key) => ids(split[key]).split(',').filter(Boolean).map((text) => ({ key, text })));
      const rejected = annotated(now.rejected, [['nonlinear', nonlinear]]).map((e) => ({ key: 'rejected', ...e }));
      const text = stateHeader(keys, [...active, ...strays, ...others, ...rejected]);
      return text;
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
