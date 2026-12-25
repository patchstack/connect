// A server helper under dist/server, with a `present` check on an optional argument.
import edge from 'next/dist/server/lib/edge-link/pick-origin.js';

export default {
  id: 'synthetic-next-pick-origin',
  package: 'next',
  rule: {
    probe: { package: 'next', versions: '>= 14.1.0 < 14.7.3', file: 'dist/server/lib/edge-link/pick-origin.js', function: 'pickOrigin' },
    check: {
      all: [
        { on: 'arg:2', type: 'present' },
        { on: 'arg:0.path', type: 'regex', value: '/^\\/\\/[^/]/' },
      ],
    },
  },
  run: ({ path, hint }) => edge.pickOrigin({ path }, { origin: 'self.test' }, hint ? { lane: 1 } : undefined),
  shows: (observed) => observed.result?.origin === 'elsewhere.test',
  benign: [{ path: '/assets/a', hint: true }, { path: '//elsewhere.test/a', hint: false }],
  unsafe: [{ path: '//elsewhere.test/b', hint: true }],
};
