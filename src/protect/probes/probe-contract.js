// Generated from probe-contract.json by scripts/emit-probe-contract.mjs. Do not edit.
const freeze = (value) => {
  if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
};

export const PROBE_CONTRACT = /* @__PURE__ */ freeze({
  "version": "2.15",
  "bundle_field": "probes",
  "kind": "probe",
  "rule_fields": [
    "id",
    "kind",
    "probe",
    "check",
    "action",
    "mode",
    "scope",
    "title",
    "patch",
    "class",
    "inconclusive",
    "outsideRequest"
  ],
  "target_fields": [
    "package",
    "versions",
    "file",
    "function",
    "fingerprint"
  ],
  "fingerprint": {
    "length": 8
  },
  "actions": [
    "block",
    "log",
    "configuration",
    "patch"
  ],
  "modes": [
    "monitor",
    "block"
  ],
  "default_action": "block",
  "default_mode": "block",
  "scopes": [
    "request",
    "caller"
  ],
  "default_scope": "request",
  "class_pattern": "^[a-z][a-z0-9-]{0,63}$",
  "inconclusive_values": [
    "report",
    "block"
  ],
  "outside_request_values": [
    "report",
    "block"
  ],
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
    "regex",
    "notEquals"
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
  "check_fields": [
    "on",
    "type",
    "value",
    "match"
  ],
  "check_match": "any request-engine match type in rule-contract.json except those listed in unusable_match_types; it compares one value as text: a scalar, an array of scalars as String() joins it, or binary data (a Buffer, typed array, DataView or ArrayBuffer) as UTF-8, of any length, its characters paid for from the check's step budget (an object never matches; text past what the budget reads stops at a bound), except deep_key, which takes a single key",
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
