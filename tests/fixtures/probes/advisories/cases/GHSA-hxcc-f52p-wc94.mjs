// serialize-javascript: a string value shaped like a placeholder is replaced as if it were one.
import serialize from 'serialize-javascript';

// The fixture's fixed stand-in for the UID the affected release takes from Math.random().
const UID = '7c0ffee42a';

export default {
  ghsa: 'GHSA-hxcc-f52p-wc94',
  cve: 'CVE-2020-7660',
  package: 'serialize-javascript',
  version: '2.1.0',
  affected: '< 3.1.0',
  class: 'Code injection',
  target: 'index.js serialize(obj, options) replacer(key, value)',
  // The fix no longer replaces a placeholder that came from a string value, so no string may carry one.
  rule: {
    probe: { package: 'serialize-javascript', versions: '< 3.1.0', file: 'index.js', function: 'module.exports.replacer' },
    check: { on: 'arg:1', type: 'regex', value: '/@__[FRDMSUI]-[0-9a-f]+-\\d+__@/' },
  },
  run: (input) => ({ output: serialize(input) }),
  shows: (observed) => typeof observed.result?.output === 'string' && observed.result.output.includes('"text":/injected/'),
  benign: [
    { pattern: /injected/, text: 'plain text with @__ and __@ in it' },
    { when: new Date(0), names: ['a', 'b'] },
  ],
  unsafe: [{ pattern: /injected/, text: `@__R-${UID}-0__@` }],
};
