// Preload for the load-time environment in the probe tests: installs the hooks from source.
import { installProbeHooks } from '../../src/probes/node-hooks.js';

const result = installProbeHooks({
  returnProbes: process.env.PS_TEST_RETURN_PROBES === '1',
  // `default` leaves the setting out, as an application's preload does.
  patchSites: process.env.PS_TEST_PATCH_SITES === 'default' ? undefined : process.env.PS_TEST_PATCH_SITES !== '0',
  cacheDir: process.env.PS_TEST_CACHE_DIR || false,
  loader: process.env.PS_TEST_LOADER || undefined,
  include: process.env.PS_TEST_INCLUDE ? JSON.parse(process.env.PS_TEST_INCLUDE) : undefined,
});
if (!result.installed) throw new Error(`probe hooks not installed: ${result.reason}`);
