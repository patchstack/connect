// A replacer defined inside the exported function, checked through a built-in's getter: a regular
// expression's pattern is copied out unchanged.
import embed from 'state-embed';

export default {
  id: 'synthetic-embed-pattern',
  package: 'state-embed',
  rule: {
    probe: { package: 'state-embed', versions: '< 0.5.4', file: 'lib/embed.js', function: 'module.exports.encodeValue' },
    check: { on: 'arg:1.source', type: 'regex', value: '/[<>&\\u2028\\u2029]/' },
  },
  run: (pattern) => embed({ match: new RegExp(pattern) }),
  shows: (observed) => typeof observed.result === 'string' && /[<>]/.test(observed.result),
  benign: ['^b+$', 'p|q'],
  unsafe: ['<!--', 'a>b'],
};
