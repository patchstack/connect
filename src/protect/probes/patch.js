// Patch rules: a declarative change to a call, made where a rule would otherwise block it.
//
// Not supported in this version: a rule with `action: "patch"` is refused when it is read
// (`patchProblem`), so it never applies and `compilePatch` is never reached.

// ---- validation ----

/** Why a rule's patch cannot be used: patch rules are not supported in this version. */
export function patchProblem() {
  return 'patch actions are not supported in this version';
}

class PatchFailure extends Error {}

// ---- compile ----

/** Not reached: `patchProblem` refuses every patch rule. */
export function compilePatch() {
  throw new PatchFailure('patch actions are not supported in this version');
}

export { PatchFailure };
