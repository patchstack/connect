// The part of the probe link every guard evaluates at startup and that linking a protection shares: the
// table of links on the shared probe registry, the end of the startup probe rules, and what a rule fetch
// claims. The startup probe rules themselves are in `link-startup.js`, and linking a protection
// (`linkProbes`) in `link-protection.js`, which a guard loads with the probe runtime, only where it links
// probes. `link.js` exports all three.
import { instrumentedCodePresent, probesSwitchedOff } from './core.js';
import { probeRuntime } from './load.js';
import { PROBE_CONTRACT_VERSION } from './probe-version.js';
import { currentRegistry } from './stub.js';

/** Sent on rule fetches while probes are installed and enabled: the probe rule format this guard reads. */
export const PROBE_CAPABILITY = PROBE_CONTRACT_VERSION;

/** The activation state header stays well under common header size limits. */
export const MAX_STATE_CHARS = 2048;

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
 * the shared registry, so every copy of this module sees the same count.
 */
export function linkedProbeOwners() {
  let count = 0;
  for (const owner of linkTable(currentRegistry()).keys()) if (owner !== STARTUP_OWNER && owner !== STARTUP_PATCH_OWNER) count++;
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
