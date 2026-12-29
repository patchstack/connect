// Generated from probe-contract.json by scripts/emit-probe-contract.mjs. Do not edit.
const freeze = (value) => {
  if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
};

export const PROBE_CONTRACT = /* @__PURE__ */ freeze({
  "version": "2.15",
  "bundle_field": "probes",
  "site_field": "site",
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
    "outsideRequest",
    "advisory"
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
  "advisory_pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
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
    "maxNodes",
    "maxBytes",
    "callDepth",
    "calledFrom",
    "textDepth",
    "deniedKeys",
    "typeof",
    "absent",
    "present",
    "falsy",
    "truthy",
    "equals",
    "regex",
    "countMatches",
    "notEquals",
    "lessThan",
    "lessThanOrEqual",
    "greaterThan",
    "greaterThanOrEqual",
    "startsWith",
    "within",
    "in",
    "hostIn",
    "ownKeyOf",
    "brand",
    "constructorName",
    "count",
    "calls",
    "total",
    "bytes",
    "remember",
    "mark",
    "marked",
    "reset",
    "fromRequest",
    "inherited",
    "noProxy"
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
  "brand_values": [
    "Array",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "Date",
    "RegExp",
    "Promise",
    "Error",
    "ArrayBuffer",
    "SharedArrayBuffer",
    "DataView",
    "TypedArray",
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "Buffer",
    "Function",
    "AsyncFunction",
    "GeneratorFunction",
    "AsyncGeneratorFunction",
    "Request",
    "Response",
    "Headers",
    "URL",
    "URLSearchParams",
    "FormData",
    "Blob",
    "ReadableStream",
    "KeyObject"
  ],
  "check_variables": [
    "$site.hosts",
    "$site.<name>",
    "$request.host",
    "$request.method",
    "$request.query.<name>",
    "$request.<key>",
    "$instance.<key>",
    "$env.<NAME>",
    "$now",
    "$addedKeys.Object",
    "$addedKeys.Array"
  ],
  "env_variables": [
    "NO_PROXY",
    "no_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "npm_config_no_proxy",
    "npm_config_proxy",
    "npm_config_http_proxy",
    "npm_config_https_proxy"
  ],
  "check_fields": [
    "on",
    "type",
    "value",
    "match",
    "ref",
    "factor",
    "where",
    "key",
    "scope",
    "sum",
    "read",
    "lookup",
    "view"
  ],
  "state_scopes": [
    "request",
    "instance",
    "arg:<n>"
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
    "maxTextLength": 65536,
    "maxStateKeys": 64,
    "minFromRequestLength": 8
  },
  "advisory_lookup": {
    "method": "POST",
    "path": "/probe-advisories/{site}",
    "request_fields": [
      "contract",
      "packages"
    ],
    "package_fields": [
      "name",
      "version"
    ],
    "response_fields": [
      "packages",
      "ttl"
    ],
    "response_package_fields": [
      "name",
      "version",
      "tier",
      "advisories"
    ],
    "tiers": [
      "full",
      "return"
    ],
    "name_pattern": "^(?:@[A-Za-z0-9._~-]+/)?[A-Za-z0-9._~-]+$",
    "version_pattern": "^(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$",
    "limits": {
      "maxPackages": 5000,
      "maxRequestBytes": 262144,
      "maxResponseBytes": 262144,
      "maxNameLength": 214,
      "maxVersionLength": 64,
      "maxAdvisoriesPerPackage": 32,
      "minTtl": 300,
      "defaultTtl": 86400,
      "maxTtl": 604800,
      "defaultTimeoutMs": 3000,
      "minTimeoutMs": 500,
      "maxTimeoutMs": 10000
    }
  },
  "patch_ops": [
    "delete",
    "append",
    "set",
    "rename",
    "copy",
    "merge",
    "filter",
    "rewrite",
    "clamp",
    "coerce",
    "return",
    "callback_error"
  ],
  "rewrite_steps": [
    "lower",
    "upper",
    "trim",
    "percent_decode",
    "percent_encode",
    "strip",
    "collapse",
    "cut_at",
    "truncate",
    "replace"
  ],
  "patch_limits": {
    "maxOps": 4,
    "maxSteps": 8,
    "maxDeleteKeys": 64,
    "maxValueLength": 1024,
    "maxTextLength": 65536,
    "maxReplaceMatches": 1000,
    "maxCopyKeys": 1024,
    "maxCopyLength": 65536,
    "maxSummary": 256
  }
});
