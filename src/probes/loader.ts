// The off-thread module loader the load-time probes register with `module.register` before Node 24, to
// give ES modules in dependencies their probes. Not for direct use.
export { initialize, load } from './node-hooks.js';
