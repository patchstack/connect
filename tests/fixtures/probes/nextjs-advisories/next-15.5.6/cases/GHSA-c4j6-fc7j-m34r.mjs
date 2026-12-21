// next: a WebSocket upgrade proxied for a rewrite takes its destination from an absolute request URL.
import proxy from 'next/dist/server/lib/router-utils/proxy-request.js';

export default {
  ghsa: 'GHSA-c4j6-fc7j-m34r',
  cve: 'CVE-2026-44578',
  package: 'next',
  version: '15.5.6',
  affected: '>= 13.4.13 < 15.5.16',
  class: 'Server-side request forgery',
  target: 'dist/server/lib/router-utils/proxy-request.js proxyRequest(req, res, parsedUrl, upgradeHead)',
  // The fix stops taking an absolute request URL as the destination of an upgrade.
  rule: {
    probe: { package: 'next', versions: '>= 13.4.13 < 15.5.16', file: 'dist/server/lib/router-utils/proxy-request.js', function: 'proxyRequest' },
    check: {
      all: [
        { on: 'arg:3', type: 'present' },
        { on: 'arg:0.url', type: 'regex', value: '/^[a-z][a-z0-9+.-]*:/i' },
      ],
    },
  },
  run: ({ url, upgrade }) => proxy.proxyRequest({ url }, {}, { host: 'upstream.test', pathname: '/socket' }, upgrade ? new Uint8Array(0) : undefined),
  shows: (observed) => observed.result?.connectTo === 'other.test',
  benign: [{ url: '/socket', upgrade: true }, { url: 'http://other.test/page', upgrade: false }],
  unsafe: [{ url: 'http://other.test/internal', upgrade: true }],
};
