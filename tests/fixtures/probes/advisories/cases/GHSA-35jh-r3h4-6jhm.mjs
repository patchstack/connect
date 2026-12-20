// lodash: the template variable option is placed unchecked into the generated function source.
import _ from 'lodash';

export default {
  ghsa: 'GHSA-35jh-r3h4-6jhm',
  cve: 'CVE-2021-23337',
  package: 'lodash',
  version: '4.17.11',
  affected: '< 4.17.21',
  class: 'Code injection',
  target: 'lodash.js template(string, options, guard)',
  // The fix throws when options.variable contains ( ) = , { } [ ] / or whitespace.
  rule: {
    probe: { package: 'lodash', versions: '< 4.17.21', file: 'lodash.js', function: 'anon@16:2.runInContext.template' },
    check: { on: 'arg:1.variable', type: 'regex', value: '/[()=,{}\\[\\]\\/\\s]/' },
  },
  run: (input) => ({ source: _.template(input.string, input.options).source }),
  shows: (observed) => typeof observed.result?.source === 'string' && observed.result.source.startsWith('function(data = "injected")'),
  benign: [{ string: 'Hello <%= data.name %>', options: { variable: 'data' } }, { string: 'Hello <%= name %>' }],
  unsafe: [{ string: 'Hello', options: { variable: 'data = "injected"' } }],
};
