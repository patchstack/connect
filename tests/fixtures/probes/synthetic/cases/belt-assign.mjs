// A path writer that follows whatever object a key names, a shared prototype included.
import belt from 'util-belt';

export default {
  id: 'synthetic-belt-assign',
  package: 'util-belt',
  rule: {
    probe: { package: 'util-belt', versions: '>= 2.0.3 < 3.8.1', file: 'belt.js', function: 'anon@9:2.createBelt.assignDeep' },
    check: { on: 'arg:1', type: 'deniedKeys', value: ['prototype', '__proto__', 'constructor'] },
  },
  run: (paths) => belt.nestPairs(paths, paths.map(() => 'on')),
  shows: (observed) => observed.polluted?.includes('beltFlag') === true,
  benign: [['m.n', 'o'], [['m', 'protos', 'n']]],
  unsafe: [['__proto__.beltFlag'], [['m', '__proto__', 'beltFlag']]],
};
