import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createProtection, type Protection } from '@patchstack/connect/protect';
import { readHostedDeployment } from './deployment-metadata.js';
import { isCanonicalUuid, isCredential, safeRemoteUrl } from './endpoint-policy.js';
import { switchSetting } from './protect/probes/switch.js';

const siteUuid = process.env.PATCHSTACK_SITE_UUID;
const apiKey = process.env.PATCHSTACK_API_KEY;
const mode = process.env.PATCHSTACK_MODE;
const configuredRulesUrl = process.env.PATCHSTACK_PULSE_RULES_URL;
const pulseRulesUrl = safeRemoteUrl(configuredRulesUrl)?.replace(/\/+$/, '');

// A missing secret is logged and the app starts unguarded: stopping it would take the site down.
const site = isCanonicalUuid(siteUuid) && isCredential(apiKey) ? { siteUuid: siteUuid.toLowerCase(), apiKey } : null;
if (site === null) {
  const missing = [...(isCanonicalUuid(siteUuid) ? [] : ['PATCHSTACK_SITE_UUID']), ...(isCredential(apiKey) ? [] : ['a valid PATCHSTACK_API_KEY'])];
  console.error(`[patchstack] the preload needs ${missing.join(' and ')} in the environment: the app starts without Patchstack protection.`);
}
if (mode !== undefined && mode !== 'block' && mode !== 'dry-run') {
  throw new Error('PATCHSTACK_MODE must be block or dry-run.');
}
if (configuredRulesUrl !== undefined && (!pulseRulesUrl || /[?#]/.test(pulseRulesUrl))) {
  throw new Error('PATCHSTACK_PULSE_RULES_URL must be an HTTPS or loopback HTTP base URL without a query or fragment.');
}

// Experimental and opt-in: instrument dependencies with dormant probes as they load, and apply the probe
// rules delivered with the rule bundle. Installed here, before the application's own modules load.
const probes = switchSetting('PATCHSTACK_PROBES', process.env.PATCHSTACK_PROBES, false);
if (probes) {
  const { installProbeHooks } = await import('./probes/node-hooks.js');
  const { probeSettings } = await import('./probes/settings.js');
  // PATCHSTACK_PROBES_INCLUDE / _EXCLUDE / _RETURN / _PATCH_SITES, or the `probes` object of .patchstackrc.json.
  const settings = probeSettings();
  for (const problem of settings.problems) console.warn(`[patchstack] dormant probes: ${problem}`);
  const hooks = installProbeHooks({ include: settings.include, exclude: settings.exclude, returnProbes: settings.returnProbes, patchSites: settings.patchSites });
  if (!hooks.installed) console.warn(`[patchstack] dormant probes are not installed: ${hooks.reason}`);
  else {
    // Every request and upgrade runs as a probe request, whatever framework serves it.
    (await import('./probes/next-server.js')).installNodeServerSeam();
    // The self-test's canary loaded with Connect above, before the hooks: load it again through them, so
    // the self-test calls a copy that carries a probe as the dependencies loading from now on do.
    try {
      const load = createRequire(import.meta.url);
      const file = load.resolve('@patchstack/connect/probe-canary');
      delete load.cache[file];
      const fn = (load(file) as { patchstackProbeCanary?: unknown }).patchstackProbeCanary;
      if (typeof fn === 'function') Object.defineProperty(globalThis, Symbol.for('@patchstack/connect.probeCanary'), { value: fn, configurable: true });
    } catch {
      // The self-test calls the canary Connect loaded.
    }
  }
}

const deploymentFile = process.env.PATCHSTACK_DEPLOYMENT_FILE;
const deployment = deploymentFile === undefined || site === null ? undefined : readHostedDeployment(deploymentFile, site.siteUuid);

// The configured service has its own transport so screening application egress cannot freeze rule updates.
const fetchAtStartup = globalThis.fetch.bind(globalThis);
const serviceFetch: typeof fetch = (input, init) => fetchAtStartup(input, { ...init, redirect: 'error' });

export const protection: Protection = site === null
  // No site: no rules and no service calls, so every request passes.
  ? await createProtection({ rules: { firewall: [] }, mode: 'block', reportManifest: false, probes })
  : await createProtection({
    siteUuid: site.siteUuid,
    buildId: deployment?.buildId,
    manifestChecksum: deployment?.manifestChecksum,
    startupRulesRetry: deployment !== undefined,
    apiKey: site.apiKey,
    pulseAuth: site.apiKey,
    pulseRulesUrl,
    fetchImpl: serviceFetch,
    ruleFetchImpl: serviceFetch,
    mode: mode ?? 'block',
    // `1` screens outbound calls now; left unset, live delivered egress rules with the service's opt-in turn
    // it on (`0` keeps it off).
    egress: process.env.PATCHSTACK_EGRESS === '1' ? true : undefined,
    refreshMs: process.env.PATCHSTACK_ENVIRONMENT === 'sandbox' ? 15_000 : 300_000,
    reportManifest: false,
    cacheDir: join(process.cwd(), '.patchstack'),
    probes,
  });

export const expressProtection = protection.express({ screenResponses: true });
