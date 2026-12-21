// The package version this guard was built from, for the rules request.
//
// Replaced at build time (tsup, the edge build and the test runner all define it from package.json), so the
// runtime never reads a manifest from disk: the edge bundle has no filesystem, and a guard bundled into an
// application has no package.json of its own beside it. `unknown` where nothing defined it.
/* global __PATCHSTACK_CONNECT_VERSION__ */
export const CONNECT_VERSION =
  typeof __PATCHSTACK_CONNECT_VERSION__ === 'string' && __PATCHSTACK_CONNECT_VERSION__ !== ''
    ? __PATCHSTACK_CONNECT_VERSION__
    : 'unknown';
