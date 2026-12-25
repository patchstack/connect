/** `true` for 1, on, true, yes; `false` for 0, off, false, no; `fallback` where absent, empty or unknown (said once). */
export declare function switchSetting(name: string, value: string | undefined, fallback: boolean): boolean;
/** Note a Worker's environment bindings (`fetch(request, env)`); true where `PATCHSTACK_PROBES` now reads differently. */
export declare function noteHostEnvironment(env: unknown): boolean;
/** The environment variable `name`, where the runtime has one, or the host's binding of that name. */
export declare function environmentValue(name: string): string | undefined;
/** Whether `PATCHSTACK_PROBES` switches probes off. */
export declare function probesSwitchedOffByEnvironment(): boolean;
