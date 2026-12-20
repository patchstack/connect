// handlebars: strict mode reads a path segment with `name in obj`, so inherited members such as constructor resolve.
import Handlebars from 'handlebars';

const PROTOTYPE_MEMBERS = ['constructor', '__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'];

export default {
  ghsa: 'GHSA-f2jv-r9rf-7988',
  cve: 'CVE-2021-23369',
  package: 'handlebars',
  version: '4.7.6',
  affected: '< 4.7.7',
  class: 'Prototype access',
  target: 'dist/cjs/handlebars/runtime.js template(templateSpec, env) container.strict(obj, name, loc)',
  // The fix reads the property through lookupProperty, which refuses members that are not the object's own.
  rule: {
    probe: { package: 'handlebars', versions: '< 4.7.7', file: 'dist/cjs/handlebars/runtime.js', function: 'template.container.strict' },
    check: { on: 'arg:1', match: { type: 'in_array', value: PROTOTYPE_MEMBERS } },
  },
  run: (input) => ({ output: Handlebars.compile(input.template, input.options)(input.data) }),
  shows: (observed) => observed.result?.output === 'Object',
  benign: [
    { template: '{{user.name}}', options: { strict: true }, data: { user: { name: 'a<b' } } },
    { template: '{{constructor.name}}', options: {}, data: {} },
  ],
  unsafe: [{ template: '{{constructor.name}}', options: { strict: true }, data: {} }],
};
