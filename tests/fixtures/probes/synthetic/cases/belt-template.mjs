// A UMD library made inside a factory function: an option written into generated source unchanged.
import belt from 'util-belt';

export default {
  id: 'synthetic-belt-template',
  package: 'util-belt',
  rule: {
    probe: { package: 'util-belt', versions: '< 3.8.1', file: 'belt.js', function: 'anon@9:2.createBelt.buildTemplate' },
    check: { on: 'arg:1.argName', type: 'regex', value: '/[^A-Za-z0-9_$]/' },
  },
  run: (argName) => belt.buildTemplate('Dear [[who]]', { argName }).source,
  shows: (observed) => typeof observed.result === 'string' && observed.result.startsWith('function(q){}'),
  benign: ['row', 'bag', undefined],
  unsafe: ['q){}', 'q){}/*'],
};
