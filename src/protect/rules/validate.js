// Rule-bundle validation. Delivered rules are POLICY fetched over the network, and the engine executes
// them on every request — so an upstream compromise, a schema drift, or a mistake in the corpus could
// otherwise hand the app unbounded work (a 50k-rule bundle, a 500-deep condition tree, a pathological
// regex) or silently unenforceable junk.
//
// Two principles:
//   1. REJECT, don't silently skip. A rule that fails validation is dropped WITH a reported reason, so
//      an unenforceable rule is visible instead of quietly protecting nothing.
//   2. Bound everything the engine will walk: rule count, conditions per rule, nesting depth, and
//      pattern length. Caps are deliberately far above any real corpus rule.
//
// Fail-open in spirit: validation never throws, and a bundle whose rules are all rejected simply means
// "no rules" (the app keeps serving) — never a crash.

// Vocabulary, shape and bounds all come from the shared contract, so this file and the layers upstream of
// it are checking one description of what the engine runs.
import {
  ACTIONS as CONTRACT_ACTIONS,
  BUILD_SCOPE_PROPERTY,
  LIMITS as CONTRACT_LIMITS,
  PHASES as CONTRACT_PHASES,
  actionProblem,
  conditionShapeProblem,
  isGroup,
  matchProblem,
  mutationsProblem,
  parameterProblem,
  whenProblem,
  nullPropertyProblem,
  rulePropertyProblem,
} from './contract.js';
import { safeRegExp } from '../engine/engine.js';

export const LIMITS = CONTRACT_LIMITS;

const PHASES = new Set(CONTRACT_PHASES);
const ACTIONS = new Set(CONTRACT_ACTIONS);

/**
 * Validate a delivered bundle. Returns `{ bundle, rejected }` where `bundle` contains only rules that
 * passed and `rejected` is `[{ id, reason }]` for everything dropped.
 * @param {object} bundle
 * @returns {{ bundle: object, rejected: Array<{id: string, reason: string}> }}
 */
export function validateBundle(bundle, opts = {}) {
  const rejected = [];
  let omittedRejections = 0;
  const reject = (entry) => {
    if (rejected.length < 100) rejected.push(entry);
    else omittedRejections++;
  };
  const inFirewall = Array.isArray(bundle?.firewall) ? bundle.firewall : [];
  const inWhitelists = Array.isArray(bundle?.whitelists) ? bundle.whitelists : [];
  const bundleBudget = { count: 0 };

  const firewall = [];
  for (const rule of inFirewall.slice(0, LIMITS.maxRules)) {
    const reason = enforceableRuleProblem(rule, bundleBudget);
    if (reason) reject({ id: idOf(rule), reason });
    else firewall.push(rule);
  }
  if (inFirewall.length > LIMITS.maxRules) {
    reject({ id: '(bundle)', reason: `bundle exceeds maxRules (${LIMITS.maxRules})` });
  }

  const whitelists = [];
  for (const wl of inWhitelists.slice(0, LIMITS.maxWhitelists)) {
    // A whitelist SUPPRESSES rules, so a malformed one is a protection risk, not a detection risk.
    // One with no `rule_id` applies to EVERY rule — a single tripped condition disables the whole
    // firewall for that request — so it must be opted into explicitly.
    if (!opts.allowGlobalWhitelists && wl && Array.isArray(wl.rule_v2) && !wl.rule_id) {
      reject({ id: idOf(wl), reason: 'whitelist has no rule_id (would suppress every rule); set allowGlobalWhitelists to permit' });
      continue;
    }
    // A scoped firewall rule can be narrowed to detect-only. A whitelist has no such state: when it
    // matches it suppresses protection. Refuse the property here rather than letting an uncorroborated
    // coordinate disable a rule for another build.
    if (wl && typeof wl === 'object' && BUILD_SCOPE_PROPERTY in wl) {
      reject({ id: idOf(wl), reason: `whitelist may not carry ${BUILD_SCOPE_PROPERTY}` });
      continue;
    }
    const reason = conditionsProblem(wl?.rule_v2, 0, { count: 0 }, bundleBudget);
    if (reason) reject({ id: idOf(wl), reason: `whitelist: ${reason}` });
    else whitelists.push(wl);
  }
  if (inWhitelists.length > LIMITS.maxWhitelists) {
    reject({ id: '(bundle)', reason: `bundle exceeds maxWhitelists (${LIMITS.maxWhitelists})` });
  }

  let whitelistKeys = {};
  if (bundle?.whitelist_keys !== undefined) {
    if (!bundle.whitelist_keys || typeof bundle.whitelist_keys !== 'object' || Array.isArray(bundle.whitelist_keys)) {
      reject({ id: '(bundle)', reason: 'whitelist_keys must be an object' });
    } else {
      const entries = Object.entries(bundle.whitelist_keys);
      if (entries.length > LIMITS.maxMapEntries) {
        reject({ id: '(bundle)', reason: `whitelist_keys has more than ${LIMITS.maxMapEntries} entries` });
      } else {
        const invalid = entries.find(([key, value]) =>
          key.length > LIMITS.maxParameterLength
          || !Array.isArray(value)
          || value.length > LIMITS.maxOperandItems
          || value.some((entry) => typeof entry !== 'string' || entry.length > LIMITS.maxValueLength));
        if (invalid) {
          reject({ id: '(bundle)', reason: `whitelist_keys entry "${invalid[0].slice(0, 64)}" has an unsupported shape` });
        } else {
          whitelistKeys = bundle.whitelist_keys;
        }
      }
    }
  }

  if (omittedRejections > 0) {
    rejected.push({ id: '(bundle)', reason: `${omittedRejections} additional rejected entries omitted` });
  }

  return {
    bundle: { ...bundle, firewall, whitelists, whitelist_keys: whitelistKeys },
    rejected,
  };
}

// The reasons that mean "a name this guard does not know", as opposed to a rule that is malformed or over a
// bound. Anchored at the start, so a whitelist's reason (prefixed `whitelist: `) never matches.
const UNSUPPORTED_VOCABULARY = [
  /^unknown (?:phase|action|match type|parameter source|mutation) "/,
  /^"[^"]+" has no key "/,
  /^when names no supported key /,
];

/**
 * Whether a firewall rule was refused only because it names vocabulary this guard does not know: a phase,
 * action, match type, parameter source, source key, mutation or scope key from a newer rule contract.
 *
 * Such a rule is not broken, it is newer than the guard. Refusing the whole update for it would keep every
 * older guard on its previous rules until the package is upgraded, so a live update drops it alone. Any
 * other reason (a bad shape, a bound exceeded, an unusable pattern) still refuses the whole update.
 *
 * @param {{id: string, reason: string}} rejection
 */
export function isUnsupportedVocabulary(rejection) {
  const reason = typeof rejection?.reason === 'string' ? rejection.reason : '';
  if (rejection?.id === '(bundle)') return false;

  return UNSUPPORTED_VOCABULARY.some((pattern) => pattern.test(reason));
}

function idOf(rule) {
  const id = rule?.id ?? rule?.rule_id;
  if (id === undefined || id === null) return '(unidentified)';
  try {
    return String(id).slice(0, 128);
  } catch {
    return '(unidentified)';
  }
}

/**
 * Why a rule would not be run, or null when it would.
 *
 * Exported because a capture permission depends on it: a permission exists to explain a detection, and a
 * rule this refuses produces none. Capture validity is deliberately not part of the answer — it governs
 * collection, never protection.
 *
 * @returns {string|null} a reason the rule must be dropped, or null when it's acceptable.
 */
export function enforceableRuleProblem(rule, bundleBudget = null) {
  if (!rule || typeof rule !== 'object') return 'not an object';

  // Before anything reads a property: a property that is PRESENT and null is not an omission. Every layer
  // that defaults an absent field would default this one too, so `phase: null` runs on the request phase and
  // a rule authored for egress never fires. Checked first because the checks below default as they read.
  const nullReason = nullPropertyProblem(rule);
  if (nullReason) return nullReason;

  if (rule.phase !== undefined && !PHASES.has(rule.phase)) return `unknown phase "${rule.phase}"`;

  // The action's own properties, not just its name: `set-header` without `set_headers` matches and then
  // does nothing, which reads as a rule that is enforced.
  const actionReason = actionProblem(rule.action, rule);
  if (actionReason) return actionReason;

  // An unrecognised scope key is IGNORED by the engine, so the rule applies to every request — a scope
  // authored to narrow a rule that instead widens it to everything.
  const scopeReason = whenProblem(rule.when);
  if (scopeReason) return scopeReason;

  // The rule-level properties the RUNTIME reads by identity or coercion. `Number(x) > 0` used to stand in
  // for the cap check, and it accepted `Infinity` — which the cap calculation then ignores for not being
  // finite, so the rule validated as "no limit" and delivered the default.
  const propertyReason = rulePropertyProblem(rule);
  if (propertyReason) return propertyReason;

  return conditionsProblem(rule.rule_v2, 0, { count: 0 }, bundleBudget);
}

function conditionsProblem(conditions, depth = 0, ruleBudget = { count: 0 }, bundleBudget = null) {
  if (!Array.isArray(conditions)) return 'rule_v2 must be an array of conditions';
  if (conditions.length === 0) return 'rule_v2 is empty (would never match)';
  if (depth > LIMITS.maxNestingDepth) return `nesting deeper than ${LIMITS.maxNestingDepth}`;
  if (conditions.length > LIMITS.maxConditionsPerRule) {
    return `more than ${LIMITS.maxConditionsPerRule} conditions`;
  }
  for (const c of conditions) {
    ruleBudget.count++;
    if (ruleBudget.count > LIMITS.maxConditionNodesPerRule) {
      return `more than ${LIMITS.maxConditionNodesPerRule} total condition nodes`;
    }
    if (bundleBudget) {
      bundleBudget.count++;
      if (bundleBudget.count > LIMITS.maxConditionNodesPerBundle) {
        return `bundle exceeds ${LIMITS.maxConditionNodesPerBundle} total condition nodes`;
      }
    }
    const shapeReason = conditionShapeProblem(c);
    if (shapeReason) return shapeReason;

    if (isGroup(c)) {
      const nested = conditionsProblem(c.rules, depth + 1, ruleBudget, bundleBudget);
      if (nested) return nested;
      continue; // a group carries no match of its own
    }
    // The vocabulary checks. Without them the only question asked was whether `match.type` was a
    // non-empty string, so an invented source, an invented match type and an invented mutation all passed
    // — and each of them produces a rule that is delivered, counted as protection, and never matches.
    const parameterReason = parameterProblem(c.parameter);
    if (parameterReason) return parameterReason;

    const mutationReason = mutationsProblem(c.mutations);
    if (mutationReason) return mutationReason;

    const matchReason = matchProblem(c.match, c.parameter);
    if (matchReason) return matchReason;

    const m = c.match;
    if (m.type === 'regex') {
      if (typeof m.value !== 'string') return 'regex match.value must be a string';
      if (m.value.length > LIMITS.maxRegexLength) return `regex longer than ${LIMITS.maxRegexLength} chars`;
      if (safeRegExp(m.value) === null) return 'regex is invalid or has an unsafe repetition shape';
    } else if (typeof m.value === 'string' && m.value.length > LIMITS.maxValueLength) {
      return `match.value longer than ${LIMITS.maxValueLength} chars`;
    }
    if (m.type === 'deep_key' && m.key_regex !== undefined) {
      // The key pattern runs on every key name of every request body, so it meets the same bounds as a
      // regex match.
      if (m.key_regex.length > LIMITS.maxRegexLength) return `deep_key key_regex longer than ${LIMITS.maxRegexLength} chars`;
      if (safeRegExp(m.key_regex) === null) return 'deep_key key_regex is invalid or has an unsafe repetition shape';
    }
    if (m.match) {
      // array_key_value nests a sub-match; count it toward depth so a chain can't be unbounded.
      //
      // The PARENT's parameter is carried down. The sub-match has none of its own — it applies to whatever
      // the key path navigated to — so validating it in isolation reported every one of them as a match
      // type missing a parameter, which would have rejected a shipped capability as malformed.
      const nested = conditionsProblem(
        [{ parameter: c.parameter, match: m.match }],
        depth + 1,
        ruleBudget,
        bundleBudget,
      );
      if (nested) return nested;
    }
  }
  return null;
}
