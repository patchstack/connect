// nth-check: a formula with a long internal whitespace run reaches the nth-formula regex.
import nthCheckModule from 'nth-check';

// Node's ES module loader hands over the CommonJS exports object, bundlers its `default` export.
const nth = typeof nthCheckModule === 'function' ? { default: nthCheckModule } : nthCheckModule;

export default {
  ghsa: 'GHSA-rp65-9cf3-cjxr',
  cve: 'CVE-2021-3803',
  package: 'nth-check',
  version: '2.0.0',
  affected: '< 2.0.1',
  class: 'Regular expression denial of service',
  target: 'lib/parse.js parse(formula)',
  // The fix replaces the regex with a hand-written parser; a long whitespace run inside the formula stands in for
  // the input the regex backtracks on (the fix rejects no input).
  rule: {
    probe: { package: 'nth-check', versions: '< 2.0.1', file: 'lib/parse.js', function: 'parse' },
    check: { on: 'arg:0', type: 'regex', value: '/\\S\\s{32,}\\S/' },
  },
  run: (input) => {
    try {
      const check = nth.default(input);
      return { matches: [0, 1, 2, 3, 4, 5].filter((i) => check(i)) };
    } catch (error) {
      if (!String(error?.message).startsWith("n-th rule couldn't be parsed")) throw error;
      return { rejected: error.message };
    }
  },
  // Rejected only after the regex ran: the message quotes the trimmed formula with the long run still inside.
  shows: (observed) => /\S\s{32,}\S/.test(observed.result?.rejected ?? ''),
  benign: ['2n+1', 'odd', '-n + 3', '  even  '],
  unsafe: ['2n' + ' '.repeat(40) + '!', '-n' + ' '.repeat(36) + '+ x'],
};
