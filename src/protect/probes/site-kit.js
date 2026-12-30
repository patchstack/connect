// The site merge as a guard loads it (see `runtime.js`), with the probe rules it serves: a module of its
// own, so the merging code is loaded on its own and never at a guard's startup.
import { localSite, mergeSite, platformHosts, siteConfigIn } from './site-merge.js';

/** The merging functions of `site-merge.js`, for the guard that loads them. */
export const siteKit = Object.freeze({ localSite, mergeSite, platformHosts, siteConfigIn });
