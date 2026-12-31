// The part of the probe link every guard evaluates at startup and that linking a protection shares: the
// table of links on the shared probe registry, the end of the startup probe rules, and what a rule fetch
// claims. The startup probe rules themselves are in `link-startup.js`, and linking a protection
// (`linkProbes`) in `link-protection.js`, which a guard loads with the probe runtime, only where it links
// probes. `link.js` exports all three.
import { instrumentedCodePresent, probesSwitchedOff } from './core.js';
import { probeRuntime } from './load.js';
import { PROBE_CONTRACT_VERSION } from './probe-version.js';
import { currentRegistry } from './stub.js';
import { recordedSelfTest } from './self-test.js';
import { recordedStaleness } from './staleness.js';
import { startState } from './start-state.js';

/** Sent on rule fetches while probes are installed and enabled: the probe rule format this guard reads. */
export const PROBE_CAPABILITY = PROBE_CONTRACT_VERSION;

/** The activation state header stays well under common header size limits. */
const MAX_STATE_CHARS = 2048;

/** One line for a probe event (see `state.js`): an event comes from the runtime, so it is installed. */
export function describeEvent(event) {
  const ps = probeRuntime({ load: false });
  return typeof ps?.describeEvent === 'function' ? ps.describeEvent(event) : `[patchstack] probe rule ${event.ruleId} ${event.probe}`;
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
 * the counts and the digest still let the service tell one build from another. `selftest=` and `stale=`
 * are the probe self-test's result and the stale package count, once known. `legacy=N` counts modules
 * an earlier version instrumented, and `blockonly=N` modules the build left out of its patch set: the
 * probes of either take no patch rules until a rebuild. `sourceread=N` counts modules with functions left
 * without a probe because the file reads their source text (the probe map lists them). `start=self` says that
 * no guard runs here, so request rules do not apply (`self-start.js`). Null while probes
 * are switched off.
 * Per-fetch state, never a capability. Installs nothing where no instrumented code has loaded.
 */
export function probeCoverage({ list: withList = true, site: siteSources = null } = {}) {
  if (probesSwitchedOff()) return null;
  // The probe self-test (`selftest=working|partial|not_instrumented|hooks_missing`) once the guard ran it, and how
  // many instrumented packages changed or were added on disk since `probes instrument` ran (`stale=N`).
  const selfTest = recordedSelfTest();
  const staleness = recordedStaleness();
  // And how many packages loaded before the guard's load-time hooks went in, with no probes (`preloaded=N`).
  const preloaded = globalThis[Symbol.for('@patchstack/connect.probesPreloaded')];
  // And how many packages the probe rules target loaded without probes (`unprobed_rule_pkgs=N`).
  const unprobed = globalThis[Symbol.for('@patchstack/connect.unprobedRulePackages')];
  const proof = `${selfTest !== null ? `;selftest=${selfTest}` : ''}${staleness !== null ? `;stale=${staleness.stale + staleness.missing}` : ''}${typeof preloaded === 'number' ? `;preloaded=${preloaded}` : ''}${typeof unprobed === 'number' ? `;unprobed_rule_pkgs=${unprobed}` : ''}${startState().stop !== null ? ';start=self' : ''}`;
  if (!instrumentedCodePresent()) return `modules=0;reason=no-instrumented-code${proof}`;
  let found = null;
  try {
    const ps = probeRuntime();
    found = ps && typeof ps.coverage === 'function' ? ps.coverage() : null;
  } catch {
    found = null;
  }
  if (!found) return `modules=0;reason=no-runtime${proof}`;
  if (found.modules === 0) return `modules=0;reason=no-instrumented-code${proof}`;
  const all = found.packages.join(',');
  // Which sources gave the site's hostnames and values (`site=bundle+vercel`), or `site=none`: with none, a
  // check on `$site.hosts` stays inconclusive, and the dashboard can ask for the domain.
  // A guard passes the sources it would merge now (`site`); otherwise those of the last rules applied.
  const sources = Array.isArray(siteSources) ? siteSources : found.site;
  const site = Array.isArray(sources) && sources.length > 0 ? sources.map((x) => String(x).replace(/[^A-Za-z0-9:_-]/g, '')).join('+') : 'none';
  const head = `modules=${found.modules};packages=${found.packages.length};digest=${digest(all)}${found.legacy > 0 ? `;legacy=${found.legacy}` : ''}${found.blockOnly > 0 ? `;blockonly=${found.blockOnly}` : ''}${found.sourceRead > 0 ? `;sourceread=${found.sourceRead}` : ''}${proof};site=${site}`;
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

/** The owners of the probe rules a guard applies as its module loads, before its protection exists. */
export const STARTUP_OWNER = 'startup';
export const STARTUP_PATCH_OWNER = 'startup-patch';

/**
 * The links of every copy of this module in the global scope, on the shared probe registry: bundlers can
 * load this module more than once (an instrumentation bundle and a route bundle each carry a copy), and the
 * runtime that applies the rules of every copy is one. The table is the shape copies of any version share:
 * a Map of every link by owner, `{ report(event), error(error), config? }` (an event goes to the link whose
 * rule raised it, an error to all, whichever copy configured the runtime last; `config`, the `site` and
 * `trustProxy` the link gave, see `configureShared`), the startup rules under
 * `startup` and `startup-patch`, every other owner a linked protection; its `next`, the last owner number
 * handed out, so owner ids are unique in the process; while there are any, `pending`, the startup rules
 * waiting for the runtime to load, until it lands or a protection of any copy takes over; and `started`,
 * once startup rules have applied or a protection has linked in the process.
 * Before instrumented code has made a registry, a copy keeps a table of its own.
 */
const LINKS = Symbol.for('@patchstack/connect.probeLinks');
let ownLinks;

/** The table on `registry`, made there with `make`; this copy's own where there is no registry yet. */
export function linkTable(registry, make) {
  // A symbol key: never among the registry's enumerable names.
  if (make && registry && !(registry[LINKS] instanceof Map)) registry[LINKS] = Object.assign(new Map(), { next: 0 });
  const table = registry?.[LINKS];
  return table instanceof Map ? table : (ownLinks ??= Object.assign(new Map(), { next: 0 }));
}

/**
 * How many protections have linked to the probe runtime in this global scope and not stopped, counted on
 * the shared registry, so every copy of this module sees the same count. Not the one that started itself
 * without a guard: a guard takes its rules over.
 */
export function linkedProbeOwners() {
  let count = 0;
  for (const [owner, link] of linkTable(currentRegistry())) if (owner !== STARTUP_OWNER && owner !== STARTUP_PATCH_OWNER && link?.selfStarted !== true) count++;
  return count;
}

/**
 * Where the startup and deferred paths here, which never throw, put what they caught: nowhere unless set.
 * Each copy has its own; for tests, which would otherwise see a path that failed only as one that did nothing.
 */
let linkFault = null;
export function onProbeLinkFault(fn) {
  linkFault = typeof fn === 'function' ? fn : null;
}
export function fault(error) {
  try {
    linkFault?.(error);
  } catch {
    // Never changes what the guard does.
  }
}

/**
 * The site and proxy trust the runtime holds, one of each for the whole process: those of the last link on
 * `table` that gave any (its `config`), so a link's own go with it. With none, no site and no trusted proxy.
 */
export function configureShared(ps, table) {
  const configs = [...new Set(table.values())].map((link) => link?.config).filter(Boolean);
  const { site, trustProxy } = configs.at(-1) ?? {};
  ps.configure({ site: site ?? { hosts: [], values: {}, sources: [] }, trustProxy: trustProxy ?? false });
}

/** Routes the runtime's events and errors through `table`, to the links of every copy that shares it. */
export function configureLinks(ps, table, options) {
  ps.configure({
    reportWithOwner: (event, owner) => table.get(owner)?.report(event),
    onError: (error) => {
      for (const link of table.values()) link.error(error);
    },
    ...options,
  });
}

/** End the startup probe rules; the events they raised go to `take`, when given. */
export function endStartupProbes(take) {
  const table = linkTable(currentRegistry());
  // Startup rules still waiting for the runtime never apply: those waiting on the shared registry, and
  // those this copy left waiting on its own table before instrumented code made the registry.
  table.pending = null;
  if (ownLinks) ownLinks.pending = null;
  // Nothing started, or another protection took them over already: nothing to end, and no runtime to
  // install for it. Off the table first, so they end once whichever copies take over.
  const startup = table.get(STARTUP_OWNER);
  if (!startup) return;
  table.delete(STARTUP_OWNER);
  table.delete(STARTUP_PATCH_OWNER);
  try {
    const ps = probeRuntime({ load: false });
    if (ps) {
      ps.activate([], { owner: STARTUP_OWNER });
      ps.activate([], { owner: STARTUP_PATCH_OWNER });
      // What the startup rules configured goes with them.
      if (startup.config) configureShared(ps, table);
    }
  } catch (error) {
    fault(error);
  }
  if (typeof take === 'function' && Array.isArray(startup.events)) for (const event of startup.events) take(event);
}
