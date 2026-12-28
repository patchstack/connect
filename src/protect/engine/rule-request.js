// What every rules request says about the guard making it, and the rule variant that follows from it.
import { CONTRACT_VERSION } from '../rules/contract.js';
import { CONNECT_VERSION } from '../version.js';

export const RULE_CONTRACT_HEADER = 'X-Patchstack-Rule-Contract';
export const CONNECT_VERSION_HEADER = 'X-Patchstack-Connect-Version';

/**
 * The rule contract and package version this guard runs. Sent on every rules request, so the rules service
 * can leave out a rule written in vocabulary this guard does not know rather than send it to be refused.
 * Neither is a credential or a claim about the site, so neither waits for authentication.
 */
export function ruleRequestHeaders() {
  return { [RULE_CONTRACT_HEADER]: CONTRACT_VERSION, [CONNECT_VERSION_HEADER]: CONNECT_VERSION };
}

// Headers that describe the request rather than which rules it asks for. The build identity is excluded
// because the rule source scopes revalidation by build on its own; the detection state does not change
// which rules are served, and nor do the probe rules' state and the instrumented code's coverage, which
// change with every load and activation. The probe capability (`X-Patchstack-Probes`) does decide which
// rules are served, so it stays in the variant.
const NOT_VARIANT = new Set(['x-patchstack-detections', 'x-patchstack-build', 'x-patchstack-probe-rules', 'x-patchstack-probe-coverage']);

/**
 * Which rules a request asks for: every `X-Patchstack-*` header it carries that can change what the
 * rules service sends back — the capability headers, the rule contract and the package version.
 *
 * Stored beside a cached bundle and compared before revalidating it. An ETag names a bundle, and a bundle
 * built for one set of capabilities is not the bundle a guard with another set would be served; sending
 * that ETag could earn a 304 for rules this guard was never meant to run, or keep it from rules it could.
 * Any header added to the request under the prefix counts unless listed above, so a new capability cannot
 * be forgotten here.
 *
 * @param {Record<string, string>} headers
 * @returns {string}
 */
export function ruleVariant(headers) {
  return Object.entries(headers)
    .filter(([name]) => {
      const lower = name.toLowerCase();
      return lower.startsWith('x-patchstack-') && !NOT_VARIANT.has(lower);
    })
    .map(([name, value]) => `${name.toLowerCase()}=${value}`)
    .sort()
    .join(';');
}

/**
 * Milliseconds from a clock that only moves forward, for deadlines and budgets. A wall-clock step (an NTP
 * correction, a VM resumed with its clock behind) must neither stretch nor collapse a wait.
 */
export function monotonicNow() {
  const perf = globalThis.performance;
  if (perf && typeof perf.now === 'function') return perf.now();

  return Date.now();
}
