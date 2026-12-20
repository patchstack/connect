// pug-code-gen: a string `pretty` option is pasted into the generated source at a mixin call.
import generateCode from 'pug-code-gen';

// The tree pug's parser produces for:
//   mixin item
//     li item
//   ul
//     +item
const AST = {
  type: 'Block',
  nodes: [
    { type: 'Mixin', name: 'item', call: false, block: { type: 'Block', nodes: [{ type: 'Tag', name: 'li', block: { type: 'Block', nodes: [{ type: 'Text', val: 'item' }] } }] } },
    { type: 'Tag', name: 'ul', block: { type: 'Block', nodes: [{ type: 'Mixin', name: 'item', call: true }] } },
  ],
};

export default {
  ghsa: 'GHSA-p493-635q-r6gr',
  cve: 'CVE-2021-21353',
  package: 'pug-code-gen',
  version: '3.0.1',
  affected: '>= 3.0.0, < 3.0.2',
  class: 'Code injection',
  target: 'index.js Compiler(node, options)',
  // The fix throws when options.pretty is a string that is not whitespace only.
  rule: {
    probe: { package: 'pug-code-gen', versions: '>= 3.0.0, < 3.0.2', file: 'index.js', function: 'Compiler' },
    check: {
      all: [
        { not: { on: 'arg:1.pretty', type: 'typeof', value: 'string' } },
        { not: { on: 'arg:1.pretty', type: 'regex', value: '/^\\s*$/' } },
      ],
    },
  },
  run: (options) => ({ source: generateCode(AST, options) }),
  shows: (observed) => typeof observed.result?.source === 'string' && observed.result.source.includes("pug_indent.push('');injected();('');"),
  benign: [{}, { pretty: true }, { pretty: '\t' }],
  unsafe: [{ pretty: "');injected();('" }],
};
