// Generated from probe-contract.json by scripts/emit-probe-contract.mjs. Do not edit.
const freeze = (value) => {
  if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
};

export const PROBE_CONTRACT_DOCUMENT = /* @__PURE__ */ freeze({
  "$comment": "Probe rule schema, part of the rule contract from 2.15: rule-contract.json publishes it under `probes`, without the version below, which is the rule contract's. Probe rules travel in the rule bundle field named below, which a guard on an earlier contract ignores. src/protect/probes/probe-contract.js is generated from this file by scripts/emit-probe-contract.mjs.",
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
    "description": "first hex characters of SHA-256 over the function source as normalised tokens",
    "length": 8
  },
  "actions": [
    "block",
    "log",
    "configuration",
    "patch"
  ],
  "action_description": "block: a violation throws where the scope allows it, and is reported. log: a violation is only reported. configuration: the target sees the application's own configuration (a trusted proxy range, a key it loads), usually at startup; a match is reported as an unsafe configuration, never blocks, and is never counted as a call that should have been blocked. patch: a match changes the call instead of stopping it, with the operations in the rule's patch list (see patch_ops); in monitor mode the change is worked out and reported, not made. A patch whose check holds but that stops at one of its limits (too many keys or elements to copy, text too long, its budget) is reported, and in block mode blocks the call where a block rule would, unless the rule says inconclusive: report, so the call does not run unchanged on input past a bound; one that cannot be applied for another reason (a value of another type, a write the object refuses) is reported, and the call runs unchanged.",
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
  "class_description": "Optional. The generic class a rule belongs to: one check for a class of input, delivered as one rule per package function. Carried on the rule's probe events and in the probe status.",
  "inconclusive_values": [
    "report",
    "block"
  ],
  "inconclusive_description": "What a block rule (or a patch rule, in block mode) does where its check cannot finish. Without inconclusive, a check that stopped at a bound on its input (the step budget, one for each evaluation of the check and shared by all its leaves, or a depth or count limit) blocks, since input past a bound is what a costly or oversized request sends, and one that could not read a value (a proxy, an accessor, an unresolved variable or ref, a platform feature the runtime lacks) is only reported. report: never blocks on either. block: blocks on both. Blocks follow the rule's scope and outsideRequest, and inconclusive results are reported either way.",
  "outside_request_values": [
    "report",
    "block"
  ],
  "outside_request_description": "What a block does where no request is running (startup, a timer, a job): report (default) or block, which throws there too. scope caller lets a block throw inside a request only, unless this is block.",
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
  "check_description": "A leaf reads on, optionally followed by a property path, and compares it with value. A path segment * reads every element of an array, every own value of an object, or every entry of a Map, Set, Headers, URLSearchParams or FormData, and the leaf holds where any of them does. A check reads own data properties and a few built-in accessors (a Node request's headers, the fields of a fetch Request, Response and URL); a value behind any other accessor leaves the leaf inconclusive: reported, never blocking. equals and notEquals compare a scalar by identity. regex is a pattern in the linear-time subset.",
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
