// The probe rules a guard applies as its module loads, before its protection exists (see `link.js`).
import { probesSwitchedOff } from './core.js';
import {
  configureLinks,
  configureShared,
  describeEvent,
  fault,
  linkTable,
  STARTUP_OWNER,
  STARTUP_PATCH_OWNER,
} from './link-table.js';
import { afterProbeRuntimeLoads, probeRuntime } from './load.js';
import { currentRegistry } from './stub.js';
import { environmentValue } from './switch.js';

/** Startup events kept for the protection that takes the rules over, which reports them as its own. */
const STARTUP_EVENTS = 64;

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
 *
 * `options.site`, the merged site (`mergeSite`), is configured before any of them applies, so a check on
 * `$site.hosts` or `$site.<name>` reads it from the start.
 */
export function startProbeRules(bundles, options = {}) {
  try {
    if (linkTable(currentRegistry()).size > 0) return false;
    const rules = startupRules(bundles);
    if (rules.length === 0 || probesSwitchedOff()) return false;
    // As the protection will decide it: the environment, then the site's enforcement setting in the newest
    // bundle that has one, then the caller's mode, else block, as the scaffolded guards pass it (a
    // `createProtection` given no mode runs in dry-run, where its probe rules only report).
    const env = environmentValue('PATCHSTACK_MODE');
    const set = [...(Array.isArray(bundles) ? bundles : [bundles])].reverse().find((b) => b?.enforcement === 'block' || b?.enforcement === 'dry-run')?.enforcement;
    const mode = env === 'block' || env === 'dry-run' ? env : set ?? (options?.mode === 'dry-run' ? 'dry-run' : 'block');
    const site = startupSite(options?.site);
    const ps = probeRuntime();
    if (ps) return applyStartupRules(ps, rules, mode, site);
    // Waiting on the shared registry (where instrumented code made one), so a protection of any copy that
    // takes over first cancels them.
    const table = linkTable(currentRegistry(), true);
    const pending = {};
    table.pending = pending;
    afterProbeRuntimeLoads(() => {
      if (table.pending !== pending) return;
      table.pending = null;
      if (linkTable(currentRegistry()).size > 0) return;
      const loaded = probeRuntime({ load: false });
      if (loaded) applyStartupRules(loaded, rules, mode, site);
    });
    return true;
  } catch (error) {
    fault(error);
    return false;
  }
}

/**
 * Start the startup probe rules `read()` gives once `ready` settles, as `startProbeRules` does, unless a
 * protection has taken over or ended them by then (`endStartupProbes`). For a guard whose rules can only be
 * read once something has loaded. Never throws.
 */
export function startProbeRulesAfter(ready, read) {
  try {
    // Waiting on the shared table, as `startProbeRules` waits for the runtime: a protection of any copy
    // that links or ends the startup rules first cancels them.
    const table = linkTable(currentRegistry(), true);
    if (table.size > 0) return false;
    const pending = {};
    table.pending = pending;
    Promise.resolve(ready).then(
      () => {
        if (table.pending !== pending) return;
        table.pending = null;
        try {
          const later = read();
          if (later) startProbeRules(later.bundles, later.options);
        } catch (error) {
          fault(error);
        }
      },
      () => {
        if (table.pending === pending) table.pending = null;
      },
    );
    return true;
  } catch (error) {
    fault(error);
    return false;
  }
}

/** The merged site as `configure` takes it, or null. */
function startupSite(site) {
  return site && typeof site === 'object' && Array.isArray(site.hosts) && site.values && typeof site.values === 'object'
    ? { hosts: site.hosts, values: site.values, sources: Array.isArray(site.sources) ? site.sources : [] }
    : null;
}

function applyStartupRules(ps, rules, mode, site = null) {
  try {
    if (ps.status()?.disabled) return false;
    const said = new Set();
    const events = [];
    const startupLink = {
      // Read by whichever copy's protection takes the startup rules over.
      events,
      report(event) {
        if (events.length < STARTUP_EVENTS) events.push(event);
        // What a configuration rule finds is said in the application's log at once, as a linked
        // protection says it.
        const key = `${event.ruleId}\u0000${event.probe}`;
        if (event.unsafeConfiguration && !said.has(key) && said.size < 1000) {
          said.add(key);
          console.warn(describeEvent(event));
        }
      },
      error: () => {},
      // The site the startup rules read, theirs until they end (`configureShared`).
      ...(site ? { config: { site } } : {}),
    };
    const table = linkTable(ps, true);
    // Held from the start only the first time startup rules apply in the process, by any copy: applied
    // again later (after they ended), packages loaded before them have run without them.
    const held = table.started !== true;
    table.started = true;
    table.set(STARTUP_OWNER, startupLink);
    table.set(STARTUP_PATCH_OWNER, startupLink);
    configureLinks(ps, table, {});
    // The site's hostnames and values come before the rules that read them.
    if (site) configureShared(ps, table);
    // The process starts with these rules, in these forms: none needs a restart (`heldAtStart`).
    ps.activate(rules.filter((rule) => rule.action === 'configuration'), { owner: STARTUP_OWNER, forceMonitor: true, reportEveryMs: 0, heldAtStart: held });
    ps.activate(rules.filter((rule) => rule.action === 'patch'), { owner: STARTUP_PATCH_OWNER, forceMonitor: mode !== 'block', reportEveryMs: 0, heldAtStart: held });
    return true;
  } catch (error) {
    fault(error);
    return false;
  }
}
