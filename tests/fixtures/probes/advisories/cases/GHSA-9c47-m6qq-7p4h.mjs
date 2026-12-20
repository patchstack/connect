// json5: a __proto__ member replaces the prototype of the parsed object instead of becoming an own property.
import JSON5 from 'json5';

export default {
  ghsa: 'GHSA-9c47-m6qq-7p4h',
  cve: 'CVE-2022-46175',
  package: 'json5',
  version: '2.2.1',
  affected: '>= 2.0.0, < 2.2.2',
  class: 'Prototype pollution',
  target: 'lib/parse.js parse(text, reviver)',
  // The fix defines every member as an own property, so a __proto__ member no longer sets the prototype.
  rule: {
    probe: { package: 'json5', versions: '< 1.0.2 || >= 2.0.0 < 2.2.2', file: 'lib/parse.js', function: 'module.exports' },
    check: { on: 'arg:0', type: 'regex', value: '/(?:^|[^\\w$])__proto__[\'"]?\\s*:/' },
  },
  run: (input) => {
    const parsed = JSON5.parse(input);
    return { parsed, prototypeReplaced: Object.getPrototypeOf(parsed) !== Object.prototype };
  },
  shows: (observed) => observed.result?.prototypeReplaced === true,
  benign: ["{a: 1, b: 'x', // note\n c: [1, 2,],}", '{"proto": {"x": 1}, "text": "__proto__"}'],
  unsafe: ['{__proto__: {polluted: true}}', "{a: 1, '__proto__': {polluted: true}}"],
};
