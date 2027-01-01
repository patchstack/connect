'use strict';

// The self-test's canary for `probes-start.cjs`: the installed one, where Connect ships and it carries a
// probe. Without it the self-test has nothing to call and says nothing.
let canary = {};
try {
  const installed = require('@patchstack/connect/probe-canary');
  if (String(installed.patchstackProbeCanary).includes('$ps')) canary = installed;
} catch {
  // Pruned, or not in this deployment.
}
module.exports = canary;
