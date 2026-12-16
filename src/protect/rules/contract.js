// The engine's rule vocabulary and shape rules, as data.
//
// A rule document is produced in one place, forwarded through others, and executed here. Each of those
// layers needs the same answer to "is this rule one the engine can run", and a layer that answers it more
// loosely admits a rule that is delivered, counted as protection, and never matches.
//
// The data is richer than a set of name lists so that a consumer can DERIVE validation from it: which
// sources take a key and what keys they take, what a condition group looks like, what operands each match
// type needs, which keys a `when` scope understands, which properties belong to which action. Lists alone
// leave every consumer to reimplement the rest in its own language, and those implementations diverge.
//
// `rule-contract.json` is the published form. `tests/protect/rule-contract.test.ts` reads the engine's own
// source and asserts these descriptions match what it implements.

export const CONTRACT_VERSION = '2.15';

/**
 * Every parameter source, and what it accepts after the dot.
 *
 * - `keyed: false` — used bare (`raw`), never with a key.
 * - `keys: 'any'` — an application field name, which is per-app and cannot be enumerated.
 * - `keys: [...]` — the only keys the resolver answers for.
 * - `key_prefixes: [...]` — a key may instead begin with one of these.
 * - `optional_key_suffixes: [...]` — a key may end with one of these to select part of the value.
 * - `wildcard: true` — a key may end in `*` to fan out over matching fields.
 */
export const SOURCES = Object.freeze({
  raw: Object.freeze({ keyed: false }),
  all: Object.freeze({ keyed: false }),
  false: Object.freeze({ keyed: false }),
  rules: Object.freeze({ keyed: false, group: true }),
  // The whole parsed body and the whole parsed query string, as structures. They exist for matchers that
  // read field NAMES (`deep_key`); a scalar matcher on them fans out over every leaf, as on any object.
  body: Object.freeze({ keyed: false }),
  query: Object.freeze({ keyed: false }),

  get: Object.freeze({ keyed: true, keys: 'any', wildcard: true }),
  post: Object.freeze({ keyed: true, keys: 'any', wildcard: true }),
  request: Object.freeze({ keyed: true, keys: 'any', wildcard: true }),
  cookie: Object.freeze({ keyed: true, keys: 'any', wildcard: true }),

  // A bare `files.<name>` resolves to the filename; an optional trailing attribute selects another part
  // of the upload. Optional, not required — filename-scoped rules use the bare form.
  files: Object.freeze({
    keyed: true,
    keys: 'any',
    wildcard: true,
    optional_key_suffixes: Object.freeze(['content', 'filename', 'type']),
  }),

  // `REQUEST_URI_RAW`, `REQUEST_TARGET_SOURCE`, `RAW_HEADER_NAMES` and `RAW_HTTP_<NAME>` read the request
  // as received, before any normalization. The raw prefix deliberately does not begin with `HTTP_`: a
  // guard that predates it then refuses the rule, where an `HTTP_`-prefixed spelling would have been
  // accepted as an ordinary header that is never sent, and the rule would ship and never match.
  server: Object.freeze({
    keyed: true,
    keys: Object.freeze([
      'REQUEST_URI', 'REQUEST_PATH', 'REQUEST_METHOD', 'HTTP_USER_AGENT', 'HTTP_REFERER', 'HTTP_HOST',
      'REMOTE_ADDR', 'ip', 'CONTENT_TYPE', 'CONTENT_LENGTH',
      'REQUEST_URI_RAW', 'REQUEST_TARGET_SOURCE', 'RAW_HEADER_NAMES',
    ]),
    key_prefixes: Object.freeze(['HTTP_', 'RAW_HTTP_']),
  }),

  // Each multipart part's headers as sent, before any parser reads them: `header_names`, one value per
  // part with the names one per line, and `content_disposition`, every Content-Disposition value verbatim.
  multipart: Object.freeze({
    keyed: true,
    keys: Object.freeze(['header_names', 'content_disposition']),
  }),

  response: Object.freeze({
    keyed: true,
    keys: Object.freeze(['status', 'body', 'headers', 'body_framing']),
    key_prefixes: Object.freeze(['header.']),
  }),

  egress: Object.freeze({ keyed: true, keys: Object.freeze(['url', 'host', 'method']) }),
});

/**
 * Match types the engine evaluates.
 *
 * `file_contains` is absent: the engine returns false for it unconditionally, so a rule built on it can
 * never match. Publishing it would invite a consumer to author one.
 */
export const MATCH_TYPES = Object.freeze([
  'array_in_array', 'array_key_value', 'contains', 'cors_reflected', 'cross_origin',
  'ctype_alnum', 'ctype_digit', 'ctype_special', 'deep_key', 'equals', 'equals_strict',
  'hostname', 'in_array', 'inline_js_xss', 'inline_xss', 'internal_host', 'is_numeric',
  'isset', 'jwt_claim_equals', 'less_than', 'more_than', 'not_contains', 'not_in_array', 'off_origin',
  'quotes', 'regex', 'stripos',
]);

/** Match types evaluated against the whole request or response, which therefore carry no parameter. */
export const PARAMETERLESS_MATCH_TYPES = Object.freeze(['cross_origin', 'off_origin', 'cors_reflected']);

/** Match types that read no operand: presence or a character-class test of the resolved value alone. */
export const OPERANDLESS_MATCH_TYPES = Object.freeze([
  'isset', 'quotes', 'is_numeric', 'ctype_alnum', 'ctype_digit', 'ctype_special',
  'inline_xss', 'inline_js_xss', 'internal_host',
  'cross_origin', 'off_origin', 'cors_reflected',
]);

/**
 * Operand shapes that have to hold for a match to be able to do anything.
 *
 * Presence is not enough. An operand of the wrong shape leaves a condition that resolves a value and then
 * answers the same way for every request — inert in most cases, and for the substring matchers, true for
 * ALL of them: `contains` with an empty value matches every request, which is a rule that blocks all
 * traffic while reading as one targeted signature.
 *
 * `positive-number`       a finite positive JSON number. Not a string that looks like one, and not
 *                         `Infinity`: the response cap is only raised when the value is FINITE, so a
 *                         non-finite one validates as "no limit" and delivers the default.
 * `boolean`               exactly true or false. The runtime tests these by identity, so `"true"` is not
 *                         a truthy spelling of true — it is the same as false, silently.
 * `non-empty-string`      a string with something in it
 * `regex-literal`         a delimited `/pattern/flags` whose pattern is non-empty — what the engine's
 *                         pattern compiler accepts. An undelimited value, or `//`, compiles to nothing
 *                         and the condition can never match.
 * `string-or-string-list` one non-empty string, or a non-empty list of them
 * `scalar-or-non-empty-list` one scalar, or a non-empty list of them. The list membership matchers
 *                         stringify every entry, so a number or boolean entry is as usable as a
 *                         string, and a lone `''` is a real signature ("this parameter is empty").
 *                         Only the EMPTY list is degenerate.
 * `non-empty-list`        a non-empty array of scalars. Distinct from the above because
 *                         `array_in_array` compares array against array and never matches a bare one.
 * `scalar`                one string, number or boolean. `''` is allowed: "this parameter is empty" is
 *                         a real signature, so emptiness alone is not the defect here.
 * `string`                a string specifically — for the type-strict comparison, whose subject is
 *                         always stringified first, so a number operand can never equal it.
 * `numeric`               a scalar that coerces to a finite number. The comparators coerce with
 *                         `Number()`, so an operand that yields NaN makes every comparison false.
 * `object`                a plain object
 * `non-empty-object`      a plain object with at least one entry
 * `non-empty-string-list` a non-empty array of non-empty strings
 * `header-name-map`       a non-empty object whose every key is a valid HTTP field name
 * `header-name-list`      a non-empty array of valid HTTP field names
 * `cookie-flags`          a `harden-cookie` configuration that still hardens something. Each flag may
 *                         be turned off individually, but turning off all three leaves an action that
 *                         matches, reports, and rewrites the cookie to itself. `sameSite` is
 *                         interpolated into the header verbatim, so it is held to the three values the
 *                         attribute actually takes — anything else is either ignored by the browser or
 *                         appends further cookie attributes.
 */
export const OPERAND_SHAPES = Object.freeze([
  'positive-number', 'boolean', 'non-empty-string', 'regex-literal', 'string-or-string-list', 'scalar', 'string', 'numeric',
  'scalar-or-non-empty-list', 'non-empty-list', 'object', 'non-empty-object', 'non-empty-string-list',
  'header-name-map', 'header-name-list', 'cookie-flags',
]);

/** The flags `harden-cookie` understands, and the values `SameSite` takes. */
export const COOKIE_FLAGS = Object.freeze(['httpOnly', 'secure', 'sameSite']);
export const SAME_SITE_VALUES = Object.freeze(['Strict', 'Lax', 'None']);

/**
 * An HTTP field name, as the platform's `Headers` accepts it (RFC 9110 token). A name outside this set
 * makes `Headers.get`/`set`/`delete` throw, and the runtime skips the mutation — so a reviewed
 * hardening rule is served and changes nothing.
 */
export const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Mirrors the engine's pattern compiler: `/body/flags`, body non-empty, only its supported flags. */
export const REGEX_LITERAL = /^\/(.+?)\/([gimsuy]*)$/s;

export const MATCH_OPERANDS = Object.freeze({
  array_key_value: Object.freeze({
    required: Object.freeze(['key', 'match']),
    shapes: Object.freeze({ key: 'string-or-string-list', match: 'object' }),
  }),
  // Decides on a JWT's DECODED payload rather than its shape, and yields the matching token spans so
  // `redact` masks only those tokens. `claim` names an own, top-level claim; `value` is compared with
  // exact string equality. Anything not positively identified — undecodable, not JSON, not an object,
  // oversized, claim missing, claim not a string, or a different value — is a no-match.
  jwt_claim_equals: Object.freeze({
    required: Object.freeze(['claim', 'value']),
    shapes: Object.freeze({ claim: 'non-empty-string', value: 'non-empty-string' }),
  }),
  // A key present anywhere in a structured value, at any depth: own keys only. Named by exactly one of
  // `key`, one dot-separated path or a list of them (consecutive segments matched across nesting levels
  // and inside bracket- or dot-notation field names, e.g. ["__proto__", "constructor.prototype"]), or
  // `key_regex`, a pattern tested on each key name as written and on each of its segments. `match`, when
  // given, must also accept the value at that key: a scalar match from `nested_match_types`, tried on a
  // scalar value and on the scalars inside arrays it holds.
  deep_key: Object.freeze({
    required: Object.freeze([]),
    one_of: Object.freeze(['key', 'key_regex']),
    shapes: Object.freeze({ key: 'string-or-string-list', key_regex: 'regex-literal', match: 'object' }),
    nested_match_types: Object.freeze([
      'contains', 'ctype_alnum', 'ctype_digit', 'ctype_special', 'equals', 'equals_strict', 'hostname',
      'in_array', 'inline_js_xss', 'inline_xss', 'internal_host', 'is_numeric', 'jwt_claim_equals',
      'less_than', 'more_than', 'not_contains', 'not_in_array', 'quotes', 'regex', 'stripos',
    ]),
  }),
  regex: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'regex-literal' }) }),
  contains: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'non-empty-string' }) }),
  stripos: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'non-empty-string' }) }),
  not_contains: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'non-empty-string' }) }),
  // A hostname is compared to `new URL(value).hostname`, so an empty one only ever equals the empty
  // hostname of an opaque-scheme URL (`file:`, `mailto:`, `data:`) — never a host, and a false positive
  // on those. The other three are the list-membership family: an empty list makes `in_array` and
  // `array_in_array` inert and `not_in_array` true for every value.
  hostname: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'non-empty-string' }) }),
  in_array: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'scalar-or-non-empty-list' }) }),
  not_in_array: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'scalar-or-non-empty-list' }) }),
  array_in_array: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'non-empty-list' }) }),
  // The comparison family. `equals` coerces, so any scalar can match. `equals_strict` does not, and its
  // subject is always a string by the time it is compared — so a number operand is unconditionally
  // inert, which is the trap the engine's own note about `'1' !== 1` describes.
  equals: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'scalar' }) }),
  equals_strict: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'string' }) }),
  less_than: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'numeric' }) }),
  more_than: Object.freeze({ required: Object.freeze(['value']), shapes: Object.freeze({ value: 'numeric' }) }),
});

/** @returns {string|null} why this operand cannot serve that shape, or null */
export function operandShapeProblem(shape, value) {
  const isFilledString = (v) => typeof v === 'string' && v.trim() !== '';
  const isScalar = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
  const isHeaderName = (v) => typeof v === 'string' && HEADER_NAME.test(v);
  const stringLimit = (v) => typeof v === 'string' && v.length > LIMITS.maxValueLength
    ? `must not be longer than ${LIMITS.maxValueLength} chars`
    : null;
  const listLimit = (v) => Array.isArray(v) && v.length > LIMITS.maxOperandItems
    ? `must not have more than ${LIMITS.maxOperandItems} entries`
    : null;

  const tooLong = stringLimit(value);
  if (tooLong) return tooLong;
  const tooMany = listLimit(value);
  if (tooMany) return tooMany;
  if (Array.isArray(value)) {
    const longMember = value.find((member) => stringLimit(member) !== null);
    if (longMember !== undefined) return `contains a string longer than ${LIMITS.maxValueLength} chars`;
  }

  switch (shape) {
    case 'positive-number':
      // A JSON number, not a string that parses as one. Both sides of that distinction are real: the cap
      // calculation coerces, so `"1048576"` does raise it, while the three layers that validate a document
      // disagreed about whether to accept it. One rule is worth more than the coercion.
      return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? null
        : 'must be a finite positive number';
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'non-empty-string':
      return isFilledString(value) ? null : 'must be a non-empty string';
    case 'regex-literal':
      // Length is not checked here: `maxRegexLength` is enforced once, at the gate, so the limit has a
      // single owner and one message.
      if (!isFilledString(value)) return 'must be a non-empty string';
      return REGEX_LITERAL.test(value) ? null : 'must be a delimited pattern, as in /pattern/i';
    case 'string-or-string-list':
      if (isFilledString(value)) return null;
      if (Array.isArray(value) && value.length > 0 && value.every(isFilledString)) return null;
      return 'must be a non-empty string, or a non-empty list of them';
    case 'scalar':
      return isScalar(value) ? null : 'must be a string, number or boolean';
    case 'string':
      return typeof value === 'string' ? null : 'must be a string (this comparison is type-strict)';
    case 'numeric':
      return isScalar(value) && Number.isFinite(Number(value)) ? null : 'must be a number';
    case 'scalar-or-non-empty-list':
      if (isScalar(value)) return null;
      if (Array.isArray(value) && value.length > 0 && value.every(isScalar)) return null;
      return 'must be a scalar, or a non-empty list of them';
    case 'non-empty-list':
      return Array.isArray(value) && value.length > 0 && value.every(isScalar)
        ? null
        : 'must be a non-empty list of scalars';
    case 'header-name-map': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'must be an object';
      const names = Object.keys(value);
      if (names.length === 0) return 'must be an object with at least one entry';
      if (names.length > LIMITS.maxMapEntries) return `must not have more than ${LIMITS.maxMapEntries} entries`;
      const bad = names.find((name) => !isHeaderName(name));
      if (bad !== undefined) return `names an invalid HTTP header, ${JSON.stringify(bad)}`;
      const badValue = Object.values(value).find((entry) => typeof entry !== 'string' || entry.length > LIMITS.maxValueLength);
      return badValue === undefined ? null : `values must be strings no longer than ${LIMITS.maxValueLength} chars`;
    }
    case 'header-name-list': {
      if (!Array.isArray(value) || value.length === 0) return 'must be a non-empty list of HTTP header names';
      const bad = value.find((name) => !isHeaderName(name));
      return bad === undefined ? null : `names an invalid HTTP header, ${JSON.stringify(bad)}`;
    }
    case 'cookie-flags': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'must be an object';

      // An unknown key is silently ignored by the runtime — including a near-miss like `httponly`,
      // which reads as disabling a flag and leaves it on. A rule has to mean what it says.
      const unknown = Object.keys(value).filter((key) => !COOKIE_FLAGS.includes(key));
      if (unknown.length > 0) return `has no flag named ${unknown.map((k) => JSON.stringify(k)).join(', ')}`;

      for (const flag of ['httpOnly', 'secure']) {
        if (value[flag] !== undefined && typeof value[flag] !== 'boolean') {
          // The runtime only tests truthiness, so the string 'false' would turn the flag ON.
          return `flag "${flag}" must be true or false`;
        }
      }

      const sameSite = value.sameSite;
      const sameSiteOff = sameSite === false;
      if (sameSite !== undefined && !sameSiteOff) {
        if (typeof sameSite !== 'string' || !SAME_SITE_VALUES.some((v) => v.toLowerCase() === sameSite.toLowerCase())) {
          return `flag "sameSite" must be false, or one of ${SAME_SITE_VALUES.join(', ')}`;
        }
      }

      // Each default may be turned off on its own; all of them together is the no-op.
      if (value.httpOnly === false && value.secure === false && sameSiteOff) {
        return 'turns off every flag, so it would harden nothing';
      }
      return null;
    }
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? null : 'must be an object';
    case 'non-empty-object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
        ? null
        : 'must be an object with at least one entry';
    case 'non-empty-string-list':
      return Array.isArray(value) && value.length > 0 && value.every(isFilledString)
        ? null
        : 'must be a non-empty list of non-empty strings';
    default:
      return null;
  }
}

/** Mutations the resolver applies. Anything else is a silent no-op. */
export const MUTATIONS = Object.freeze([
  'base64_decode', 'getArrayValues', 'htmlentitydecode', 'intval', 'json_decode', 'json_encode', 'urldecode',
]);

export const PHASES = Object.freeze(['request', 'response', 'egress']);

export const ACTIONS = Object.freeze([
  'block', 'redact', 'encode', 'set-header', 'remove-header', 'harden-cookie',
]);

/**
 * Keys a `when` scope understands.
 *
 * A scope naming anything else is ignored and the rule applies to every request, so an unrecognised key
 * silently widens a rule that was authored to be narrow.
 */
/**
 * A property that is PRESENT and null is refused, wherever it appears on a rule.
 *
 * Absent and authored-null are different events, and only one of them is a statement of intent. Omitting a
 * property means "whatever the engine defaults to" — a real and common thing to mean. Writing `null` means
 * something upstream produced a value it did not have, and the two are indistinguishable to every layer
 * that defaults an absent field. `phase: null` becomes the request phase, so a rule authored for egress
 * evaluates on the wrong side of the request and never fires; `action: null` becomes a block on a rule that
 * meant to redact.
 *
 * This was the engine's behaviour for `phase`, `rule_v2` and `max_bytes` and nothing else, which made it
 * look like a property of those three fields rather than a rule about documents. Stated once, it applies to
 * all of them — and a consumer reads `rule_properties` and this flag rather than keeping its own list.
 */
export const NULL_VALUED_PROPERTIES = 'refused';

/**
 * The shape each rule-level property has to have, beyond not being null.
 *
 * Every one of these is read by the runtime in a way the old validator did not check, and each failure is
 * silent in the same direction — the document says one thing and the guard does another:
 *
 *   `bypass_limit` is tested `=== true`, so `"true"`, `1` and `"yes"` all validate as "remove the response
 *   screening cap" and remove nothing. The leak is still served.
 *
 *   `enforcement` is tested `=== 'dry-run'`, so `"dryrun"` validates and means "follow the bundle" — a rule
 *   authored to observe only BLOCKS when the bundle is in block mode.
 *
 *   `ensure` is tested `=== true`, so a `set-header` rule meant to preserve an existing header overwrites it.
 *
 *   `max_bytes` raises the cap only when finite, so `Infinity` and `"Infinity"` validate as "no limit" and
 *   deliver the default. That one is the sharpest: it is the only value whose intent is the largest possible
 *   raise, and its effect is no raise at all. `bypass_limit: true` is how that intent is expressed.
 */
export const RULE_PROPERTY_SHAPES = Object.freeze({
  max_bytes: 'positive-number',
  bypass_limit: 'boolean',
  ensure: 'boolean',
  prefilter: 'non-empty-string-list',
});

/**
 * The only enforcement value that means anything: a rule can narrow to detect-only, never opt INTO blocking.
 *
 * Published for a reviewer's benefit, and deliberately NOT enforced — see `rulePropertyProblem`. Anything
 * else is read as "follow the site", which never weakens protection and keeps an older guard working when a
 * newer server sends a value it has not learned.
 */
export const ENFORCEMENT_VALUES = Object.freeze(['dry-run']);

export const WHEN_KEYS = Object.freeze(['path', 'method', 'exact']);
const EXACT_ROUTE_PATH = /^\/(?:[A-Za-z0-9_~!$&'()+,;=@.-]+\/)*[A-Za-z0-9_~!$&'()+,;=@.-]*(?![\s\S])/;
const EXACT_ROUTE_METHOD = /^[A-Z][A-Z0-9-]*(?![\s\S])/;

/**
 * Which mapped coordinate document a rule's coordinates belong to.
 *
 * Present only on a rule that addresses this app's OWN route and any bound fields, derived from
 * an uploaded attack-surface map. Rename the field and the map identity changes; the old rule then
 * detects only instead of reporting protection for a coordinate that no longer exists.
 *
 * NOT `source_revision`, which is the revision of any served rule document — numeric for a generated
 * rule, a hash for a curated one — and is present on ordinary versioned rules that have no coordinate
 * at all. Reading that as a scoping marker would hold curated rules in dry-run.
 *
 * Deliberately absent from `RULE_PROPERTY_SHAPES`: a malformed value must not reject the rule, because
 * dropping a mitigation is worse than running it detect-only. The runtime treats an unusable value as
 * "scoped, and cannot be matched", which is the safe reading.
 */
export const BUILD_SCOPE_PROPERTY = 'build_scope';

/**
 * The published form of a usable build scope, and the safe result when it is unusable.
 *
 * Kept apart from `RULE_PROPERTY_SHAPES`: those shapes reject a rule, while an unusable build scope
 * retains the mitigation and narrows it to detect-only. It applies only to firewall rules; a whitelist
 * suppresses protection and has no detect-only state.
 */
export const BUILD_SCOPE = Object.freeze({
  applies_to: Object.freeze(['firewall']),
  usable: Object.freeze({
    type: 'string',
    trim: true,
    pattern: '^[0-9a-fA-F]{64}$',
    canonical: 'lowercase',
  }),
  unreadable: 'the rule remains accepted and detects only by default',
  local_override: 'trustLocalRuleScope may explicitly enforce a caller-supplied rule',
});

/** Properties the engine or runtime reads on a rule. */
export const RULE_PROPERTIES = Object.freeze([
  'id', 'rule_id', 'title', 'category', 'phase', 'action', 'rule_v2', 'when',
  'message', 'enforcement', 'source_revision', 'prefilter',
  'max_bytes', 'bypass_limit',
  'set_headers', 'remove_headers', 'cookie_flags', 'ensure',
  'capture', BUILD_SCOPE_PROPERTY,
]);

/**
 * The reviewed opt-in that lets one rule's evidence include raw request bytes.
 *
 * Versioned, because it authorises collection: a guard that met a `capture` it did not understand and
 * guessed would be guessing about what may be gathered from an application. An unrecognised version
 * grants nothing, which is the only safe direction — a newer server can then extend this without an
 * older guard quietly capturing under rules it cannot read.
 *
 * `raw_chars` is a request for a bounded PREFIX of the body, never the whole of it, and the runtime caps
 * it regardless of what is asked for. The property says a reviewer agreed raw bytes are needed for this
 * rule; it does not let the rule set its own bounds.
 */
export const CAPTURE_VERSION = 1;
export const CAPTURE_KEYS = Object.freeze(['version', 'raw_chars']);
/** The most raw characters any opt-in can obtain, whatever it asks for. Published, so it is agreed. */
export const CAPTURE_RAW_CHARS_MAX = 512;

/**
 * Properties whose null does NOT refuse the rule.
 *
 * A null is normally a value that was meant to be something and is not, and refusing it stops a rule
 * running on a default nobody chose. `capture` is exempt because it authorises collection rather than
 * protection: null grants no capture and costs no shielding. `build_scope` is exempt for the opposite
 * safety reason: a present but unusable scope keeps the mitigation and narrows it to detect-only.
 */
export const NULL_EXEMPT_PROPERTIES = Object.freeze(['capture', BUILD_SCOPE_PROPERTY]);

/**
 * @returns {string|null} why a `capture` opt-in cannot be honoured as written, or null
 */
export function captureProblem(capture) {
  if (capture === undefined || capture === null) return null;
  if (typeof capture !== 'object' || Array.isArray(capture)) return 'capture must be an object';

  for (const key of Object.keys(capture)) {
    if (!CAPTURE_KEYS.includes(key)) return `capture has no "${key}" — it takes ${CAPTURE_KEYS.join(', ')}`;
  }
  if (!Object.hasOwn(capture, 'version')) return 'capture must name the version it was written against';
  if (capture.version !== CAPTURE_VERSION) {
    return `capture version ${String(capture.version)} is not one this guard understands`;
  }
  if (!Object.hasOwn(capture, 'raw_chars')) return 'capture must say what it is opting into';

  const chars = capture.raw_chars;
  if (typeof chars !== 'number' || !Number.isInteger(chars) || chars <= 0) {
    return 'capture.raw_chars must be a positive whole number of characters';
  }

  return null;
}

/**
 * What each action needs, what it defaults, and which phases can carry it out.
 *
 * `required` is a property without which the action does nothing. `defaulted` is one the runtime supplies
 * — `harden-cookie` applies HttpOnly, Secure and SameSite=Lax on its own, so requiring `cookie_flags`
 * would drop a rule that works.
 *
 * `phases` matters as much: the header mutations are carried out on the response, and a request-phase rule
 * carrying one is not a header mutation at all — it falls through to the blocking path and answers 403.
 */
export const ACTION_PROPERTIES = Object.freeze({
  block: Object.freeze({ required: Object.freeze([]), defaulted: Object.freeze([]), phases: Object.freeze(['request', 'response', 'egress']) }),
  redact: Object.freeze({ required: Object.freeze([]), defaulted: Object.freeze([]), phases: Object.freeze(['response']) }),
  encode: Object.freeze({ required: Object.freeze([]), defaulted: Object.freeze([]), phases: Object.freeze(['response']) }),
  'set-header': Object.freeze({
    required: Object.freeze(['set_headers']),
    defaulted: Object.freeze(['ensure']),
    phases: Object.freeze(['response']),
    shapes: Object.freeze({ set_headers: 'header-name-map' }),
  }),
  'remove-header': Object.freeze({
    required: Object.freeze(['remove_headers']),
    defaulted: Object.freeze([]),
    phases: Object.freeze(['response']),
    shapes: Object.freeze({ remove_headers: 'header-name-list' }),
  }),
  'harden-cookie': Object.freeze({
    required: Object.freeze([]),
    defaulted: Object.freeze(['cookie_flags']),
    phases: Object.freeze(['response']),
    shapes: Object.freeze({ cookie_flags: 'cookie-flags' }),
  }),
});

export const LIMITS = Object.freeze({
  maxRules: 5000,
  maxWhitelists: 2000,
  maxConditionsPerRule: 250,
  maxConditionNodesPerRule: 1000,
  maxConditionNodesPerBundle: 25_000,
  maxNestingDepth: 12,
  maxRegexLength: 1000,
  maxValueLength: 8192,
  maxParameterLength: 512,
  maxParameterItems: 64,
  maxOperandItems: 256,
  maxMapEntries: 128,
  maxPathSegments: 64,
  maxDeepKeySegments: 8,
});

/** The shape of a condition group: this parameter, and a nested `rules` array. */
export const GROUP_PARAMETER = 'rules';

/** Is this condition a group? Groups carry no match of their own. */
export function isGroup(condition) {
  return condition?.parameter === GROUP_PARAMETER && Array.isArray(condition?.rules);
}

/**
 * @returns {string|null} why this condition is neither a well-formed group nor a well-formed leaf
 *
 * The engine takes the group branch only for `parameter: 'rules'` WITH a `rules` array, and that branch
 * returns before it reads `match`. So `parameter: 'rules'` on its own resolves to a null value and tests
 * nothing, and a group carrying a `match` has that match ignored — both are conditions a reviewer approves
 * believing they do something.
 */
export function conditionShapeProblem(condition) {
  if (!condition || typeof condition !== 'object') return 'condition is not an object';

  const named = condition.parameter === GROUP_PARAMETER;
  const nested = Array.isArray(condition.rules);

  if (named && !nested) {
    return `parameter "${GROUP_PARAMETER}" is a group and needs a "rules" array`;
  }
  if (nested && !named) {
    return `condition carries nested rules but its parameter is ${JSON.stringify(condition.parameter)}; a group must be {"parameter":"${GROUP_PARAMETER}"}`;
  }
  // The engine reads `inclusive` for its truthiness, so the string "false" would AND a condition its
  // author meant to OR. Only a boolean says what it means.
  if (condition.inclusive !== undefined && typeof condition.inclusive !== 'boolean') {
    return 'inclusive must be true or false';
  }
  if (named && nested) {
    if (condition.match !== undefined) return 'a group carries no match of its own; the engine ignores it';
    if (condition.mutations !== undefined) return 'a group carries no mutations of its own; the engine ignores them';
    if (condition.rules.length === 0) return 'group has no conditions (would never match)';
  }

  return null;
}

/**
 * Is this a parameter the resolver can resolve?
 *
 * @returns {string|null} why it cannot, or null when it can
 */
export function parameterProblem(parameter) {
  if (parameter === undefined || parameter === null) return null;

  if (Array.isArray(parameter)) {
    if (parameter.length === 0) return 'parameter list is empty';
    if (parameter.length > LIMITS.maxParameterItems) {
      return `parameter list has more than ${LIMITS.maxParameterItems} entries`;
    }
    for (const member of parameter) {
      // One level, because the engine expands one level: it resolves each member of the list, and a
      // member that is itself a list resolves to nothing. Accepting it would validate a rule that names
      // parameters and matches on none of them.
      if (Array.isArray(member)) return 'a parameter list holds parameters, not more lists';
      // An absent parameter is allowed only for a whole condition, where it means "no parameter". Inside a
      // list it names nothing, so it is held to the same rule as any other member.
      if (member === undefined || member === null) return 'parameter list members must be non-empty strings';
      const problem = parameterProblem(member);
      if (problem !== null) return problem;
    }

    return null;
  }

  if (typeof parameter !== 'string' || parameter === '') return 'parameter must be a non-empty string';
  if (parameter.length > LIMITS.maxParameterLength) {
    return `parameter is longer than ${LIMITS.maxParameterLength} chars`;
  }

  // Reached only for a LEAF: a whole group is recognised before this and never validated as a parameter.
  // So `rules` here — bare, or as a member of a list — is a leaf naming the group source, which the
  // resolver answers with a null value.
  if (parameter === GROUP_PARAMETER) {
    return `"${GROUP_PARAMETER}" is the group source and is only valid as a whole group, not as a parameter`;
  }

  const dot = parameter.indexOf('.');
  const name = dot === -1 ? parameter : parameter.slice(0, dot);
  const source = SOURCES[name];

  if (source === undefined) return `unknown parameter source "${name}"`;

  if (dot === -1) {
    return source.keyed === true
      ? `source "${name}" needs a key, e.g. "${name}.fieldname"`
      : null;
  }

  if (source.keyed !== true) return `source "${name}" takes no key`;

  const key = parameter.slice(dot + 1);
  if (key === '') return `source "${name}" needs a key after the dot`;

  return keyProblem(name, source, key);
}

function keyProblem(name, source, key) {
  if (key.endsWith('*') && source.wildcard !== true) {
    return `"${name}" does not fan out over a wildcard key`;
  }

  const bare = key.endsWith('*') ? key.slice(0, -1) : key;

  // An application field name cannot be enumerated, so any non-empty key is accepted.
  if (source.keys === 'any') return null;

  if (Array.isArray(source.keys) && source.keys.includes(bare)) return null;

  for (const prefix of source.key_prefixes ?? []) {
    if (bare.startsWith(prefix) && bare.length > prefix.length) return null;
  }

  const accepted = [
    ...(Array.isArray(source.keys) ? source.keys : []),
    ...(source.key_prefixes ?? []).map((p) => `${p}…`),
  ].join(', ');

  return `"${name}" has no key "${key}" (expected one of: ${accepted})`;
}

/** @returns {string|null} why this match is not one the engine evaluates, or null */
export function matchProblem(match, parameter) {
  if (!match || typeof match !== 'object') return 'condition has no match object';
  if (typeof match.type !== 'string' || match.type === '') return 'match.type must be a non-empty string';
  if (!MATCH_TYPES.includes(match.type)) return `unknown match type "${match.type}"`;

  for (const operand of ['value', 'key', 'claim']) {
    const value = match[operand];
    if (typeof value === 'string' && value.length > LIMITS.maxValueLength) {
      return `match operand "${operand}" is longer than ${LIMITS.maxValueLength} chars`;
    }
    if (Array.isArray(value)) {
      if (value.length > LIMITS.maxOperandItems) {
        return `match operand "${operand}" has more than ${LIMITS.maxOperandItems} entries`;
      }
      if (value.some((entry) => typeof entry === 'string' && entry.length > LIMITS.maxValueLength)) {
        return `match operand "${operand}" contains a string longer than ${LIMITS.maxValueLength} chars`;
      }
    }
  }

  const parameterless = PARAMETERLESS_MATCH_TYPES.includes(match.type);
  if (!parameterless && (parameter === undefined || parameter === null)) {
    return `match type "${match.type}" needs a parameter`;
  }
  if (parameterless && parameter !== undefined && parameter !== null) {
    return `match type "${match.type}" reads the whole request and takes no parameter`;
  }

  const operands = MATCH_OPERANDS[match.type];
  if (operands) {
    for (const required of operands.required) {
      if (match[required] === undefined || match[required] === null) {
        return `match type "${match.type}" needs "${required}"`;
      }
    }
    for (const [operand, shape] of Object.entries(operands.shapes ?? {})) {
      if (match[operand] === undefined) continue;
      const problem = operandShapeProblem(shape, match[operand]);
      if (problem) return `match type "${match.type}" operand "${operand}" ${problem}`;
    }
  } else if (!OPERANDLESS_MATCH_TYPES.includes(match.type) && match.value === undefined) {
    return `match type "${match.type}" needs a value`;
  }

  if (match.type === 'array_key_value') {
    const paths = Array.isArray(match.key) ? match.key : [match.key];
    if (paths.some((path) => typeof path === 'string' && path.split('.').length > LIMITS.maxPathSegments)) {
      return `match type "array_key_value" key has more than ${LIMITS.maxPathSegments} path segments`;
    }
  }

  if (match.type === 'deep_key') {
    const spec = MATCH_OPERANDS.deep_key;
    const named = spec.one_of.filter((operand) => match[operand] !== undefined && match[operand] !== null);
    if (named.length !== 1) return 'match type "deep_key" needs exactly one of "key" or "key_regex"';
    if (match.match !== undefined) {
      const sub = match.match;
      if (sub === null || typeof sub !== 'object' || Array.isArray(sub)) {
        return 'match type "deep_key" operand "match" must be a plain object';
      }
      // A structural or whole-request matcher reads no scalar, so nested here it would never match, or
      // (another deep_key) would walk every value again under every key.
      if (!spec.nested_match_types.includes(sub.type)) {
        return `match type "deep_key" cannot nest ${JSON.stringify(sub.type)}; use one of: ${spec.nested_match_types.join(', ')}`;
      }
    }
    const paths = match.key === undefined ? [] : Array.isArray(match.key) ? match.key : [match.key];
    for (const path of paths) {
      const segments = String(path).split('.');
      // An empty segment is not a field name: `a..b` or a leading dot would be read as a shorter path
      // than the one written, and match more than its author meant.
      if (segments.some((segment) => segment === '')) {
        return `match type "deep_key" key ${JSON.stringify(path)} has an empty path segment`;
      }
      // Field names are split at brackets before they are compared, so a segment holding one can never
      // equal anything. The path is written with dots whatever notation the request uses.
      if (segments.some((segment) => /[[\]]/.test(segment))) {
        return `match type "deep_key" key ${JSON.stringify(path)} uses brackets; write the path with dots, as in "a.b"`;
      }
      if (segments.length > LIMITS.maxDeepKeySegments) {
        return `match type "deep_key" key has more than ${LIMITS.maxDeepKeySegments} path segments`;
      }
    }
  }

  return null;
}

/** @returns {string|null} why one of these mutations is not implemented, or null */
export function mutationsProblem(mutations) {
  if (mutations === undefined || mutations === null) return null;
  if (!Array.isArray(mutations)) return 'mutations must be an array';
  if (mutations.length > LIMITS.maxOperandItems) {
    return `mutations has more than ${LIMITS.maxOperandItems} entries`;
  }

  for (const mutation of mutations) {
    if (typeof mutation !== 'string' || !MUTATIONS.includes(mutation)) {
      return `unknown mutation "${String(mutation)}" — applied as a no-op, so the condition would test the untransformed value`;
    }
  }

  return null;
}

/**
 * @returns {string|null} why this scope would not narrow the rule, or null
 */
export function whenProblem(when) {
  if (when === undefined || when === null) return null;
  if (typeof when !== 'object' || Array.isArray(when)) return 'when must be an object';

  const keys = Object.keys(when);
  if (keys.length === 0) return 'when is empty — remove it, or name a path or method';

  const unknown = keys.filter((key) => !WHEN_KEYS.includes(key));
  if (unknown.length > 0) {
    return `when names no supported key (${unknown.join(', ')}) — the engine understands ${WHEN_KEYS.join(' and ')}, `
      + 'and an unrecognised scope is ignored, so the rule would apply to every request';
  }

  // The values, not only the names. A scope the engine cannot use fails in both directions: an empty string
  // is falsy, so the check is skipped and the rule applies everywhere; an empty list or a non-string matches
  // nothing, so the rule applies nowhere. Neither is what the author wrote.
  if ('path' in when && !isNonEmptyString(when.path)) {
    return 'when.path must be a non-empty string';
  }
  if (typeof when.path === 'string' && when.path.length > LIMITS.maxValueLength) {
    return `when.path is longer than ${LIMITS.maxValueLength} chars`;
  }

  if ('method' in when) {
    const methods = Array.isArray(when.method) ? when.method : [when.method];
    if (methods.length === 0) return 'when.method is an empty list, so the rule would match no method';
    if (methods.length > LIMITS.maxParameterItems) {
      return `when.method has more than ${LIMITS.maxParameterItems} entries`;
    }
    if (!methods.every(isNonEmptyString)) return 'when.method must be a non-empty string, or a list of them';
    if (methods.some((method) => method.length > LIMITS.maxParameterLength)) {
      return `when.method entries must not be longer than ${LIMITS.maxParameterLength} chars`;
    }
  }

  if ('exact' in when) {
    if (when.exact !== true) return 'when.exact must be true when present';
    if (typeof when.path !== 'string' || !EXACT_ROUTE_PATH.test(when.path) ||
        when.path.split('/').some((part) => part === '.' || part === '..')) {
      return 'when.exact requires a literal absolute path without a glob, query, escape, or dot segment';
    }
    if (typeof when.method !== 'string' || !EXACT_ROUTE_METHOD.test(when.method)) {
      return 'when.exact requires one uppercase HTTP method';
    }
  }

  return null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** @returns {string|null} why this action cannot be carried out as written, or null */
/**
 * @returns {string|null} why a property authored as null is refused, or null when none is
 */
export function nullPropertyProblem(rule) {
  if (!rule || typeof rule !== 'object') return null;

  for (const property of RULE_PROPERTIES) {
    if (NULL_EXEMPT_PROPERTIES.includes(property)) continue;
    if (property in rule && rule[property] === null) {
      return `"${property}" is present but null; omit it to mean the default, since a null is a value that `
        + 'was meant to be something and is not';
    }
  }

  return null;
}

/**
 * @returns {string|null} why a rule-level property cannot do what it says, or null
 */
export function rulePropertyProblem(rule) {
  if (!rule || typeof rule !== 'object') return null;

  for (const [property, shape] of Object.entries(RULE_PROPERTY_SHAPES)) {
    if (rule[property] === undefined || rule[property] === null) continue;
    const problem = operandShapeProblem(shape, rule[property]);
    if (problem) return `"${property}" ${problem}`;
  }

  for (const property of ['id', 'rule_id', 'title', 'category', 'message', 'source_revision']) {
    if (typeof rule[property] === 'string' && rule[property].length > LIMITS.maxValueLength) {
      return `"${property}" is longer than ${LIMITS.maxValueLength} chars`;
    }
  }

  // `capture` is deliberately NOT checked here. It authorises collection, and a rule is a mitigation:
  // letting a capture value the guard cannot read decide whether the rule runs would turn a question
  // about evidence into the loss of the protection itself — a newer server adding a capture version
  // would switch off shielding on every older guard. An unreadable capture grants no capture; the rule
  // still applies. `captureProblem` is where that is decided, and the plan is its only caller.
  //
  // `enforcement` is deliberately NOT checked here, and this is the one place in the contract where a
  // value the runtime does not recognise is left alone on purpose.
  //
  // The engine reads an unknown enforcement as "follow the site", which is the conservative reading for a
  // protection control — it never turns blocking off. That is also what makes it forward compatible: a
  // NEWER server may send a value this guard has not learned, and the rule must still protect. Refusing the
  // rule here would drop it instead, so an older guard would lose the protection entirely the moment the
  // vocabulary grew. Trading real enforcement for a stricter reading of a field that already fails safe is
  // the wrong way round.
  //
  // A typo'd enforcement is still worth catching — but as a question about what the author meant, which is
  // review's job, not as a claim that the guard cannot run the document.
  return null;
}

export function actionProblem(action, rule) {
  if (action === undefined || action === null) return null;
  if (!ACTIONS.includes(action)) return `unknown action "${action}"`;

  const spec = ACTION_PROPERTIES[action];

  for (const required of spec?.required ?? []) {
    if (rule?.[required] === undefined || rule?.[required] === null) {
      return `action "${action}" needs "${required}"`;
    }
  }

  for (const [property, shape] of Object.entries(spec?.shapes ?? {})) {
    if (rule?.[property] === undefined || rule?.[property] === null) continue;
    const problem = operandShapeProblem(shape, rule[property]);
    if (problem) return `action "${action}" property "${property}" ${problem}`;
  }

  const phase = rule?.phase ?? 'request';
  if (spec !== undefined && !spec.phases.includes(phase)) {
    return `action "${action}" is carried out on the ${spec.phases.join('/')} phase; on "${phase}" the rule blocks instead`;
  }

  return null;
}

/** The whole contract, for publishing and for a consumer to load. */
export function ruleContract() {
  const sources = Object.fromEntries(
    Object.entries(SOURCES).map(([name, spec]) => [name, {
      keyed: spec.keyed === true,
      ...(spec.group === true ? { group: true } : {}),
      ...(spec.keys !== undefined ? { keys: spec.keys === 'any' ? 'any' : [...spec.keys] } : {}),
      ...(spec.key_prefixes ? { key_prefixes: [...spec.key_prefixes] } : {}),
      ...(spec.optional_key_suffixes ? { optional_key_suffixes: [...spec.optional_key_suffixes] } : {}),
      ...(spec.wildcard === true ? { wildcard: true } : {}),
    }]),
  );

  return {
    version: CONTRACT_VERSION,
    sources,
    group_parameter: GROUP_PARAMETER,
    match_types: [...MATCH_TYPES],
    parameterless_match_types: [...PARAMETERLESS_MATCH_TYPES],
    operandless_match_types: [...OPERANDLESS_MATCH_TYPES],
    operand_shapes: [...OPERAND_SHAPES],
    match_operands: Object.fromEntries(
      Object.entries(MATCH_OPERANDS).map(([k, v]) => [k, {
        required: [...v.required],
        ...(v.one_of ? { one_of: [...v.one_of] } : {}),
        shapes: { ...(v.shapes ?? {}) },
        ...(v.nested_match_types ? { nested_match_types: [...v.nested_match_types] } : {}),
      }]),
    ),
    mutations: [...MUTATIONS],
    phases: [...PHASES],
    actions: [...ACTIONS],
    action_properties: Object.fromEntries(
      Object.entries(ACTION_PROPERTIES).map(([k, v]) => [k, {
        required: [...v.required],
        defaulted: [...v.defaulted],
        phases: [...v.phases],
        shapes: { ...(v.shapes ?? {}) },
      }]),
    ),
    when_keys: [...WHEN_KEYS],
    exact_route_scope: {
      property: 'when.exact',
      value: true,
      phase: 'request',
      build_scope_required: true,
      method_pattern: EXACT_ROUTE_METHOD.source,
      path_pattern: EXACT_ROUTE_PATH.source,
      dot_segments: false,
    },
    null_valued_properties: NULL_VALUED_PROPERTIES,
    // Except these. They authorise collection rather than protection, so a malformed one costs evidence
    // and never the mitigation — a consumer deriving the general rule would otherwise refuse a document
    // this guard runs.
    null_exempt_properties: [...NULL_EXEMPT_PROPERTIES],
    rule_property_shapes: { ...RULE_PROPERTY_SHAPES },
    enforcement_values: [...ENFORCEMENT_VALUES],
    rule_properties: [...RULE_PROPERTIES],
    build_scope: {
      applies_to: [...BUILD_SCOPE.applies_to],
      usable: { ...BUILD_SCOPE.usable },
      unreadable: BUILD_SCOPE.unreadable,
      local_override: BUILD_SCOPE.local_override,
    },
    capture: {
      version: CAPTURE_VERSION,
      required: ['version', 'raw_chars'],
      additional_properties: false,
      properties: {
        version: { type: 'integer', const: CAPTURE_VERSION },
        raw_chars: { type: 'integer', minimum: 1 },
      },
      // The runtime's ceiling, published apart from the schema on purpose. A schema maximum would have a
      // consumer refuse a rule this guard accepts and runs: asking for more than the ceiling is not an
      // authoring error, it is a request the runtime answers with the ceiling.
      raw_chars_effective_maximum: CAPTURE_RAW_CHARS_MAX,
      // What a guard does with a capture it cannot read, stated rather than left to be discovered.
      unknown_version: 'grants no capture; the rule still applies',
      unreadable: 'grants no capture; the rule still applies',
      raw_chars_note: 'a request for a bounded PREFIX of the body; more than the effective maximum yields the maximum',
    },
    limits: { ...LIMITS },
  };
}
