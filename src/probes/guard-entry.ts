// `probes-guard.cjs`: what `startGuardProbeRules` requires from beside the protect build (see guard.ts).
import { createRequire } from 'node:module';
import { installGuardProbeHooks } from './guard.js';
import { setCompilerLoader } from './transform.js';

// `typescript` from the app first, then the copy beside Connect through a plain `require`, which a file
// tracer (Vercel's and Netlify's nft) follows, so a traced function ships the compiler the hooks plan with.
setCompilerLoader((from) => {
  try {
    return createRequire(from)('typescript');
  } catch {
    return require('typescript');
  }
});

try {
  installGuardProbeHooks();
} catch {
  // A server starts without load-time probes rather than not at all.
}
