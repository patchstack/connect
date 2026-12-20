// merge: merge.recursive copies a nested __proto__ key and writes into Object.prototype.
import merge from 'merge';

export default {
  ghsa: 'GHSA-7wpw-2hjm-89gp',
  cve: 'CVE-2020-28499',
  package: 'merge',
  version: '2.1.0',
  affected: '< 2.1.1',
  class: 'Prototype pollution',
  target: 'lib/src/index.js _recursiveMerge(base, extend)',
  // The fix skips __proto__, constructor and prototype keys in _recursiveMerge.
  rule: {
    probe: { package: 'merge', versions: '< 2.1.1', file: 'lib/src/index.js', function: '_recursiveMerge' },
    check: { on: 'arg:1', type: 'deniedKeys', value: ['__proto__', 'constructor', 'prototype'] },
  },
  run: (input) => ({ merged: merge.recursive({ settings: { theme: 'light' } }, JSON.parse(input)) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: ['{"settings":{"theme":"dark","size":2}}', '{"other":{"proto":1}}'],
  unsafe: ['{"settings":{"__proto__":{"polluted":1}}}'],
};
