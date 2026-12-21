export declare const MAX_SITE_HOSTS: number;
export declare const MAX_SITE_VALUES: number;
export declare function normalizeHost(text: unknown): string | null;
export declare function hostInSet(host: unknown, set: readonly string[]): boolean;
export declare function hostList(value: unknown): string[];
export declare function siteValues(value: unknown): Record<string, unknown>;
export declare function siteFieldProblem(site: unknown): string | null;
export declare function platformHosts(env: Record<string, string | undefined> | undefined): Array<[string, string[]]>;
export interface MergedSite {
  readonly hosts: readonly string[];
  readonly values: Readonly<Record<string, unknown>>;
  readonly sources: readonly string[];
}
export declare function mergeSite(input?: {
  bundle?: { hosts?: unknown; values?: unknown } | null;
  platform?: Array<[string, unknown]> | null;
  local?: { hosts?: unknown; values?: unknown } | null;
}): MergedSite;
