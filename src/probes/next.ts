// `node --import @patchstack/connect/probes/next`, for `next start` (through NODE_OPTIONS) and a
// standalone build's `server.js`.
//
// The Next.js preload: the load-time hooks with the Next.js profile (`profile:nextjs`) added to the
// default set, and the Next.js server's request seam, which runs each request and upgrade as a probe
// request and answers a block with 403. `PATCHSTACK_PROBES_INCLUDE` / `_EXCLUDE` and `.patchstackrc.json`
// replace the include list as for `@patchstack/connect/probes/register`.
import { installNodeServerSeam } from './next-server.js';
import { installProbeHooks } from './node-hooks.js';
import { probeSettings } from './settings.js';

const settings = probeSettings();
for (const problem of settings.problems) console.warn(`[patchstack] dormant probes: ${problem}`);
const include = settings.include ?? ['*', 'profile:nextjs'];
const result = installProbeHooks({ include, exclude: settings.exclude, returnProbes: settings.returnProbes, patchSites: settings.patchSites });
if (!result.installed) console.warn(`[patchstack] dormant probes are not installed: ${result.reason}`);
// The seam also serves probe rules on code instrumented some other way (on disk), so it goes in either way.
installNodeServerSeam();
