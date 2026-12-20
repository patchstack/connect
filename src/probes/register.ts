// `node --import @patchstack/connect/probes/register app.js`
//
// Instruments the application's dependencies as Node loads them, with every probe dormant. Probe rules
// arrive through the protection created with `probes: true`, or through `activateProbeRules` directly.
// `PATCHSTACK_PROBES_RETURN=1` also compiles return-value probes in.
import { installProbeHooks } from './node-hooks.js';

const result = installProbeHooks({ returnProbes: process.env.PATCHSTACK_PROBES_RETURN === '1' });
if (!result.installed) console.warn(`[patchstack] dormant probes are not installed: ${result.reason}`);
