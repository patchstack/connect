// dot-prop: a __proto__ path segment lets set write onto Object.prototype.
import dotProp from 'dot-prop';

export default {
  ghsa: 'GHSA-ff7x-qrg7-qggm',
  cve: 'CVE-2020-8116',
  package: 'dot-prop',
  version: '5.1.0',
  affected: '>= 5.0.0, < 5.1.1',
  class: 'Prototype pollution',
  target: 'index.js getPathSegments(path)',
  // The fix makes getPathSegments return no segments when one of them is __proto__, prototype or constructor.
  rule: {
    probe: { package: 'dot-prop', versions: '< 4.2.1 || >= 5.0.0 < 5.1.1', file: 'index.js', function: 'getPathSegments' },
    check: { on: 'arg:0', type: 'regex', value: '/(?:^|[^\\\\]\\.|^\\.)(?:__proto__|prototype|constructor)(?:\\.|$)/' },
  },
  run: (input) => ({ object: dotProp.set({}, input, true) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: ['a.b.c', 'a\\.__proto__', 'settings.protocol'],
  unsafe: ['__proto__.polluted', 'a.constructor.prototype.polluted'],
};
