// ejs: outputFunctionName, localsName and destructuredLocals are pasted into the generated template source.
import ejs from 'ejs';

const NOT_IDENTIFIER = '/^[0-9]|[^0-9a-zA-Z_$]/';

export default {
  ghsa: 'GHSA-phwq-j96m-2c2q',
  cve: 'CVE-2022-29078',
  package: 'ejs',
  version: '3.1.6',
  affected: '< 3.1.7',
  class: 'Template injection',
  target: 'lib/ejs.js Template.prototype.compile()',
  // The fix throws unless outputFunctionName, localsName and every destructuredLocals entry is a JS identifier.
  rule: {
    probe: { package: 'ejs', versions: '< 3.1.7', file: 'lib/ejs.js', function: 'Template.compile' },
    check: {
      any: [
        { on: 'this.opts.outputFunctionName', type: 'regex', value: NOT_IDENTIFIER },
        { on: 'this.opts.localsName', type: 'regex', value: NOT_IDENTIFIER },
        { on: 'this.opts.destructuredLocals.*', type: 'regex', value: NOT_IDENTIFIER },
      ],
    },
  },
  run: (input) => {
    const fn = ejs.compile(input.template, input.opts);
    return { output: fn(input.data), source: fn.source };
  },
  shows: (observed) => typeof observed.result?.source === 'string' && observed.result.source.includes('injected'),
  benign: [
    { template: '<p><%= name %></p>', data: { name: 'a<b' }, opts: {} },
    { template: '<%- name %>', data: { name: 'x' }, opts: { outputFunctionName: 'echo', localsName: 'it', destructuredLocals: ['name', '$a'] } },
  ],
  unsafe: [
    { template: '<%= name %>', data: { name: 'x' }, opts: { outputFunctionName: 'x;injected=1;s' } },
    { template: '<%= name %>', data: { name: 'x' }, opts: { destructuredLocals: ['name', 'a = injected()'] } },
  ],
};
