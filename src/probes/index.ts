// `@patchstack/connect/probes`: build-time and load-time instrumentation for dormant probes.
//
// EXPERIMENTAL and opt-in. Nothing here runs unless an application adds one of these integrations to its
// build or preloads `@patchstack/connect/probes/register`. The runtime that switches probes on is part of
// `@patchstack/connect/protect` (`createProtection({ probes: true })`), so it also runs on edge runtimes.
export { patchstackProbes, patchstackProbeOriginals, type ViteProbeOptions, type ProbePlugin } from './vite.js';
export { patchstackProbesEsbuild, type EsbuildProbePlugin, type EsbuildProbeOptions } from './esbuild.js';
export { PatchstackProbesWebpackPlugin, withPatchstackProbes, WEBPACK_LOADER, type WebpackProbeOptions } from './webpack.js';
export { NITRO_RUNTIME_PLUGIN, patchstackProbesNitro, patchstackProbesNuxt, type NitroProbeOptions } from './nitro.js';
export { instrumentOnDisk, restoreOnDisk, DISK_JOURNAL_DIR, type DiskProbeOptions, type DiskProbeResult } from './disk.js';
export { installProbeHooks, probeHookSupport, type ProbeHookOptions, type ProbeHookResult } from './node-hooks.js';
export {
  ProbeBuildSession,
  DEFAULT_MANIFEST,
  packageNameOf,
  type ProbeBuildOptions,
  type ProbeMap,
  type ProbeMapModule,
  type ProbeTarget,
} from './build.js';
export { ADVISORY_PACKAGES, RETURN_PROBE_PACKAGES } from './advisory-packages.js';
export { resolveAdvisoryList, ADVISORY_CACHE_DIR, type AdvisoryList, type AdvisoryListSource, type AdvisoryLookupOptions } from './advisory-list.js';
export { fromRequestCoordinates, type FromRequestQuery } from './from-request.js';
export { classCheck, classProbeRules, PROBE_CLASSES, type ClassProbeRuleOptions, type ClassRuleSink, type ProbeClass } from './class-rules.js';
export { HASHED_CHUNK_PACKAGES, probeFileMatches, probeRuleWarnings } from '../protect/probes/rules.js';
export { EDGE_FRAMEWORK_PROFILES, FRAMEWORK_PACKAGES, PROBE_PROFILES, includeEntryProblem } from './include.js';
export { installNextServerSeam, installNodeServerSeam } from './next-server.js';
export { probeSettings, type ProbeSettings } from './settings.js';
// Stable programmatic interface for tooling that maps an advisory's fix to probe targets: plan a file's
// probes (with each function's position), list their IDs, find the probes around a line, and fingerprint
// a function's source the way the transform does.
export {
  transformProbes,
  planProbes,
  renderPlan,
  checkPlan,
  probeIds,
  probesAt,
  fingerprintSource,
  fileKey,
  flagName,
  TRANSFORM_VERSION,
  FINGERPRINT_LENGTH,
  type ProbePlan,
  type ProbeRecord,
  type ProbeSite,
  type ProbeTransformOptions,
  type RenderOptions,
  type RawSourceMap,
} from './transform.js';
export { packageInfo, probeIdPrefix, type PackageInfo } from './package-info.js';
