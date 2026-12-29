// An overlay's recursion, checked across all its arguments: a `__proto__` key read from JSON.
import layered from 'layer-config';

export default {
  id: 'synthetic-overlay-deep',
  package: 'layer-config',
  rule: {
    probe: { package: 'layer-config', versions: '>= 5.1.4 < 6.0.3', file: 'dist/layer.js', function: '_overlay' },
    check: { on: 'args', type: 'deniedKeys', value: ['constructor', '__proto__', 'prototype'] },
  },
  run: (json) => layered({ theme: { color: 'red' } }, JSON.parse(json)),
  shows: (observed) => observed.polluted?.includes('layerFlag') === true,
  benign: ['{"theme":{"size":3}}', '{"_proto_":{"y":2}}'],
  unsafe: ['{"__proto__":{"layerFlag":1}}', '{"theme":{"__proto__":{"layerFlag":1}}}'],
};
