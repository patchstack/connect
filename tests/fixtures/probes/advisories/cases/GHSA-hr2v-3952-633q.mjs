// deep-extend: a source with an own __proto__ key is merged into Object.prototype.
import deepExtend from 'deep-extend';

export default {
  ghsa: 'GHSA-hr2v-3952-633q',
  cve: 'CVE-2018-3750',
  package: 'deep-extend',
  version: '0.5.0',
  affected: '< 0.5.1',
  class: 'Prototype pollution',
  target: 'lib/deep-extend.js module.exports(target, ...objects)',
  // The fix reads target and source values through safeGetProperty, which returns undefined for __proto__.
  rule: {
    probe: { package: 'deep-extend', versions: '< 0.5.1', file: 'lib/deep-extend.js', function: 'module.exports' },
    check: { on: 'args', type: 'deniedKeys', value: ['__proto__'] },
  },
  run: (input) => ({ merged: deepExtend({ settings: { theme: 'light' } }, JSON.parse(input)) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: ['{"settings":{"theme":"dark"},"list":[1,2]}', '{"proto":{"a":1}}'],
  unsafe: ['{"__proto__":{"polluted":1}}', '{"settings":{"__proto__":{"polluted":1}}}'],
};
