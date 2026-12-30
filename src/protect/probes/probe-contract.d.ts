/** The probe rule schema, as `probe-contract.json` describes it, without its descriptions. */
export declare const PROBE_CONTRACT: Readonly<{
  version: string;
  bundle_field: string;
  fingerprint: Readonly<{ length: number }>;
  check_types: readonly string[];
  rule_limits: Readonly<{ maxRules: number; maxTargetsPerRule: number; maxFieldLength: number }>;
  check_limits: Readonly<Record<string, number>>;
  advisory_pattern: string;
  advisory_lookup: Readonly<{
    method: string;
    path: string;
    request_fields: readonly string[];
    package_fields: readonly string[];
    response_fields: readonly string[];
    response_package_fields: readonly string[];
    tiers: readonly string[];
    name_pattern: string;
    version_pattern: string;
    limits: Readonly<{
      maxPackages: number;
      maxRequestBytes: number;
      maxResponseBytes: number;
      maxNameLength: number;
      maxVersionLength: number;
      maxAdvisoriesPerPackage: number;
      minTtl: number;
      defaultTtl: number;
      maxTtl: number;
      defaultTimeoutMs: number;
      minTimeoutMs: number;
      maxTimeoutMs: number;
    }>;
  }>;
  [key: string]: unknown;
}>;
