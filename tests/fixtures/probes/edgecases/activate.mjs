// The test writes the rules that switch every probe on into rules.mjs; an empty list leaves them dormant.
import { activateProbeRules, configureProbes } from './runtime.mjs';
import { RULES } from './rules.mjs';

configureProbes({ report: () => {}, blockOutsideRequests: true });
if (RULES.length > 0) activateProbeRules(RULES);
