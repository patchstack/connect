// The rule contract as `rule-contract.json` publishes it: the request rule contract from contract.js and,
// from 2.15, the probe rule schema under `probes`.
//
// Apart from contract.js on purpose. Every guard loads contract.js to validate the rules it is sent, and the
// probe schema is read only with the probe runtime: imported there, it would be in the code every guard
// loads.
//
// It publishes the probe schema whole, prose included (`probe-contract-document.js`): the module the
// runtime imports (`probe-contract.js`) carries the fields the runtime reads and none of the descriptions.
// Scripts and tests load this module, never a guard.
import { PROBE_CONTRACT_DOCUMENT } from '../probes/probe-contract-document.js';
import { ruleContract } from './contract.js';

/**
 * The probe rule schema as the contract publishes it: the probe contract without its own `version`, which
 * is the rule contract's, and without the note on how its source file is generated.
 */
export function probeRuleSchema() {
  const { $comment: _comment, version: _version, ...schema } = PROBE_CONTRACT_DOCUMENT;
  return JSON.parse(JSON.stringify(schema));
}

/** The whole published contract, for `rule-contract.json` and for a consumer to load. */
export function publishedRuleContract() {
  return {
    ...ruleContract(),
    // Rules of the probe kind, for dependencies instrumented with dormant probes. They travel in the rule
    // bundle field the schema names, apart from `firewall`, and a guard that does not read them ignores it.
    probes: probeRuleSchema(),
  };
}
