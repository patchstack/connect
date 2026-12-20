// cookie: name, domain and path are checked only for field content, so ';' inside them adds attributes.
import cookie from 'cookie';

export default {
  ghsa: 'GHSA-pxg6-pf52-xh8x',
  cve: 'CVE-2024-47764',
  package: 'cookie',
  version: '0.6.0',
  affected: '< 0.7.0',
  class: 'Header attribute injection',
  target: 'index.js serialize(name, val, options)',
  // The fix requires a token name, a hostname domain and a path without control characters or ';'.
  rule: {
    probe: { package: 'cookie', versions: '< 0.7.0', file: 'index.js', function: 'serialize' },
    check: {
      any: [
        { not: { on: 'arg:0', type: 'regex', value: "/^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$/" } },
        { all: [{ on: 'arg:2.domain', type: 'truthy' }, { not: { on: 'arg:2.domain', type: 'regex', value: '/^[.a-z0-9-]+$/i' } }] },
        { all: [{ on: 'arg:2.path', type: 'truthy' }, { not: { on: 'arg:2.path', type: 'regex', value: '/^[\\u0020-\\u003A\\u003D-\\u007E]*$/' } }] },
      ],
    },
  },
  run: ([name, value, options]) => {
    const header = cookie.serialize(name, value, options);
    const attributes = header.split(';').slice(1).map((a) => a.trim().split('=')[0]);
    // Every option used here adds at most one attribute; more than that came from inside a field.
    return { header, attributes, extra: attributes.length - Object.keys(options ?? {}).length };
  },
  shows: (observed) => observed.result?.extra > 0,
  benign: [
    ['sid', 'a b;c', { path: '/', domain: 'example.com', httpOnly: true }],
    ['__Host-id', 'x', { path: '/app/a=b', domain: '.example.com', secure: true, sameSite: 'lax' }],
  ],
  unsafe: [
    ['sid', 'abc', { path: '/;Domain=example.org' }],
    ['sid; Max-Age=0', 'abc', {}],
  ],
};
