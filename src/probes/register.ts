// `node --import @patchstack/connect/probes/register app.js`
//
// Instruments the application's dependencies as Node loads them, with every probe dormant. Probe rules
// arrive through the protection created with `probes: true`, or through `activateProbeRules` directly.
// What it instruments comes from `PATCHSTACK_PROBES_INCLUDE` / `_EXCLUDE` or the `probes` object of
// `.patchstackrc.json` (see settings.ts); `PATCHSTACK_PROBES_RETURN=1` also compiles return-value probes
// in. Where that includes the Next.js server, its request seam is installed too (see next-server.ts).
import { installNextServerSeam } from './next-server.js';
import { installProbeHooks } from './node-hooks.js';
import { instrumentsNextServer, probeSettings } from './settings.js';

const settings = probeSettings();
for (const problem of settings.problems) console.warn(`[patchstack] dormant probes: ${problem}`);
const result = installProbeHooks({ include: settings.include, exclude: settings.exclude, returnProbes: settings.returnProbes });
if (!result.installed) console.warn(`[patchstack] dormant probes are not installed: ${result.reason}`);
else if (instrumentsNextServer(settings)) installNextServerSeam();
