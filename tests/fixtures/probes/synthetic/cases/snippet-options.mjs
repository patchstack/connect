// A prototype method that reads its options from `this`, checked with `any` and a wildcard path.
import { generate } from 'snippet-gen';

const NOT_A_NAME = '/^\\d|[^\\w$]/';

export default {
  id: 'synthetic-snippet-options',
  package: 'snippet-gen',
  rule: {
    probe: { package: 'snippet-gen', versions: '< 0.7.10', file: 'src/builder.js', function: 'Builder.writeSource' },
    check: {
      any: [
        { on: 'this.opts.outName', type: 'regex', value: NOT_A_NAME },
        { on: 'this.opts.dataVar', type: 'regex', value: NOT_A_NAME },
        { on: 'this.opts.params.*', type: 'regex', value: NOT_A_NAME },
      ],
    },
  },
  run: (settings) => {
    const made = generate('<b>ok</b>', settings);
    return { ok: made.ok, size: made.source.length };
  },
  shows: (observed) => typeof observed.result?.size === 'number',
  benign: [{}, { outName: 'emitLine', params: ['row'] }],
  unsafe: [{ outName: 'a-b' }, { dataVar: 'ctx;x' }, { params: ['fine', 'two words'] }],
};
