// path-to-regexp: two parameters in one segment, as in /:a-:b, compile to captures that overlap the text between them.
import pathToRegexp from 'path-to-regexp';

// Two default `([^\/]+?)` captures in the generated source with only literal, non-slash text between them.
const OVERLAPPING = /\(\[\^\\\/\]\+\?\)\)[^\\(]+\(\?:\(\[\^\\\/\]\+\?\)\)/;

export default {
  ghsa: 'GHSA-9wv6-86v2-598j',
  cve: 'CVE-2024-45296',
  package: 'path-to-regexp',
  version: '0.1.9',
  affected: '< 0.1.10',
  class: 'Regular expression denial of service',
  target: 'index.js pathtoRegexp(path, keys, options)',
  // The fix stops a parameter that follows literal text in the same segment (other than a period) from matching that text.
  rule: {
    probe: { package: 'path-to-regexp', versions: '<0.1.10 || >=0.2.0 <1.9.0 || >=2.0.0 <3.3.0 || >=4.0.0 <6.3.0 || >=7.0.0 <8.0.0', file: 'index.js', function: 'pathtoRegexp' },
    // Two parameters with literal text between, the first with or without its own pattern in
    // parentheses. In one pattern, the text inside the parentheses would be read again from every `:` in
    // it; split in two, each part reads the route once. The second part holds wherever the one pattern
    // held, and also where some other parameter has a pattern: it may flag more routes, never fewer.
    check: {
      any: [
        { on: 'arg:0', type: 'regex', value: '/:\\w+[^\\/\\w:.(]+:\\w+(?![\\w(])/' },
        {
          all: [
            { on: 'arg:0', type: 'regex', value: '/:\\w+\\(/' },
            { on: 'arg:0', type: 'regex', value: '/(?:^|[\\/\\w:.(])[^\\/\\w:.()]*\\)[^\\/\\w:.(]+:\\w+(?![\\w(])/' },
          ],
        },
      ],
    },
  },
  run: (input) => {
    const keys = [];
    const re = pathToRegexp(input, keys);
    return { source: re.source, keys: keys.map((k) => k.name), overlapping: OVERLAPPING.test(re.source) };
  },
  shows: (observed) => observed.result?.overlapping === true,
  benign: ['/users/:id', '/:file.:ext', '/flights/:from-:to(\\w+)'],
  unsafe: ['/flights/:from-:to', '/range/:start~:end/items'],
};
