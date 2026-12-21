// next (React server): resolving a reference in a client reply walks inherited properties of the
// referenced value, so a reference can reach a constructor.
import runtime from 'next/dist/compiled/next-server/app-page.runtime.prod.js';

export default {
  ghsa: 'GHSA-9qr9-h5gf-34mp',
  cve: 'CVE-2025-55182',
  package: 'next',
  version: '15.5.6',
  affected: '>= 15.0.0 < 15.5.7',
  class: 'Unsafe deserialization',
  target: 'dist/compiled/next-server/app-page.runtime.prod.js getOutlinedModel(response, reference, ...)',
  // The fix walks own properties only. The reply decoder runs inside a library callback that catches
  // what it throws, so the rule may throw outside a request too (`scope: caller`).
  rule: {
    probe: { package: 'next', versions: '>= 15.0.0 < 15.5.7', file: 'dist/compiled/next-server/app-page.runtime.prod.js', function: 'getOutlinedModel' },
    check: { on: 'arg:1', type: 'regex', value: '/(?:^|:)(?:__proto__|constructor|prototype)(?::|$)/' },
    scope: 'caller',
    outsideRequest: 'block',
  },
  run: (reference) => runtime.decodeReply([{ title: 'a', tags: ['x'] }], reference),
  shows: (observed) => observed.result === '(function)',
  benign: ['0', '0:title', '0:tags:0'],
  unsafe: ['0:constructor', '0:tags:constructor'],
};
