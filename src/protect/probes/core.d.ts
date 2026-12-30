export { PROBE_BLOCKED_CODE, ProbeBlockedError } from '../protect.js';
/** File name of the probe map a build writes next to its output. */
export declare const PROBE_MAP_FILE: string;
/** Whether `PATCHSTACK_PROBES` switches probes off in this process. */
export declare function probesSwitchedOff(): boolean;
/** Whether instrumented code has registered in this global scope, switched off or not. */
export declare function instrumentedCodeRegistered(): boolean;
/** Whether instrumented code has loaded in this global scope and probes are not switched off. */
export declare function instrumentedCodePresent(): boolean;
/** Whether `v` is a Proxy, where the platform can tell. */
export declare function isProxyValue(v: unknown): boolean;
