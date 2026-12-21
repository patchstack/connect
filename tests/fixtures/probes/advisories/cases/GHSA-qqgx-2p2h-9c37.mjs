// ini: a [__proto__] section, or a dotted section starting with __proto__, writes keys onto Object.prototype.
import ini from 'ini';

export default {
  ghsa: 'GHSA-qqgx-2p2h-9c37',
  cve: 'CVE-2020-7788',
  package: 'ini',
  version: '1.3.5',
  affected: '< 1.3.6',
  class: 'Prototype pollution',
  target: 'ini.js decode(str)',
  // The fix ignores a section named __proto__, a __proto__[] key and __proto__ parts of a dotted section name.
  rule: {
    probe: { package: 'ini', versions: '< 1.3.6', file: 'ini.js', function: 'decode' },
    check: {
      any: [
        { on: 'arg:0', type: 'regex', value: '/(?:^|[\\r\\n])[^\\S\\r\\n]*\\[(?:[^\\]\\r\\n]*\\.)?__proto__[.\\]]/' },
        { on: 'arg:0', type: 'regex', value: '/(?:^|[\\r\\n])[^\\S\\r\\n]*__proto__\\[\\]/' },
      ],
    },
  },
  run: (input) => ({ parsed: ini.parse(input) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: ['[section]\nkey=value', '[server.http]\nport=8080\nname = web ; comment\n[proto]\nx=1'],
  unsafe: ['[__proto__]\npolluted=true', '[__proto__.polluted]\nx=1'],
};
