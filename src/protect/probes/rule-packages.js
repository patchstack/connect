// The packages the probe rules a guard holds or fetched target, handed to the guard's load-time hooks
// (`src/probes/guard.ts`), which instrument them as they load and count those already loaded without
// probes. Nothing where the hooks are not installed.
import { partialSelfTest } from './self-test.js';

const NOTE = Symbol.for('@patchstack/connect.probeRulePackages');

/** Hand the hooks the packages `rules` target. Never throws. */
export function noteProbeRulePackages(rules) {
  try {
    const note = globalThis[NOTE];
    if (typeof note !== 'function' || !Array.isArray(rules)) return;
    const names = [...new Set(rules.map((rule) => rule?.probe?.package).filter((name) => typeof name === 'string' && name !== ''))];
    if (names.length === 0) return;
    if (note(names) > 0) partialSelfTest('probe rules target packages loaded without probes (see the `probes:` line)');
  } catch {
    // The hooks keep what they had.
  }
}
