// validator: a string with a long internal whitespace run reaches rtrim's trailing-whitespace regex.
import validator from 'validator';

export default {
  ghsa: 'GHSA-qgmg-gppg-76g5',
  cve: 'CVE-2021-3765',
  package: 'validator',
  version: '13.6.0',
  affected: '< 13.7.0',
  class: 'Regular expression denial of service',
  target: 'lib/rtrim.js and es/lib/rtrim.js rtrim(str, chars)',
  // The fix stops running `/(\s)+$/g` when chars is not given; a long whitespace run followed by more text stands in
  // for the input that regex backtracks on (the fix rejects no input).
  rule: {
    probe: { package: 'validator', versions: '< 13.7.0', function: 'rtrim' },
    check: {
      all: [
        { on: 'arg:1', type: 'absent' },
        { on: 'arg:0', type: 'regex', value: '/(?:^|\\S)\\s{64,}\\S/' },
      ],
    },
  },
  // The fix changes no result, so the observation shows the long internal run went through rtrim and trim.
  run: (input) => ({ rtrim: validator.rtrim(input), trim: validator.trim(input) }),
  shows: (observed) => /\s{64,}\S/.test(observed.result?.rtrim ?? '') && /\s{64,}\S/.test(observed.result.trim),
  benign: ['hello   ', '  padded value  ', 'a b\tc\n'],
  unsafe: ['a' + ' '.repeat(100) + 'b', 'name' + '\t'.repeat(80) + 'x  '],
};
