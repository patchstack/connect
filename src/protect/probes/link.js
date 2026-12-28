// Connects a protection created with `probes` to the probe runtime: every rule bundle the guard applies —
// at startup and on each refresh — replaces this protection's probe rules, and the guard's mode decides
// whether a `block` rule may block. Several protections in one process each keep their own rules; the
// runtime applies them together.
//
// In three modules, so a guard evaluates at startup only what it needs then: the shared table of links
// (`link-table.js`) and the probe rules a guard applies as its module loads (`link-startup.js`) are part of
// every guard; linking a protection (`link-protection.js`) loads with the probe runtime itself (see
// `load.js`), only where a guard links probes.
export * from './link-table.js';
export * from './link-startup.js';
export * from './link-protection.js';
