// handlebars: in compat mode a path segment literal is pasted between double quotes in the generated source.
import Handlebars from 'handlebars';

export default {
  ghsa: 'GHSA-765h-qjxv-5f44',
  cve: 'CVE-2021-23383',
  package: 'handlebars',
  version: '4.7.6',
  affected: '< 4.7.7',
  class: 'Template injection',
  target: 'dist/cjs/handlebars/compiler/javascript-compiler.js JavaScriptCompiler.prototype.depthedLookup(name)',
  // The fix emits the name with JSON.stringify, so a quote, backslash or line break can no longer end the string literal.
  rule: {
    probe: { package: 'handlebars', versions: '< 4.7.7', file: 'dist/cjs/handlebars/compiler/javascript-compiler.js', function: 'JavaScriptCompiler.depthedLookup' },
    check: { on: 'arg:0', type: 'regex', value: '/["\\\\\\r\\n\\u2028\\u2029]/' },
  },
  run: (input) => ({ source: Handlebars.precompile(input.template, input.options) }),
  shows: (observed) => typeof observed.result?.source === 'string' && observed.result.source.includes('(depths, "a" + injected + "")'),
  benign: [
    { template: '<p>{{name}}</p>', options: { compat: true } },
    { template: '{{[first name]}} {{user.[last-name]}}', options: { compat: true } },
    { template: '{{[a" + injected + "]}}', options: {} },
  ],
  unsafe: [{ template: '{{[a" + injected + "]}}', options: { compat: true } }],
};
