// flat: unflatten walks a __proto__ key segment into Object.prototype and sets the next segment there.
import flat from 'flat';

export default {
  ghsa: 'GHSA-2j2x-2gpw-g8fm',
  cve: 'CVE-2020-36632',
  package: 'flat',
  version: '5.0.0',
  affected: '= 5.0.0',
  class: 'Prototype pollution',
  target: 'index.js unflatten(target, opts)',
  // The fix stops unflatten at a __proto__ key segment that has more segments after it.
  rule: {
    probe: { package: 'flat', versions: '< 1.6.2 || >= 2.0.0 < 2.0.2 || 3.0.0 || >= 4.0.0 < 4.0.2 || 5.0.0', file: 'index.js', function: 'unflatten' },
    check: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] },
  },
  run: (input) => ({ unflattened: flat.unflatten(input) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: [{ 'a.b': 1, 'c.d.e': 2 }, { 'list.0': 'x', 'list.1': 'y', proto: true }],
  unsafe: [{ '__proto__.polluted': true }],
};
