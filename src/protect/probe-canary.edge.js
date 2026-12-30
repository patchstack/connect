// What the edge build (`scripts/build-edge.mjs`) puts in place of `@patchstack/connect/probe-canary`: the
// probe self-test runs on Node only, so the edge build carries no canary and `canaryFunction()` finds none.
export default {};
