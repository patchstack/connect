// A segment check the writer calls for each part of the path: it lets every string through.
import writePath from 'keypath-write';

export default {
  id: 'synthetic-segment-guard',
  package: 'keypath-write',
  rule: {
    probe: { package: 'keypath-write', versions: '< 3.4.2 || >= 4.0.6 < 4.1.5 || >= 5.0.5 < 5.2.1', file: 'src/assign.js', function: 'assertSegment' },
    check: { on: 'arg:0', type: 'regex', value: '/^(?:prototype|constructor|__proto__)$/' },
  },
  run: (path) => writePath({}, path, 'on'),
  shows: (observed) => observed.polluted?.includes('strayFlag') === true,
  benign: ['prefs/theme/dark', ['prefs', 'protoype']],
  unsafe: ['prefs/__proto__/strayFlag', ['prefs', 'constructor', 'prototype', 'strayFlag']],
};
