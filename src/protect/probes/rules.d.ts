/** Packages that ship their code in build chunks whose file names carry a content hash. */
export declare const HASHED_CHUNK_PACKAGES: readonly string[];
/** The parts of a file name that stay the same across builds, or null when it carries no content hash. */
export declare function hashedFileStem(file: unknown): string | null;
/** Whether a rule's `probe.file` names a module's file; a hashed chunk matches under any hash and extension. */
export declare function probeFileMatches(ruleFile: string, moduleFile: string): boolean;
/** Advice about a usable probe rule: targets that break with the next release of the package. */
export declare function probeRuleWarnings(rule: unknown): string[];
/** What finds a target's functions: its fingerprint where it gives one, else its function name. */
export declare function probeTargetKey(target: unknown): { fingerprint: string } | { function: string } | null;
/** How the functions two targets bind compare, by function name and fingerprint: see probe-target-overlap.json. */
export declare function probeTargetRelation(a: unknown, b: unknown): 'same' | 'disjoint' | 'overlap';
export declare function checkCostVaries(check: unknown): boolean;
/** Why a probe rule cannot be used, or null. */
export declare function probeRuleProblem(rule: unknown): string | null;
/** Split delivered probe rules into the usable ones and the rejected, with reasons. Never throws. */
export declare function validateProbeRules(rules: unknown): { accepted: object[]; rejected: Array<{ id: string; reason: string }> };
/** What `probes lint` holds against a rule the runtime would take: errors (not to deliver as is) and warnings. */
export declare function probeRuleLintProblems(rule: unknown, options?: { allowRisky?: boolean; rules?: unknown[] }): { errors: string[]; warnings: string[] };
