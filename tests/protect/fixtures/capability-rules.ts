// Synthetic rules for the contract 2.14 capabilities, shared by their tests and the benchmark.

/**
 * The generic prototype-pollution rule `deep_key` exists for: one rule for the class, not one per
 * package. Both the body and the query string, since a parser that expands brackets is as much a sink as
 * a JSON merge.
 */
export const POLLUTION_RULE = {
  id: 'synthetic-prototype-pollution',
  title: 'Prototype pollution key in request',
  phase: 'request',
  action: 'block',
  rule_v2: [{
    parameter: ['body', 'query'],
    match: { type: 'deep_key', key: ['__proto__', 'constructor.prototype'] },
  }],
};

/**
 * A routing-bypass rule on the request target as received: a percent-encoded separator, dot or letter in
 * the path, a backslash, or a slash run. None of those survive the normalized `server.REQUEST_URI`.
 */
export const BYPASS_RULE = {
  id: 'synthetic-encoded-path',
  title: 'Encoded path separator, dot or letter in the request path',
  phase: 'request',
  action: 'block',
  rule_v2: [{
    parameter: 'server.REQUEST_URI_RAW',
    match: { type: 'regex', value: String.raw`/^[^?#]*(?:%(?:2[eEfF]|5[cC]|[46][1-9a-fA-F]|[57][0-9aA])|\\|\/\/)/` },
  }],
};
