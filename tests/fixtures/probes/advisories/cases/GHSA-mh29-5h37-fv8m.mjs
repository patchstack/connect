// js-yaml: a << merge of a mapping with a __proto__ key replaces the prototype of the mapping it merges into.
import yaml from 'js-yaml';

export default {
  ghsa: 'GHSA-mh29-5h37-fv8m',
  cve: 'CVE-2025-64718',
  package: 'js-yaml',
  version: '4.1.0',
  affected: '>= 4.0.0, < 4.1.1',
  class: 'Prototype pollution',
  target: 'lib/loader.js mergeMappings(state, destination, source, overridableKeys)',
  // The fix copies a merged __proto__ key as an own property instead of assigning it.
  rule: {
    probe: { package: 'js-yaml', versions: '< 3.14.2 || >= 4.0.0 < 4.1.1', function: 'mergeMappings' }, // no file: lib/loader.js for require, dist/js-yaml.mjs for import
    check: { on: 'arg:2', type: 'deniedKeys', value: ['__proto__'] },
  },
  run: (input) => {
    const parsed = yaml.load(input);
    const replaced = Object.keys(parsed).filter((k) => {
      const v = parsed[k];
      return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype;
    });
    return { parsed, prototypeReplaced: replaced };
  },
  shows: (observed) => observed.result?.prototypeReplaced?.includes('x') === true,
  benign: [
    'a: 1\nb:\n  <<: {c: 2}\n  d: 3',
    'base: &b {name: one}\nitem:\n  <<: [*b, {more: 2}]\n  extra: true\nown: {__proto__: {kept: true}}',
  ],
  unsafe: ['base: &b {__proto__: {polluted: true}}\nx:\n  <<: *b'],
};
