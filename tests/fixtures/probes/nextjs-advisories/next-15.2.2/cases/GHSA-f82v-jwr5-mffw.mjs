// next: an incoming `x-middleware-subrequest` header survives the internal-header filter, and a request
// carrying it is not run through middleware.
import ipc from 'next/dist/server/lib/server-ipc/utils.js';

export default {
  ghsa: 'GHSA-f82v-jwr5-mffw',
  cve: 'CVE-2025-29927',
  package: 'next',
  version: '15.2.2',
  affected: '>= 15.0 < 15.2.3',
  class: 'Improper authorization',
  target: 'dist/server/lib/server-ipc/utils.js filterInternalHeaders(headers)',
  // The fix removes the header from incoming requests: the input it rejects carries it.
  rule: {
    probe: { package: 'next', versions: '>= 11.1.4 < 12.3.5 || >= 13.0.0 < 13.5.9 || >= 14.0.0 < 14.2.25 || >= 15.0.0 < 15.2.3', file: 'dist/server/lib/server-ipc/utils.js', function: 'filterInternalHeaders' },
    check: { on: 'arg:0.x-middleware-subrequest', type: 'present' },
  },
  run: (headers) => ipc.runsMiddleware({ ...headers }),
  shows: (observed) => observed.result === false,
  benign: [{ accept: 'text/html' }, { 'x-middleware-rewrite': '/elsewhere' }],
  unsafe: [{ 'x-middleware-subrequest': 'middleware' }],
};
