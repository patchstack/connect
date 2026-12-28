// A function declaration exported by name, with a check of `any` over `not`, `truthy` and nested `all`.
import links from 'header-line';

export default {
  id: 'synthetic-link-header',
  package: 'header-line',
  rule: {
    probe: { package: 'header-line', versions: '< 1.8.4', file: 'src/link.js', function: 'formatLink' },
    check: {
      any: [
        { not: { on: 'arg:0', type: 'regex', value: '/^[\\w\\/.:?=&%~-]+$/' } },
        { all: [{ on: 'arg:2.rel', type: 'truthy' }, { not: { on: 'arg:2.rel', type: 'regex', value: '/^[a-z][a-z0-9-]*$/' } }] },
        { all: [{ on: 'arg:2.media', type: 'truthy' }, { not: { on: 'arg:2.media', type: 'regex', value: '/^[a-z0-9 ,()-]+$/i' } }] },
      ],
    },
  },
  run: ([target, title, params]) => links.formatLink(target, title, params),
  shows: (observed) => /anchor=|rel=preload/.test(observed.result),
  benign: [['/docs/2', 'Next', { rel: 'onward', media: 'screen' }], ['/x', 'X', {}]],
  unsafe: [['/a>; rel=preload', 'A', {}], ['/a', 'A', { rel: 'onward; anchor=/b' }], ['/a', 'A', { media: 'print; anchor=/b' }]],
};
