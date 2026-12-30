// The edge build's `startup.js` (see `scripts/build-edge.mjs`): the same export, none of the code. An edge
// runtime has no rule cache to read as a module loads and no generated guard that calls this; probe rules
// apply when the protection is built.
export function startGuardProbeRules() {
  return false;
}
