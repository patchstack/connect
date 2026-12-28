export declare const MAX_SITE_HOSTS: number;
export declare const MAX_SITE_VALUES: number;
export declare function normalizeHost(text: unknown): string | null;
export declare function hostList(value: unknown): string[];
export declare function siteValues(value: unknown): Record<string, unknown>;
export declare function siteFieldProblem(site: unknown): string | null;
