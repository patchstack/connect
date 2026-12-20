// minimist: a dotted option name through __proto__ or constructor.prototype sets a key on Object.prototype.
import minimist from 'minimist';

export default {
  ghsa: 'GHSA-vh95-rmgr-6w4m',
  cve: 'CVE-2020-7598',
  package: 'minimist',
  version: '1.2.0',
  affected: '>= 1.0.0, < 1.2.3',
  class: 'Prototype pollution',
  target: 'index.js setArg(key, val, arg)',
  // The fix stops setKey at a __proto__ key and replaces Object, Number, String and Array prototypes reached through constructor.prototype.
  rule: {
    probe: { package: 'minimist', versions: '< 0.2.1 || >= 1.0.0 < 1.2.3', file: 'index.js', function: 'module.exports.setArg' },
    check: { on: 'arg:0', type: 'regex', value: '/(?:^|\\.)__proto__(?:\\.|$)|(?:^|\\.)(?<!constructor\\.)constructor\\.prototype(?:\\.|$)/' },
  },
  run: (input) => ({ argv: minimist(input) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: [['--a.b', '1', '-x'], ['--port=8080', 'file.txt']],
  unsafe: [['--__proto__.polluted', 'yes'], ['--constructor.prototype.polluted=yes']],
};
