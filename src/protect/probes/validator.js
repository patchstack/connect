// The probe rule validator as a guard loads it on its own (see `load.js`): a guard that holds probe rules
// with no instrumented code to run them validates them as they arrive, without loading the rest of the
// probe runtime.
import { validateProbeRules } from './rules.js';

/** `validateProbeRules`, for the loader: `{ accepted, rejected }` for a list of delivered probe rules. */
export function validateHeldProbeRules(rules) {
  return validateProbeRules(rules);
}
