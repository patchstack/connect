// ua-parser-js: an over-length user agent with a long whitespace run reaches trim's trailing-whitespace regex.
import UAParser from 'ua-parser-js';

export default {
  ghsa: 'GHSA-fhg7-m89q-25r3',
  cve: 'CVE-2022-25927',
  package: 'ua-parser-js',
  version: '1.0.32',
  affected: '>= 0.8.0, < 1.0.33',
  class: 'Regular expression denial of service',
  // trim is a function expression inside the UMD wrapper, so the rule names it by fingerprint.
  target: 'src/ua-parser.js trim(str, len)',
  // The fix removes trim's `/\s\s*$/` regex; a long whitespace run followed by more text stands in for the input it
  // backtracks on (the fix rejects no input).
  rule: {
    probe: { package: 'ua-parser-js', versions: '>=0.8.0 <1.0.33 || >=0.7.30 <0.7.33', file: 'src/ua-parser.js', fingerprint: '3e29dd74' },
    check: { on: 'arg:0', type: 'regex', value: '/(?:^|\\S)\\s{64,}\\S/' },
  },
  run: (input) => {
    const result = new UAParser(input).getResult();
    return { ua: result.ua, length: result.ua.length, browser: result.browser, engine: result.engine };
  },
  // Cut to 350 characters, so the input went through trim, and still holding the long run that trim's regex scanned.
  shows: (observed) => observed.result?.length === 350 && /\s{64,}\S/.test(observed.result.ua),
  benign: [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0 ' + 'ext/1.0 '.repeat(40),
  ],
  unsafe: ['Mozilla/5.0 (X11) ' + ' '.repeat(200) + 'Firefox/121.0 ' + 'a'.repeat(150)],
};
