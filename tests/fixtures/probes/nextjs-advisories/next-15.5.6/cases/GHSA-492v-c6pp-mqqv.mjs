// next: route parameters are read from prefixed query keys an incoming request can carry.
import web from 'next/dist/server/web/utils.js';

export default {
  ghsa: 'GHSA-492v-c6pp-mqqv',
  cve: 'CVE-2026-44574',
  package: 'next',
  version: '15.5.6',
  affected: '>= 15.4.0 < 15.5.16',
  class: 'Improper authorization',
  target: 'dist/server/web/utils.js normalizeNextQueryParam(key)',
  // The fix stops taking `nxtP` and `nxtI` prefixed keys from the incoming request.
  rule: {
    probe: { package: 'next', versions: '>= 15.4.0 < 15.5.16', file: 'dist/server/web/utils.js', function: 'normalizeNextQueryParam' },
    check: { on: 'arg:0', type: 'regex', value: '/^nxt[PI]./' },
  },
  run: (query) => web.routeParams(query, { slug: 'own' }),
  shows: (observed) => observed.result?.slug === 'other',
  benign: [{ page: '2' }, { nxtP: 'x', next: 'y' }],
  unsafe: [{ nxtPslug: 'other' }],
};
