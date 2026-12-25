// `module.exports` as the function, with a check of nested all, any, not and typeof.
import tickets from 'ticket-sign';

const part = (value) => btoa(JSON.stringify(value));
const ticket = (head, mac) => `${part(head)}~${part({ who: 'w1' })}~${mac}`;

export default {
  id: 'synthetic-ticket-kind',
  package: 'ticket-sign',
  rule: {
    probe: { package: 'ticket-sign', versions: '<= 3.0.9', file: 'check.js', function: 'module.exports' },
    check: {
      any: [
        { all: [{ on: 'arg:0', type: 'regex', value: '/^[^~]*~[^~]*~$/' }, { not: { on: 'arg:2.kinds.*', type: 'equals', value: 'unsealed' } }] },
        {
          all: [
            { on: 'arg:1', type: 'regex', value: '/-----BEGIN [A-Z ]*CERTIFICATE-----/' },
            { on: 'arg:1', type: 'typeof', value: 'function' },
          ],
        },
      ],
    },
  },
  run: ([t, key, settings]) => tickets.check(t, key, settings),
  shows: (observed) => observed.result?.who === 'w1',
  benign: [
    [ticket({ kind: 'mac' }, 'k3y-value1'), 'k3y-value1-long', {}],
    [ticket({ kind: 'unsealed' }, ''), 'k', { kinds: ['unsealed'] }],
    [ticket({ kind: 'mac' }, '-----BEGIN'), () => '-----BEGIN CERTIFICATE-----', {}],
  ],
  unsafe: [[ticket({ kind: 'unsealed' }, ''), 'k', {}], [ticket({ kind: 'mac' }, '-----BEGIN'), '-----BEGIN CERTIFICATE-----\nzz', {}]],
};
