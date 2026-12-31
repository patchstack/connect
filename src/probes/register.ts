// `node --import @patchstack/connect/probes/register app.js`
//
// Instruments the application's dependencies as Node loads them, with every probe dormant. Probe rules
// arrive through the protection created with `probes: true`, or through `activateProbeRules` directly.
// What it instruments comes from `PATCHSTACK_PROBES_INCLUDE` / `_EXCLUDE` or the `probes` object of
// `.patchstackrc.json` (see settings.ts); `PATCHSTACK_PROBES_RETURN=1` also compiles return-value probes
// in, and `PATCHSTACK_PROBES_PATCH_SITES` says which files get patch sites. The Node HTTP server seam is installed too (see next-server.ts), so each request and upgrade runs
// as a probe request whatever framework serves it. Without a guard, the probe rules start themselves.
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { notePreloadHooks } from './guard.js';
import { installNodeServerSeam } from './next-server.js';
import { installProbeHooks } from './node-hooks.js';
import { probeSettings } from './settings.js';

const settings = probeSettings();
for (const problem of settings.problems) console.warn(`[patchstack] dormant probes: ${problem}`);
const result = installProbeHooks({ include: settings.include, exclude: settings.exclude, returnProbes: settings.returnProbes, patchSites: settings.patchSites });
if (!result.installed) console.warn(`[patchstack] dormant probes are not installed: ${result.reason}`);
else {
  // The guard installs no hooks of its own, and hands the packages its probe rules target to these.
  notePreloadHooks();
  installNodeServerSeam();
  startWithServer();
}

/**
 * Where no guard runs the probe rules, they start with the first connection to a server of this process, as
 * the code `probes instrument` writes does (`startSource` in `protect/probes/stub.js`).
 */
function startWithServer(): void {
  const names = ['net.server.socket', 'http.server.request.start'];
  const heard = (message: unknown): void => {
    const { server, socket } = message as { server?: EventEmitter; socket?: { server?: EventEmitter } };
    const from = server ?? socket?.server;
    if (!from || from.listenerCount('request') + from.listenerCount('upgrade') === 0) return;
    for (const name of names) unsubscribe(name, heard);
    try {
      (createRequire(import.meta.url)('./probes-start.cjs') as { start(): boolean }).start();
    } catch {
      // The probes wait for a guard, as before.
    }
  };
  for (const name of names) subscribe(name, heard);
}
