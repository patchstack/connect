// glob-parent: a glob that opens `{` or `[` and continues with a long run of `/` reaches the enclosure regex.
import globParent from 'glob-parent';

const longestSlashRun = (str) => Math.max(0, ...(str.match(/\/+/g) ?? []).map((run) => run.length));

export default {
  ghsa: 'GHSA-ww39-953v-wcq6',
  cve: 'CVE-2020-28469',
  package: 'glob-parent',
  version: '5.1.1',
  affected: '>= 4.0.0, < 5.1.2',
  class: 'Regular expression denial of service',
  target: 'index.js globParent(str, opts)',
  // The fix drops the `[\/]*.*` part of the enclosure regex, which backtracks on an open `{` or `[` followed by
  // many `/`; the fix rejects no input, so a long slash run after an opening brace stands in for that shape.
  rule: {
    probe: { package: 'glob-parent', versions: '>=4.0.0 <5.1.2', file: 'index.js', function: 'module.exports' },
    check: {
      all: [
        { on: 'arg:0', type: 'regex', value: '/[{[]/' },
        { on: 'arg:0', type: 'regex', value: '/\\/{32,}/' },
      ],
    },
  },
  // The fix changes no result, so the observation records that the input reached the regex with that shape.
  run: (input) => ({ parent: globParent(input), opensEnclosure: /[{[]/.test(input), longestSlashRun: longestSlashRun(input) }),
  shows: (observed) => observed.result?.opensEnclosure === true && observed.result.longestSlashRun >= 32,
  benign: ['src/**/*.{js,ts}', 'path/[ab]/x', 'a//b/*.js'],
  unsafe: ['{' + '/'.repeat(40), '[x' + '/'.repeat(48) + 'y'],
};
