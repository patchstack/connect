/** The experimental probe rule schema, as `probe-contract.json` describes it. */
export declare const PROBE_CONTRACT: Readonly<{
  version: string;
  bundle_field: string;
  fingerprint: Readonly<{ description: string; length: number }>;
  check_types: readonly string[];
  rule_limits: Readonly<{ maxRules: number; maxTargetsPerRule: number; maxFieldLength: number }>;
  check_limits: Readonly<Record<string, number>>;
  [key: string]: unknown;
}>;
