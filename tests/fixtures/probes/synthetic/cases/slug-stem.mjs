// An arrow function as the export, with a length bound and patterns: the dashes before a group are stepped
// over one at a time.
import slugStem from 'slug-stem';

export default {
  id: 'synthetic-slug-stem',
  package: 'slug-stem',
  rule: {
    probe: { package: 'slug-stem', versions: '>=1.2.9 <2.9.1', file: 'lib/stem.js', function: 'module.exports' },
    check: {
      any: [
        { on: 'arg:0', type: 'maxLength', value: 2048 },
        { all: [{ on: 'arg:0', type: 'regex', value: '/[(<]/' }, { on: 'arg:0', type: 'regex', value: '/-{24,}/' }] },
      ],
    },
  },
  run: (pattern) => slugStem(pattern),
  shows: (observed) => observed.result?.steps >= 24,
  benign: ['post-(id)', 'a-b<c>', '-'.repeat(30)],
  unsafe: ['a' + '-'.repeat(30) + '(x)', '-'.repeat(2500) + '<'],
};
