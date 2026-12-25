// A field read that leaves out only `__proto__`: an inherited method name reads a function the value never owned.
import belt from 'util-belt';

export default {
  id: 'synthetic-belt-pluck',
  package: 'util-belt',
  rule: {
    probe: { package: 'util-belt', versions: '>= 3.2.5 < 3.8.1', file: 'belt.js', function: 'anon@9:2.createBelt.fieldOf' },
    check: {
      all: [
        { on: 'arg:1', type: 'in', value: ['constructor', 'toString', 'valueOf'] },
        { not: { on: 'arg:1', type: 'ownKeyOf', ref: 'arg:0' } },
      ],
    },
  },
  run: ([object, key]) => belt.pluck(object, key),
  shows: (observed) => ['Array', 'toString'].includes(observed.result),
  benign: [[{ size: 3 }, 'size'], [{ constructor: 'custom' }, 'constructor'], [{ toString: 0 }, 'toString']],
  unsafe: [[{ size: 3 }, 'toString'], [[], 'constructor']],
};
