// marked: with link definitions present, a run of escaped brackets reaches the reflink search regex.
import { marked } from 'marked';

export default {
  ghsa: 'GHSA-5v2h-r2cx-5xgj',
  cve: 'CVE-2022-21681',
  package: 'marked',
  version: '4.0.9',
  affected: '< 4.0.10',
  class: 'Regular expression denial of service',
  target: 'lib/marked.cjs and lib/marked.esm.js Lexer.inlineTokens(src, tokens)',
  // The fix rebuilds the reflink and nolink patterns so an escaped bracket matches one way only; it rejects no
  // input, so a run of escaped brackets while link definitions exist stands in for what the old patterns backtrack on.
  rule: {
    probe: { package: 'marked', versions: '< 4.0.10', function: 'Lexer.inlineTokens' },
    check: {
      all: [
        { on: 'this.tokens.links', type: 'maxKeys', value: 0 },
        { on: 'arg:0', type: 'regex', value: '/\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?\\\\[\\[\\]][^\\\\]?/' },
      ],
    },
  },
  run: (input) => ({ html: marked.parse(input), links: Object.keys(marked.lexer(input).links) }),
  // The paragraph of escaped brackets was lexed while link definitions existed, the only time the search regex runs.
  shows: (observed) => observed.result?.links?.length > 0 && /(?:\[\]\(){6,}/.test(observed.result.html),
  benign: [
    'see [link][ref]\n\n[ref]: http://example.com',
    'plain \\[escaped\\] text and \\[more\\]',
    '[a]: /a\n\n[a] and [b] \\[c\\]',
  ],
  unsafe: ['[x]: x\n\n' + '\\[\\]('.repeat(8), '[a]: /a\n\n[a] ' + '\\[\\]('.repeat(6)],
};
