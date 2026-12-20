// shell-quote: the drive-letter range [A-z]: also covers the backtick, so `` `: `` leaves the next metacharacter unescaped.
import { quote } from 'shell-quote';

export default {
  ghsa: 'GHSA-g4rg-993r-mgx7',
  cve: 'CVE-2021-42740',
  package: 'shell-quote',
  version: '1.7.2',
  affected: '>= 1.6.3, <= 1.7.2',
  class: 'Command injection',
  target: 'index.js exports.quote(xs)',
  // The fix narrows the drive prefix to [A-Za-z]:, so none of [ \ ] ^ _ ` before a ':' protects the next character.
  rule: {
    probe: { package: 'shell-quote', versions: '>= 1.6.3, <= 1.7.2', file: 'index.js', function: 'exports.quote' },
    check: { on: 'arg:0.*', type: 'regex', value: '/[\\[\\\\\\]^_`]:/' },
  },
  run: (args) => ({ line: quote(args) }),
  // A backtick that no backslash escapes.
  shows: (observed) => typeof observed.result?.line === 'string' && /(^|[^\\])`/.test(observed.result.line),
  benign: [
    ['ls', 'C:\\dir', 'a:b'],
    ['echo', 'it`s', 'x y', 'c:$HOME'],
  ],
  unsafe: [['echo', '`:`injected`']],
};
