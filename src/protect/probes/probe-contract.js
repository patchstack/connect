// Generated from probe-contract.json by scripts/emit-probe-contract.mjs. Do not edit.
const freeze = (value) => {
  if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
};

export const PROBE_CONTRACT = freeze({
  "$comment": "EXPERIMENTAL probe rule schema. Not part of rule-contract.json or any published rule contract version; pending a future contract version that adopts it. Probe rules travel in the rule bundle field named below, which consumers of the current contract ignore. src/protect/probes/probe-contract.js is generated from this file by scripts/emit-probe-contract.mjs.",
  "version": "experimental-2",
  "bundle_field": "experimental_probes",
  "kind": "probe",
  "rule_fields": [
    "id",
    "kind",
    "probe",
    "check",
    "action",
    "mode",
    "scope",
    "title"
  ],
  "target_fields": [
    "package",
    "versions",
    "file",
    "function",
    "fingerprint"
  ],
  "fingerprint": {
    "description": "first hex characters of SHA-256 over the function source as normalised tokens",
    "length": 8
  },
  "actions": [
    "block",
    "log",
    "configuration"
  ],
  "action_description": "block: a violation throws where the scope allows it, and is reported. log: a violation is only reported. configuration: the target sees the application's own configuration (a trusted proxy range, a key it loads), usually at startup; a match is reported as an unsafe configuration, never blocks, and is never counted as a call that should have been blocked.",
  "modes": [
    "monitor",
    "block"
  ],
  "default_action": "block",
  "default_mode": "monitor",
  "scopes": [
    "request",
    "caller"
  ],
  "default_scope": "request",
  "scope_description": "request: a block throws only where the request handler receives the error, and is reported elsewhere. caller: a block also throws outside a request, for a target whose callers are known to catch what it throws; inside a request it is answered like any other block.",
  "check_targets": [
    "arg:<n>",
    "args",
    "this",
    "return"
  ],
  "check_combinators": [
    "all",
    "any",
    "not"
  ],
  "check_types": [
    "maxLength",
    "maxDepth",
    "maxKeys",
    "deniedKeys",
    "typeof",
    "absent",
    "present",
    "falsy",
    "truthy",
    "equals",
    "regex"
  ],
  "typeof_values": [
    "string",
    "number",
    "bigint",
    "boolean",
    "symbol",
    "undefined",
    "object",
    "function",
    "null",
    "array"
  ],
  "check_match": "any request-engine match type in rule-contract.json except those listed in unusable_match_types; it compares one scalar value (an object never matches), except deep_key, which takes a single key",
  "unusable_match_types": [
    "cross_origin",
    "off_origin",
    "cors_reflected"
  ],
  "rule_limits": {
    "maxRules": 256,
    "maxTargetsPerRule": 64,
    "maxFieldLength": 512
  },
  "check_limits": {
    "maxNesting": 6,
    "maxLeaves": 32,
    "maxPathSegments": 8,
    "maxSegmentLength": 128,
    "maxListItems": 64,
    "maxStringValue": 1024,
    "budget": 100000,
    "maxTextLength": 65536
  }
});
