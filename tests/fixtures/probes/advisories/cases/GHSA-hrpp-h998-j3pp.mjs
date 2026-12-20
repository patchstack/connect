// qs: a bracketed __proto__ segment replaces the prototype of a parsed child object.
import qs from 'qs';

export default {
  ghsa: 'GHSA-hrpp-h998-j3pp',
  cve: 'CVE-2022-24999',
  package: 'qs',
  version: '6.10.2',
  affected: '>= 6.10.0, < 6.10.3',
  class: 'Prototype pollution',
  target: 'lib/parse.js parseObject(chain, val, options)',
  // The fix skips a chain segment whose cleaned root is __proto__.
  rule: {
    probe: { package: 'qs', versions: '< 6.10.3', file: 'lib/parse.js', function: 'parseObject' },
    check: { on: 'arg:0.*', type: 'regex', value: '/^\\[?__proto__\\]?$/' },
  },
  run: (input) => {
    const parsed = qs.parse(input);
    return { parsed, childPrototypeReplaced: parsed.a !== undefined && Object.getPrototypeOf(parsed.a) !== Object.prototype };
  },
  shows: (observed) => observed.result?.childPrototypeReplaced === true,
  benign: ['a[b]=1&c=2', 'a[proto]=x&b[]=1'],
  unsafe: ['a[__proto__]=b&a[__proto__]&a[length]=3'],
};
