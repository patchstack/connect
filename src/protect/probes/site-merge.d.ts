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
export declare function localSite(
  options: { siteHosts?: unknown; siteValues?: unknown },
  file: { hosts?: unknown; values?: unknown } | undefined,
  env: Record<string, string | undefined> | undefined,
): { hosts: string[]; values: Record<string, unknown> };
export declare function siteConfigIn(fs: unknown, path: unknown, cwd: string | undefined): { hosts?: unknown; values?: unknown } | undefined;
