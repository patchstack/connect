// `probes-guard.cjs`: what `startGuardProbeRules` requires from beside the protect build (see guard.ts).
import { installGuardProbeHooks } from './guard.js';

try {
  installGuardProbeHooks();
} catch {
  // A server starts without load-time probes rather than not at all.
}
