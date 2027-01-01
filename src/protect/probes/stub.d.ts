/** One registration: `[key, count, idPrefix, flags, names?, fingerprints?]`. */
export type ProbeRegistration = [string, number, string, number, string[] | undefined, string | undefined];
export interface ProbeRegistryStub {
  v: number;
  m: ProbeRegistration[];
  /** Registered keys, each with its prefix and count. */
  k: Record<string, string>;
  /** Where chunks that carry probes were loaded from, for finding the probe map. */
  l: string[];
  r(key: string, count: number, prefix: string, flags: number, names?: string[], fingerprints?: string): void;
  u(location: string): void;
}
export const REGISTRY: string;
export const REGISTRY_VERSION: number;
export const FLAG_PREFIX: string;
export const STUB_SOURCE: string;
export function currentRegistry(): ProbeRegistryStub | null;
export function ensureRegistry(): ProbeRegistryStub | null;
export const STARTER_FILE: string;
export const DISK_STARTER: string;
export function startSource(locate: 'esm' | 'cjs' | null, rel: string, map?: string | null): string;
export function startWith(at: string): string;
export function bannerSource(locate?: 'esm' | 'cjs' | null): string;
