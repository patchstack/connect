#!/usr/bin/env node
// Per-request cost of the contract 2.14 capabilities: `deep_key` over the parsed body and query, and the
// raw request-target source, with the walk cost of `deep_key`'s key pattern and value match. Each case evaluates the same shaped request against a ruleset without and
// with the capability rule, so the difference is what the rule adds to a request.
//
//   node --expose-gc scripts/bench-engine-capabilities.mjs [iterations]
//
// With --expose-gc, a collection runs before each sample (untimed), so one case's garbage is not
// charged to the next.
//
// The shaping (body parsing) is done once per case and excluded: it is paid whether or not any rule
// reads the body. What is timed is `RuleEngine#evaluate`, which includes the per-request normalization.
import { deepKeyMatch, RuleEngine } from '../src/protect/engine/engine.js';
import { fromNodeRequest } from '../src/protect/engine/node.js';
import { multipartPartHeaders, parseBody } from '../src/protect/engine/fetch.js';

const iterations = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 30;

const BASELINE = [{
  id: 'baseline-sqli',
  rule_v2: [{ parameter: 'post.q', match: { type: 'regex', value: '/union\\s+select/i' } }],
}];
const POLLUTION_RULE = {
  id: 'pollution',
  rule_v2: [{ parameter: ['body', 'query'], match: { type: 'deep_key', key: ['__proto__', 'constructor.prototype'] } }],
};
const BYPASS_RULE = {
  id: 'raw-uri',
  rule_v2: [{
    parameter: 'server.REQUEST_URI_RAW',
    match: { type: 'regex', value: String.raw`/^[^?#]*(?:%(?:2[eEfF]|5[cC]|[46][1-9a-fA-F]|[57][0-9aA])|\\|\/\/)/` },
  }],
};

function nested(depth) {
  return '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
}

const wide = JSON.stringify({
  records: Array.from({ length: 12400 }, (_, i) => ({ id: i, name: `item-${i}`, tags: ['a', 'b'], meta: { constructor: 'x', n: i } })),
});

const CASES = [
  ['small JSON (200 B)', '{"user":{"name":"Ada","email":"ada@example.com"},"items":[1,2,3],"constructor":"x"}'],
  [`wide JSON (${(wide.length / 1024).toFixed(0)} KiB, 62k keys)`, wide],
  ['1 MiB of empty containers', `[${'{},'.repeat(340_000)}{}]`],
  ['nesting depth 900', nested(900)],
  ['nesting depth 5000 (past the normalizer bound)', nested(5000)],
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(fn) {
  for (let i = 0; i < 3; i++) fn();
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    globalThis.gc?.();
    const start = process.hrtime.bigint();
    fn();
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  return median(samples);
}

const time = (engine, shaped) => measure(() => engine.evaluate(shaped));
const PATHS = [['__proto__'], ['constructor', 'prototype']];
// The two optional forms, walked alone: a key-name pattern, and a key whose value must match.
const KEY_PATTERN = { paths: [], keyPattern: /[`"'\\]|^\d{7,}$/, valueMatch: null };
const VALUE_MATCH = { paths: [['type']], keyPattern: null, valueMatch: { type: 'in_array', value: ['__proto__', 'constructor', 'prototype'] } };

const engines = {
  baseline: new RuleEngine({ firewall: BASELINE }),
  deepKey: new RuleEngine({ firewall: [...BASELINE, POLLUTION_RULE] }),
  rawUri: new RuleEngine({ firewall: [...BASELINE, BYPASS_RULE] }),
};

console.log(`median of ${iterations} evaluations, ms per request (Node ${process.version})`);
// The whole-request numbers include normalization, which dominates a large body and varies with GC; the
// walk column is the deep_key search alone, on the same parsed body.
console.log(['case', 'baseline', '+deep_key', 'delta', 'deep_key walk alone', 'key_regex walk', 'value match walk', '+raw URI', 'delta'].join(' | '));
for (const [label, body] of CASES) {
  let shaped;
  try {
    shaped = fromNodeRequest({ method: 'POST', url: '/api/x?y=1', headers: { 'content-type': 'application/json' } }, body);
  } catch (err) {
    console.log(`${label} | could not be parsed: ${err.message}`);
    continue;
  }
  const base = time(engines.baseline, shaped);
  const deep = time(engines.deepKey, shaped);
  const raw = time(engines.rawUri, shaped);
  const walk = measure(() => deepKeyMatch(shaped.body, PATHS));
  const patternWalk = measure(() => deepKeyMatch(shaped.body, KEY_PATTERN));
  const valueWalk = measure(() => deepKeyMatch(shaped.body, VALUE_MATCH));
  const skips = engines.deepKey.evaluate(shaped).skips ?? [];
  console.log([
    `${label}${skips.length ? ` [skips: ${skips.join(',')}]` : ''}`,
    base.toFixed(3), deep.toFixed(3), `${(deep - base).toFixed(3)}`, walk.toFixed(3), patternWalk.toFixed(3), valueWalk.toFixed(3), raw.toFixed(3), `${(raw - base).toFixed(3)}`,
  ].join(' | '));
}

// Multipart: the body parse every multipart request pays, and the part-header record a `multipart.*` rule
// builds on first use. Each body is about 1 MiB, the adapters' default cap.
const MULTIPART_CT = 'multipart/form-data; boundary=b';
const part = (name, content) => `--b\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${content}\r\n`;
const MULTIPART_CASES = [
  ['one 1 MiB file part', `--b\r\ncontent-disposition: form-data; name="f"; filename="a.bin"\r\ncontent-type: application/octet-stream\r\n\r\n${'A'.repeat(1 << 20)}\r\n--b--\r\n`],
  ['20k small fields', Array.from({ length: 20_000 }, (_, i) => part(`f${i}`, 'value')).join('') + '--b--\r\n'],
  ['90k empty parts', '--b\r\n\r\n\r\n'.repeat(90_000) + '--b--\r\n'],
  ['boundary text throughout content', part('a', 'x\r\n--bX'.repeat(150_000)) + '--b--\r\n'],
  ['folded dispositions, 20k parts', Array.from({ length: 20_000 }, (_, i) => `--b\r\ncontent-disposition: form-data;\r\n name="f${i}"\r\n\r\nv\r\n`).join('') + '--b--\r\n'],
];
// A Content-Type two parsers read differently (`b` and `b\t`), so the body is read twice and merged.
MULTIPART_CASES.push(['20k parts named x, two boundaries', Array.from({ length: 20_000 }, (_, i) => part('x', `v${i}`)).join('') + '--b--\r\n', 'multipart/form-data; boundary=b\t']);
console.log('');
console.log('multipart, ms per body');
console.log(['case', 'body parse', 'part-header record'].join(' | '));
for (const [label, body, contentType = MULTIPART_CT] of MULTIPART_CASES) {
  const parse = measure(() => parseBody(body, contentType));
  const headers = measure(() => multipartPartHeaders(body, 'b'));
  console.log([`${label} (${(body.length / 1024).toFixed(0)} KiB)`, parse.toFixed(3), headers.toFixed(3)].join(' | '));
}

// The key-name scan past the walk's budget, on host-built values no adapter produces. The walk's budget is
// set to 0 so the scan runs at once; its own bound is the default unless stated.
const sparse = [];
sparse.length = 1_000_000_000;
sparse[7] = { a: 1 };
sparse[999_999_999] = { b: 1 };
const wideHost = Array.from({ length: 200_000 }, (_, i) => ({ [`k${i}`]: i }));
// With a nested value match the scan checks the value at every key it finds.
const typedHost = Array.from({ length: 200_000 }, (_, i) => ({ type: ['article', `t${i}`] }));
console.log('');
console.log('deep_key key-name scan past the walk budget, ms');
console.log(['case', 'scan', 'result'].join(' | '));
for (const [label, value, scanBound, spec = PATHS] of [
  ['sparse array, length 1e9, 2 elements', sparse, undefined],
  ['200k host objects', wideHost, undefined],
  ['200k host objects, scan bound 100k', wideHost, 100_000],
  ['200k host objects, value match at each key', typedHost, undefined, VALUE_MATCH],
]) {
  const result = deepKeyMatch(value, spec, 0, scanBound);
  console.log([label, measure(() => deepKeyMatch(value, spec, 0, scanBound)).toFixed(3), JSON.stringify(result)].join(' | '));
}
