// A helper inside the exported function, checked on an array of names: a nested entry walks into a
// prototype.
import readEnv from 'env-nest';

export default {
  id: 'synthetic-env-path',
  package: 'env-nest',
  rule: {
    probe: { package: 'env-nest', versions: '< 1.9.8 || >= 2.0.3 < 2.2.8', file: 'env-nest.js', function: 'module.exports.assignPath' },
    check: { on: 'arg:1', type: 'deniedKeys', value: ['constructor', '__proto__'] },
  },
  run: (entries) => readEnv(entries),
  shows: (observed) => observed.polluted?.includes('envFlag') === true,
  benign: [['APP:db:host=local', 'OTHER=1'], ['APP:debug']],
  unsafe: [['APP:__proto__:envFlag=1'], ['APP:constructor:prototype:envFlag=1']],
};
