// semver: a range with a long run of whitespace reaches the range-parsing regexes unchanged.
import semver from 'semver';

export default {
  ghsa: 'GHSA-c2qf-rxjj-qqgw',
  cve: 'CVE-2022-25883',
  package: 'semver',
  version: '7.5.1',
  affected: '>= 7.0.0, < 7.5.2',
  class: 'Regular expression denial of service',
  target: 'classes/range.js Range.parseRange(range)',
  // The fix collapses every whitespace run in a range to one space before parsing; a long run stands in for what it removes.
  rule: {
    probe: { package: 'semver', versions: '>=7.0.0 <7.5.2 || >=6.0.0 <6.3.1 || >=2.0.0-alpha <5.7.2', file: 'classes/range.js', function: 'Range.parseRange' },
    check: { on: 'arg:0', type: 'regex', value: '/\\s{16,}/' },
  },
  run: (input) => {
    const range = new semver.Range(input);
    return { raw: range.raw, range: range.range, satisfies: semver.satisfies('1.5.0', input) };
  },
  shows: (observed) => /\s{16,}/.test(observed.result?.raw ?? ''),
  benign: ['>=1.2.3 <2.0.0', '>= 1.0.0  <  1.9.0 || 3.0.0', '1.0.0 - 2.0.0'],
  unsafe: ['>=1.2.3' + ' '.repeat(40) + '<2.0.0', '>=' + ' '.repeat(24) + '1.0.0'],
};
