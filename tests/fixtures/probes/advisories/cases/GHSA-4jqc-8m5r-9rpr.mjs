// set-value: a path key given as an array passes the unsafe-key test and then names __proto__.
import setValue from 'set-value';

export default {
  ghsa: 'GHSA-4jqc-8m5r-9rpr',
  cve: 'CVE-2021-23440',
  package: 'set-value',
  version: '4.0.0',
  affected: '>= 4.0.0, < 4.0.1',
  class: 'Prototype pollution',
  target: 'index.js validateKey(key)',
  // The fix converts a key that is not a string or number with String() before testing it against __proto__, constructor and prototype.
  rule: {
    probe: { package: 'set-value', versions: '< 2.0.1 || >= 3.0.0 < 3.0.3 || >= 4.0.0 < 4.0.1', file: 'index.js', function: 'validateKey' },
    check: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__', 'constructor', 'prototype'] },
  },
  run: (input) => {
    const target = {};
    setValue(target, input.path, input.value);
    return { target };
  },
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: [{ path: 'a.b', value: 1 }, { path: ['a', 'b'], value: 2 }, { path: [['a'], 'proto'], value: 3 }],
  unsafe: [{ path: [['__proto__'], 'polluted'], value: true }],
};
