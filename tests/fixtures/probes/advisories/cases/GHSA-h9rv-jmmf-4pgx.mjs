// serialize-javascript: a regular expression is written back with toString(), so '<' and '>' in its source stay unescaped.
import serialize from 'serialize-javascript';

export default {
  ghsa: 'GHSA-h9rv-jmmf-4pgx',
  cve: 'CVE-2019-16769',
  package: 'serialize-javascript',
  version: '2.1.0',
  affected: '< 2.1.1',
  class: 'Cross-site scripting',
  target: 'index.js serialize(obj, options) replacer(key, value)',
  // The fix writes a regular expression as new RegExp(serialize(source), flags), which escapes '<', '>' and line separators.
  rule: {
    probe: { package: 'serialize-javascript', versions: '< 2.1.1', file: 'index.js', function: 'module.exports.replacer' },
    check: { on: 'arg:1.source', type: 'regex', value: '/[<>\\u2028\\u2029]/' },
  },
  run: (input) => ({ output: serialize(input) }),
  shows: (observed) => typeof observed.result?.output === 'string' && observed.result.output.includes('/<b>injected/'),
  benign: [
    { name: '<b>text</b>', pattern: new RegExp('ab+c', 'i') },
    { list: [1, 'two', null], when: { re: new RegExp('[a-z]+', 'g') } },
  ],
  unsafe: [{ pattern: new RegExp('<b>injected') }],
};
