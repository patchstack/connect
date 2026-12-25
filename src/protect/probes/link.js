// Connects a protection created with `probes` to the probe runtime: every rule bundle the guard applies —
// at startup and on each refresh — replaces this protection's probe rules, and the guard's mode decides
// whether a `block` rule may block. Several protections in one process each keep their own rules; the
// runtime applies them together.
//
// Part of every guard: the probe runtime itself is loaded only when it is used (see `load.js`).
import { notify } from '../notify.js';
import { instrumentedCodePresent, probesSwitchedOff } from './core.js';
import { afterProbeRuntimeLoads, probeRuntime } from './load.js';
import { PROBE_CONTRACT_VERSION } from './probe-version.js';
import { currentRegistry } from './stub.js';
import { environmentValue, switchSetting } from './switch.js';

/** Sent on rule fetches while probes are installed and enabled: the probe rule format this guard reads. */
export const PROBE_CAPABILITY = PROBE_CONTRACT_VERSION;

/** One detection per rule and probe in this window; later violations in it are counted into the next one. */
export const PROBE_DETECTION_INTERVAL_MS = 60_000;
const MAX_THROTTLED = 4096;
/** The activation state header stays well under common header size limits. */
const MAX_STATE_CHARS = 2048;
/** With probe events logged, at most this many lines a minute; the rest are counted into the next line. */
const LOG_LINES_PER_MINUTE = 60;

/** `PATCHSTACK_PROBES_LOG=1` (or `on`, `true`, `yes`): log every probe event in the application's own log. */
function logFromEnvironment() {
  return switchSetting('PATCHSTACK_PROBES_LOG', environmentValue('PATCHSTACK_PROBES_LOG'), false);
}

/** One line for a probe event: what the rule did, to which call, and in which request. */
export function describeProbeEvent(event) {
  let verb = event.blocked ? 'blocked' : event.action === 'block' ? 'would block' : 'flagged';
  if (event.inconclusive) verb = event.blocked ? 'blocked, as its check could not finish,' : 'could not finish checking, so let through,';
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

/**
 * The capability to claim on a rule fetch, or null while probes are switched off. Claimed with no
 * instrumented module loaded too: the guard can run probe rules once instrumented code loads, and the
 * coverage header says how many modules there are, so the service can say a rebuild is needed. The value
 * is the contract alone, so it names which rules this guard can be sent and nothing that changes per fetch.
 */
export function probeCapability() {
  return probesSwitchedOff() ? null : PROBE_CAPABILITY;
}

/** FNV-1a over the text, as 8 hex digits: stable across runtimes, with no crypto API needed. */
function digest(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * What instrumented code this process has loaded, for the rule fetch: `modules=N;packages=K;digest=…;
 * list=a@1.0.0,b@2.1.0`, the list cut to a bound (`truncated=1`) while the digest covers all of it; with
 * none, `modules=0;reason=…`. `list: false` leaves the names out (a guard that opted out of reporting);
 * the counts and the digest still let the service tell one build from another. `legacy=N` counts modules
 * an earlier version instrumented, and `blockonly=N` modules the build left out of its patch set: the
 * probes of either take no patch rules until a rebuild. Null while probes are switched off.
 * Per-fetch state, never a capability. Installs nothing where no instrumented code has loaded.
 */
export function probeCoverage({ list: withList = true, site: siteSources = null } = {}) {
  if (probesSwitchedOff()) return null;
  if (!instrumentedCodePresent()) return 'modules=0;reason=no-instrumented-code';
  let found = null;
  try {
    const ps = probeRuntime();
    found = ps && typeof ps.coverage === 'function' ? ps.coverage() : null;
  } catch {
    found = null;
  }
  if (!found) return 'modules=0;reason=no-runtime';
  if (found.modules === 0) return 'modules=0;reason=no-instrumented-code';
  const all = found.packages.join(',');
  // Which sources gave the site's hostnames and values (`site=bundle+vercel`), or `site=none`: with none, a
  // check on `$site.hosts` stays inconclusive, and the dashboard can ask for the domain.
  // A guard passes the sources it would merge now (`site`); otherwise those of the last rules applied.
  const sources = Array.isArray(siteSources) ? siteSources : found.site;
  const site = Array.isArray(sources) && sources.length > 0 ? sources.map((x) => String(x).replace(/[^A-Za-z0-9:_-]/g, '')).join('+') : 'none';
  const head = `modules=${found.modules};packages=${found.packages.length};digest=${digest(all)}${found.legacy > 0 ? `;legacy=${found.legacy}` : ''}${found.blockOnly > 0 ? `;blockonly=${found.blockOnly}` : ''};site=${site}`;
  if (!withList) return head;
  const entries = found.packages.map((p) => encodeURIComponent(p).replace(/%40/g, '@'));
  const room = MAX_STATE_CHARS - head.length - ';list='.length - ';truncated=1'.length;
  const kept = [];
  let used = 0;
  for (const entry of entries) {
    if (used + entry.length + (kept.length > 0 ? 1 : 0) > room) break;
    used += entry.length + (kept.length > 0 ? 1 : 0);
    kept.push(entry);
  }
  return `${head};list=${kept.join(',')}${kept.length < entries.length ? ';truncated=1' : ''}`;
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

/** The owners of the probe rules a guard applies as its module loads, before its protection exists. */
const STARTUP_OWNER = 'startup';
const STARTUP_PATCH_OWNER = 'startup-patch';
/** Startup events kept for the protection that takes the rules over, which reports them as its own. */
const STARTUP_EVENTS = 64;
let startupEvents = [];
// The startup rules waiting for the runtime to load, until it lands or a protection takes over.
let startupPending = null;

/**
 * The `configuration` and `patch` rules of the newest bundle given: the last that is a rules bundle at
 * all, as the protection itself prefers the bundle it fetched to the one it shipped with, so a rule
 * withdrawn since is not applied from an older copy. The first bundle of a list is the shipped one: its
 * patch rules only report.
 */
function startupRules(bundles) {
  const list = Array.isArray(bundles) ? bundles : [bundles];
  for (let i = list.length - 1; i >= 0; i--) {
    const bundle = list[i];
    if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.firewall)) continue;
    if (bundle.probes_off === true) return [];
    const rules = Array.isArray(bundle.probes) ? bundle.probes : [];
    const kept = rules.filter((rule) => rule && typeof rule === 'object' && (rule.action === 'configuration' || rule.action === 'patch'));
    // The first bundle of a list is the one shipped with the build (a lone bundle applies as given). A
    // patch rule withdrawn or switched off since
    // must not change calls on a cold start before the first refresh, so from it patch rules only report.
    return Array.isArray(bundles) && i === 0 ? kept.map((rule) => (rule.action === 'patch' && rule.mode !== 'monitor' ? { ...rule, mode: 'monitor' } : rule)) : kept;
  }
  return [];
}

/**
 * Apply the `configuration` and `patch` probe rules a guard already holds — from the last bundle it
 * fetched, else its bundled rules — as its module loads. The protection is built on the first request,
 * after the application has set itself up; a rule about a setting or an object the application makes at
 * startup (a trusted proxy range, a verifier built from a key) would see nothing by then.
 *   - Configuration rules only report.
 *   - Patch rules from a fetched bundle change calls from here, in each rule's own mode; those from the
 *     shipped bundle (the first of a list) only report until the protection fetches. Not in dry-run either
 *     (`options.mode` other than "block", or `PATCHSTACK_MODE=dry-run`), where they only report. A patch
 *     never stops a call, so it is safe outside a request.
 *   - Block rules wait for the protection, with its mode and options: a block here could stop the
 *     application starting.
 * The first protection that links takes them over, and reports what they found as its own; one that
 * applies no probe rules ends them. Where no protection is ever built, they stay on.
 *
 * They apply at once where the probe runtime is loaded or can be loaded without waiting (an installed
 * runtime, the CommonJS build, the ES module build on Node); otherwise as soon as it has loaded, unless a
 * protection has taken over by then. Never throws; false where nothing applies.
 */
export function startProbeRules(bundles, options = {}) {
  try {
    if (links.size > 0 || linkedProbeOwners() > 0) return false;
    const rules = startupRules(bundles);
    if (rules.length === 0 || probesSwitchedOff()) return false;
    // As the protection will decide it: the environment, then the site's enforcement setting in the newest
    // bundle that has one, then the caller's mode, else block, as the scaffolded guards pass it (a
    // `createProtection` given no mode runs in dry-run, where its probe rules only report).
    const env = environmentValue('PATCHSTACK_MODE');
    const set = [...(Array.isArray(bundles) ? bundles : [])].reverse().find((b) => b?.enforcement === 'block' || b?.enforcement === 'dry-run')?.enforcement;
    const mode = env === 'block' || env === 'dry-run' ? env : set ?? (options?.mode === 'dry-run' ? 'dry-run' : 'block');
    const ps = probeRuntime();
    if (ps) return applyStartupRules(ps, rules, mode);
    const pending = {};
    startupPending = pending;
    afterProbeRuntimeLoads(() => {
      if (startupPending !== pending) return;
      startupPending = null;
      if (links.size > 0 || linkedProbeOwners() > 0) return;
      const loaded = probeRuntime({ load: false });
      if (loaded) applyStartupRules(loaded, rules, mode);
    });
    return true;
  } catch {
    return false;
  }
}

function applyStartupRules(ps, rules, mode) {
  try {
    if (ps.status()?.disabled) return false;
    const said = new Set();
    startupEvents = [];
    const startupLink = {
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
    };
    links.set(STARTUP_OWNER, startupLink);
    links.set(STARTUP_PATCH_OWNER, startupLink);
    ps.configure({ reportWithOwner: dispatchReport, onError: dispatchError });
    ps.activate(rules.filter((rule) => rule.action === 'configuration'), { owner: STARTUP_OWNER, forceMonitor: true, reportEveryMs: 0 });
    ps.activate(rules.filter((rule) => rule.action === 'patch'), { owner: STARTUP_PATCH_OWNER, forceMonitor: mode !== 'block', reportEveryMs: 0 });
    return true;
  } catch {
    return false;
  }
}

/** End the startup probe rules; the events they raised go to `take`, when given. */
export function endStartupProbes(take) {
  // Startup rules still waiting for the runtime never apply.
  startupPending = null;
  // Nothing started here: nothing to end, and no runtime to install for it.
  if (!links.has(STARTUP_OWNER)) return;
  try {
    const ps = probeRuntime({ load: false });
    ps?.activate([], { owner: STARTUP_OWNER });
    ps?.activate([], { owner: STARTUP_PATCH_OWNER });
  } catch {
    // No runtime: nothing was started.
  }
  const events = startupEvents;
  startupEvents = [];
  links.delete(STARTUP_OWNER);
  links.delete(STARTUP_PATCH_OWNER);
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
 * @param {{ onError?: (error: Error) => void, record?: (detection: object) => void, now?: () => number }} hooks
 */
export function linkProbes(config, { onError, record, now = Date.now } = {}) {
  // The caller loads the runtime first (`loadProbeRuntime`); where it is not loaded, nothing is linked.
  const ps = probeRuntime();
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

  countLink(ps, 1);
  links.set(owner, {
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
  if (ps) {
    ps.configure({
      reportWithOwner: dispatchReport,
      onError: dispatchError,
      ...(config && typeof config === 'object' && config.manifest !== undefined ? { manifest: config.manifest } : {}),
    });
  }

  return {
    apply(rules, mode, { site, trustProxy } = {}) {
      if (!ps) return last;
      // The site's values and the proxy trust come before the rules that read them.
      try {
        const trust = typeof trustProxy === 'boolean' || typeof trustProxy === 'function';
        if (site || trust) ps.configure({ ...(site ? { site } : {}), ...(trust ? { trustProxy } : {}) });
      } catch {
        // A runtime without them leaves checks that need them inconclusive.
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
      if (ps) ps.activate([], { owner });
      if (links.delete(owner)) countLink(ps, -1);
      last = { active: [], pending: [], uninstrumented: [], unaffected: [], missing: [], rejected: [], unsupported: [] };
    },
  };
}
