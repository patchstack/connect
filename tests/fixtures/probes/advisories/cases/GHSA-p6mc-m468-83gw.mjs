// lodash: zipObjectDeep sets a path through __proto__, constructor or prototype onto a shared prototype.
import _ from 'lodash';

export default {
  ghsa: 'GHSA-p6mc-m468-83gw',
  cve: 'CVE-2020-8203',
  package: 'lodash',
  version: '4.17.11',
  affected: '>= 3.7.0, < 4.17.19',
  class: 'Prototype pollution',
  target: 'lodash.js baseSet(object, path, value, customizer)',
  // The fix makes baseSet stop at a __proto__, constructor or prototype key.
  rule: {
    probe: { package: 'lodash', versions: '>= 3.7.0 < 4.17.19', file: 'lodash.js', function: 'anon@16:2.runInContext.baseSet' },
    check: { on: 'arg:1', type: 'deniedKeys', value: ['__proto__', 'constructor', 'prototype'] },
  },
  run: (input) => ({ zipped: _.zipObjectDeep(input, [true, 2]) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: [['a.b[0].c', 'd'], [['x', 'y'], 'proto.z']],
  unsafe: [['__proto__.polluted'], ['a.constructor.prototype.polluted']],
};
