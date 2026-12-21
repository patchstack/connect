/**
 * Run every request and upgrade of Node's HTTP and HTTPS servers, and the request body events, as probe
 * requests: a probe block answers that request with 403 and never ends the process. Safe to call more
 * than once. `modules` gives Node's `http` and `https` where `process.getBuiltinModule` is missing. False
 * where there is no Node HTTP module.
 */
export declare function installNodeServerSeam(modules?: { http?: unknown; https?: unknown }): boolean;
