// The probe state an accepted update keeps where it has no `probes` field. Loaded only by a guard that
// reads probe rules, on such an update, so it weighs nothing on a guard's startup.

/**
 * An accepted update without a `probes` field says nothing about probe rules, as a server that does not
 * deliver them answers (`probes: []` is what withdraws them). The guard keeps the probe rules it runs,
 * their refusals, the switch and the site values: those it holds now (`heldRules`, with the newest probe
 * state accepted with a refused update over them). They are cached with the update's request rules, so
 * every path that reads the cache keeps them too: a 304, an outage, a restart and the startup reader. A
 * `site` the update sends wins over the one kept. Null where nothing is held.
 */
export function carriedProbes(options, prior, standing, heldRules) {
  // Only what probe rules need is read again, and nothing is said twice: it was said as it was read first.
  const quiet = { ...options, rules: probeView(options.rules), onRuleRejected: () => {}, onError: () => {} };
  const held = heldRules(quiet, prior?.bundle ? { ...prior, bundle: probeView(prior.bundle) } : prior, standing).bundle;
  const carried = {};
  for (const key of ['probes', 'probes_rejected', 'probes_off', 'site']) {
    if (held[key] !== undefined) carried[key] = held[key];
  }
  return Object.keys(carried).length > 0 ? carried : null;
}

/** A bundle with its request rules left out, for reading only its probe rules. */
function probeView(b) {
  return b && typeof b === 'object' ? { ...b, firewall: [], whitelists: [], whitelist_keys: {} } : b;
}
