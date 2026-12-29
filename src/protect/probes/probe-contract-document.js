// Generated from probe-contract.json by scripts/emit-probe-contract.mjs. Do not edit.
const freeze = (value) => {
  if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
};

export const PROBE_CONTRACT_DOCUMENT = /* @__PURE__ */ freeze({
  "$comment": "Probe rule schema, part of the rule contract from 2.15: rule-contract.json publishes it under `probes`, without the version below, which is the rule contract's. Probe rules travel in the rule bundle field named below, which a guard on an earlier contract ignores. src/protect/probes/probe-contract.js is generated from this file by scripts/emit-probe-contract.mjs.",
  "version": "2.15",
  "bundle_field": "probes",
  "bundle_description": "The complete list of probe rules. An empty list ([]) withdraws every probe rule, and applies even when the guard refuses the update's request rules. A response without probes says nothing about probe rules, and the guard keeps the ones it runs; only servers that do not deliver probe rules omit it. A server must send probes (possibly []) to every guard that claims a probe rule format.",
  "off_description": "probes_off, beside probes: optional; true switches every probe rule off, whatever the bundle, the guard's local mode or its environment says, and holds for an update the guard refuses for its request rules. Kept by the guard across restarts until a later response carries probe rules without it.",
  "site_field": "site",
  "site_description": "Optional. { hosts: [hostname or *.pattern], values: { name: scalar or list } }, the site's own hostnames and named values for $site.hosts and $site.<name>. The guard merges hosts with those of its platform's environment and its local configuration; an empty set leaves a check that needs it inconclusive.",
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
    "description": "first hex characters of SHA-256 over the function source as normalised tokens",
    "length": 8
  },
  "target_description": "How a target finds its functions in each module of its package that its file and versions admit: by fingerprint where it gives one, whatever function says, so the rule follows a function that a release moves or renames; otherwise by function, the qualified name. Two targets compare the same way: where both give a fingerprint, equal fingerprints are the same target whatever the names, and different ones are disjoint; where neither does, equal names are the same target and different ones disjoint; where only one does, they overlap, meeting where the named function has that fingerprint. probe-target-overlap.json, beside rule-contract.json, holds cases of this comparison (kind probes.target_overlap), each two targets and the expected same, disjoint or overlap, for other implementations to check theirs against.",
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
  "advisory_pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
  "advisory_description": "Optional. The id of the advisory the rule answers (a GHSA, a CVE or another advisory id): a letter or digit, then letters, digits, dots, underscores and hyphens, at most 64 characters in all. Carried on the rule's probe events and in the probe status, and the rule-state header groups the rules of one advisory (one per version band) under it.",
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
    "maxNodes",
    "maxBytes",
    "callDepth",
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
    "$now"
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
  "check_description": "A leaf reads on and compares with value or ref (a second target, or a variable). A ref that cannot be read or a variable that is not resolved makes the leaf inconclusive: reported, and blocking only where the rule says inconclusive: \"block\". count counts the elements (where: a check on item, item.key, item.value). calls, total, bytes and remember keep state per request or per this, under key, and count only when reached; bytes sums the bytes each value carries (a Buffer, typed array, ArrayBuffer or DataView, or a string as UTF-8; anything else carries none), so on a stream's write or transform with scope instance it counts what has passed through that stream, and holds once the sum passes value, or ref times factor. fromRequest holds where the value equals one of the current request's values or field names, or holds one of its strings of 8 characters or more: the inputs at the coordinates in value (get.<name>, post.<path>, cookie.<name>, query, body; the coordinates the input map links to the package call), or every query and body value. inherited holds where the last key of on is not an own property of the object before it but is data on Object.prototype (the end of its chain), Array.prototype or Function.prototype, as a polluted prototype gives one: an absent key, undefined, defaults inherited from another object and functions do not hold; with value {\"functions\": true}, a function holds too unless it is one of that prototype's own when the runtime loaded. noProxy holds where on (a host, host:port, origin or URL) is one the NO_PROXY list in value or ref sends direct, read strictly: names compared lowercase, without a trailing dot or brackets, IDN as punycode, IPv6 canonical and IPv4-mapped IPv6 as IPv4; localhost, 127.0.0.0/8, ::1, 0.0.0.0 and :: as one host; .name and *.name the name and the hosts under it; CIDR ranges; :port that port only; * every host. hostIn with $env.NO_PROXY reads it as proxy-from-env does. $env.<NAME> is one of the environment variables listed in env_variables, read when the rule is applied, never from the request; $now is the time in milliseconds since the epoch when the check runs; compared with it, an ISO-8601 date or date-time string is its time in milliseconds. With where (a check on item, holding no fromRequest), only a request input that passes it counts, and request strings of 3 characters or more are looked for inside the value. Outside any request it does not hold; where a coordinate cannot be read, or the request holds more than the check reads (past 65536 values and field names, 2 MiB in all, or 32 levels deep, which stops it at a bound), and nothing matched, it is inconclusive. A path may hold ** once: the rest of the path is read at that value and at every value under it, each object once, at most 64 levels down. maxNodes and maxBytes total a whole value (each object once, Map and Set entries included): its values, or their bytes (a string's UTF-8 bytes, binary data's bytes, 8 for anything else, plus each key's bytes), holding once the total passes value; a proxy or accessor in it leaves it inconclusive. callDepth (on args, value at most 256) holds where more calls of the probed function than value are running in the call's own chain of calls, through helpers and awaiting async functions; another request's calls do not count. countMatches ({pattern, max}) holds where a string has more than max non-overlapping matches of a linear-time pattern. textDepth ({open, close, max, quotes?, escape?}) holds where a string nests deeper than max: outside quoted strings each character of open goes one level down and each of close one back up; a string runs from a character of quotes (default \") to the same character, and escape (default \\, \"\" for none) takes the next character as text inside it. It reads the text once, stopping at the first level past max; text past what the step budget reads that has not gone deeper stops at a bound. read (uint8, uint16le, uint16be, uint32le or uint32be, @ and a byte offset) on equals, notEquals, in or a numeric comparison compares that field of binary data; a value that is not binary data or ends first has no field and does not hold, notEquals included. $request.method (upper case) and $request.query.<name> (one value; a leaf against one not sent does not hold; inconclusive if repeated or nested) compare only with equals, notEquals, startsWith and the numeric comparisons. mark (a state leaf, key and scope, no value) keeps the value at on, an object by identity (held weakly) or a scalar a list may hold, at most 4096 per key; marked (key and scope) holds where the value at on is one a mark leaf kept under key in that scope. With nothing kept, marked does not hold where a rule that marks under key is applied to a probe, and is inconclusive otherwise. A mark that could not be kept (past 4096, a longer scalar, out of budget, not reached, or its rule paused or not run) makes a value not found inconclusive, and one left out past 4096, as a longer string or out of budget stops it at a bound. lookup (a target like on, no *) reads the value at on as a key, a string or number, into the collection lookup names: a Map entry, or an own data property by its string form; the leaf then reads that entry (undefined where there is none). A collection that cannot be read leaves the leaf inconclusive. this reads the same object at a function's entry and at its return, so a check on the return value may read it. scope arg:<n> keeps a state leaf's state on the object passed as that argument (a parser's state, so a sum runs over one parse), at the function's entry; a value that is not an object keeps none and the leaf is inconclusive. total with sum \"keys\" adds the number of own enumerable string keys of the value at on (what Object.keys lists; anything not an object has none), one step of budget each, counting only as far as one past the limit; a proxy or a count the budget cannot finish leaves it inconclusive. view reads the value at on as something else before the leaf compares it, then reads the path after its name (jwtHeader.alg) in what it gives: text, a string, or binary data as UTF-8 text, of any length, paid for from the step budget; jwtHeader, the text before the first . of a JWS or JWT, base64url-decoded as Node decodes it (characters outside the alphabet skipped, the first = ends it) and parsed as JSON, a plain object or undefined; urlPath, the path the platform URL parser gives a request target (dot segments resolved, backslashes as slashes, nothing decoded; an absolute-form target by its own URL; * as /*); a value that is not a string reads as undefined, a token or target past what the step budget reads stops the leaf at a bound, and a target the parser refuses leaves it inconclusive.",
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
    "description": "Build time only. The build integrations and probes instrument, given a site credential, ask the API which of the app's locked package versions have advisories, and give those packages the tier of the bundled advisory list (full: instrumented on edge targets by default, patch sites by default; return: return probes as well). path is relative to the Patchstack for JavaScript API base the site credential is exchanged at (https://api.patchstack.com/monitor/pulse by default); {site} is the site UUID. The request carries the contract version and the deduplicated name and exact version of each package the lockfile records as installed from the public npm registry (registry.npmjs.org or registry.yarnpkg.com), nothing else: never a workspace member, a local folder or tarball, a git dependency, a tarball from another host, or a package from a private registry or a scope set to one; where a lockfile does not record where a package came from, it is not sent. Nothing is sent without a bearer token from the credential exchange. Only a 200 whose body is the response below is used; anything else, a body past maxResponseBytes, or a timeout leaves the bundled list. A 403, 404 or 410 is remembered for an hour, and no request is made meanwhile; a 5xx, a timeout or a network failure is not remembered. Entries for a name and version that were not sent are ignored. ttl, in seconds, is how long the answer is cached, clamped to minTtl and maxTtl; defaultTtl where it is absent.",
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
    "set",
    "rename",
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
  "patch_description": "Each operation names its target with at: arg:<n>, this or return, then a property path (no * or **, and never __proto__, constructor or prototype). By default an argument is copied on write: the copy, changed, becomes the parameter's new value; in_place: true changes the object the caller passed, and is required for this; this itself is never replaced, so at bare this only delete and rename apply. return and callback_error come last and run at entry only; return with call: arg:<n> (no value, from or generator) returns what that argument returns, called once with no arguments after the checks, where it is a function (otherwise the patch fails and the call runs unchanged): the continuation a middleware was handed (return next()); with a check on the return value, every operation targets the return value. generator random_words (signed 32-bit words) and random_bytes come from the platform's secure random source: length up to 4096 or, for set, as many as the array or binary value replaced. Two patch rules whose checks run from the same table (both at entry, or both on the return value), on the same package, with files one module can match and versions in common, bind one function where their targets are the same or overlap (see target_description): there the first that applies wins, so probes lint refuses the pair; giving both a fingerprint keeps apart targets that would only overlap.",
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
