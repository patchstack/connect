// lodash: defaultsDeep follows a constructor key to Object and merges its prototype key into Object.prototype.
import _ from 'lodash';

export default {
  ghsa: 'GHSA-jf85-cpcp-j695',
  cve: 'CVE-2019-10744',
  package: 'lodash',
  version: '4.17.11',
  affected: '< 4.17.12',
  class: 'Prototype pollution',
  target: 'lodash.js safeGet(object, key)',
  // The fix makes safeGet return undefined for a constructor key whose value is a function. A check reads
  // own data only, so an inherited constructor (Object's, on a plain object) reads as undefined: the
  // violation is a constructor key whose own value is missing or anything but plain data.
  rule: {
    probe: { package: 'lodash', versions: '< 4.17.12', file: 'lodash.js', function: 'anon@16:2.runInContext.safeGet' },
    check: {
      all: [
        { on: 'arg:1', type: 'equals', value: 'constructor' },
        { on: 'arg:0.constructor', type: 'typeof', value: ['object', 'string', 'number', 'boolean', 'bigint', 'symbol', 'null'] },
      ],
    },
  },
  run: (input) => ({ merged: _.defaultsDeep({ settings: { theme: 'light' } }, JSON.parse(input)) }),
  shows: (observed) => observed.polluted?.includes('polluted') === true,
  benign: ['{"settings":{"theme":"dark","size":2},"list":[1]}', '{"other":{"proto":1}}'],
  unsafe: ['{"constructor":{"prototype":{"polluted":true}}}'],
};
