export * from '../protect.js';
export declare const PROBE_RUNTIME_VERSION: number;
/** File name of the probe map a build writes next to its output. */
export declare const PROBE_MAP_FILE: string;
/** Whether instrumented code has loaded in this global scope. */
export declare function instrumentedCodePresent(): boolean;
/** Whether `PATCHSTACK_PROBES` switches probes off in this process. */
export declare function probesSwitchedOff(): boolean;
