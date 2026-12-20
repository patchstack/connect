// minimist: _.constructor.constructor.prototype reaches Function.prototype, which the earlier fix left open.
import minimist from 'minimist';

export default {
  ghsa: 'GHSA-xvch-5gv4-984h',
  cve: 'CVE-2021-44906',
  package: 'minimist',
  version: '1.2.0',
  affected: '>= 1.0.0, < 1.2.6',
  class: 'Prototype pollution',
  target: 'index.js setKey(obj, keys, value)',
  // The fix stops setKey at a __proto__ key and at a constructor key whose value is a function.
  rule: {
    probe: { package: 'minimist', versions: '< 0.2.4 || >= 1.0.0 < 1.2.6', file: 'index.js', function: 'module.exports.setKey' },
    check: { on: 'arg:1', type: 'deniedKeys', value: ['__proto__', 'constructor'] },
  },
  run: (input) => ({ argv: minimist(input) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: [['--port=8080'], ['--a.b.c', 'd', '--no-color']],
  unsafe: [['--_.constructor.constructor.prototype.polluted', 'yes']],
};
