// The edge build's `node-servers.js` (see `scripts/build-edge.mjs`): the same exports, none of the code.
// An edge runtime has no Node HTTP server to screen, so the server integrations say so when used.
const nodeOnly = (name) => {
  throw new Error(`[patchstack] ${name}() needs a Node HTTP server and is unavailable on an edge runtime`);
};

export function vitePlugin() {
  return nodeOnly('createVitePlugin');
}

export function createUpgradeScreens() {
  return () => nodeOnly('screenUpgrades');
}

// An edge runtime has no Node server for an early metadata-only pass to front. Should one run anyway,
// nothing is recorded: a later pass evaluates and reports every rule, as a single pass does.
export function createMetadataReports() {
  return { recordMetadataReport() {}, alreadyReportedFor() { return undefined; } };
}
