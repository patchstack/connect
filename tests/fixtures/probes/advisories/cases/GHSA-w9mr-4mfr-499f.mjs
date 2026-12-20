// ms: a duration string longer than 100 characters still reaches the duration regex.
import ms from 'ms';

export default {
  ghsa: 'GHSA-w9mr-4mfr-499f',
  cve: 'CVE-2017-20162',
  package: 'ms',
  version: '1.0.0',
  affected: '< 2.0.0',
  class: 'Regular expression denial of service',
  target: 'index.js parse(str)',
  // The fix makes parse return undefined for a string longer than 100 characters.
  rule: {
    probe: { package: 'ms', versions: '< 2.0.0', file: 'index.js', function: 'parse' },
    check: { on: 'arg:0', type: 'maxLength', value: 100 },
  },
  run: (input) => ({ length: input.length, value: ms(input) }),
  shows: (observed) => observed.result?.length > 100 && typeof observed.result.value === 'number',
  benign: ['2 days', '1h', '1.5s'],
  unsafe: ['1'.repeat(120), '2'.repeat(101) + ' ms'],
};
