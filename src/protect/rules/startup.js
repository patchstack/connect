// The probe rules a generated guard applies as its module loads, read as its protection will read them.
//
// A guard is imported on the application's startup path, before its protection exists, and probe rules about
// settings or objects the application makes at startup must be on by then (see `startProbeRules`). What it
// applies is what the protection would fall back to with the source out of reach: the cached envelope for
// the configured source only, the newest probe state it accepted (its `probes_off` too) over the rules kept
// beside it, else the bundled rules; the same store and resolution code (`readEnvelopeNow`,
// `heldProbeRules`), so a restart without the network after a switch does not bring probe rules back. The
// site's hostnames and values are configured before any rule applies, so `$site` checks resolve.
//
// Synchronous and Node-only in what it reads (`process.getBuiltinModule`): elsewhere it holds the bundled
// rules alone. Nothing here is reached by a guard that does not call it, so it costs a bundled edge guard
// nothing.
import { probesSwitchedOff } from '../probes/core.js';
import { startProbeRules, startProbeRulesAfter } from '../probes/link-startup.js';
import { loadProbeRuleValidator } from '../probes/load.js';
import { localSite, mergeSite, platformHosts, siteConfigIn } from '../probes/site-merge.js';
import { heldProbeRules } from './source.js';
import { nodeBuiltin } from './store.js';

/**
 * Apply the `configuration` and `patch` probe rules a generated guard holds, as its module loads, given the
 * options it builds its protection with (`siteUuid` or `token`, `rules`, `cacheDir`, `mode`, and the site
 * options). Never throws; false where nothing applies.
 *
 * @param {object} [options] the guard's `createProtection` options
 */
export function startGuardProbeRules(options = {}) {
  try {
    if (probesSwitchedOff()) return false;
    const opts = options && typeof options === 'object' ? options : {};
    // As the protection decides it (`startProbeRules` reads the environment and the bundle first): a
    // protection given no mode runs in dry-run.
    const mode = opts.mode === 'block' ? 'block' : 'dry-run';
    const start = (bundle) => ({ bundles: bundle, options: { mode, site: siteOf(opts, bundle) } });
    const held = heldProbeRules(opts);
    // Not where the probe state held says probes are off: the switch stops the transform too.
    if (held?.probes_off !== true) installLoadTimeHooks();
    if (held) {
      const now = start(held);
      return startProbeRules(now.bundles, now.options);
    }
    // The probe rules held must be validated as they are read, and the validator is still loading.
    return startProbeRulesAfter(loadProbeRuleValidator(), () => {
      const later = heldProbeRules(opts);
      return later ? start(later) : null;
    });
  } catch {
    return false;
  }
}

/**
 * The load-time hooks for the dependencies the server loads after its guard (`probes-guard.cjs` beside this
 * build, `src/probes/guard.ts`), so a server started with plain `node` gets its dependencies' probes even
 * where no install or build script ran. Only from the package's own Node builds: from the sources, a bundle
 * that moved this file or a failure, the server starts without them.
 */
function installLoadTimeHooks() {
  try {
    const module = nodeBuiltin('node:module');
    const base = typeof __filename === 'string' ? __filename : import.meta.url;
    if (module && typeof base === 'string') module.createRequire(base)('./probes-guard.cjs');
  } catch {
    // Without them: probes come from the build plugin or `probes instrument`, where those ran.
  }
}

/** The merged site for the held rules, as the protection merges it; null where no probe rule is held. */
function siteOf(options, bundle) {
  if (!Array.isArray(bundle?.probes) || bundle.probes.length === 0) return null;
  const env = nodeEnv();
  return mergeSite({
    bundle: bundle.site ?? null,
    platform: platformHosts(env),
    local: localSite(options, siteConfigIn(nodeBuiltin('node:fs'), nodeBuiltin('node:path'), workingDirectory(options)), env),
  });
}

function nodeEnv() {
  try {
    return typeof process !== 'undefined' ? process.env : undefined;
  } catch {
    return undefined;
  }
}

function workingDirectory(options) {
  if (options.cwd !== undefined) return options.cwd;
  try {
    return typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : undefined;
  } catch {
    return undefined;
  }
}
