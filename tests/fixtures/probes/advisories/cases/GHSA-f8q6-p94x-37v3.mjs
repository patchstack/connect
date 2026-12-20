// minimatch: a pattern of any length, with many `{` and no `}`, reaches the brace-expansion guard regex.
import minimatch from 'minimatch';

export default {
  ghsa: 'GHSA-f8q6-p94x-37v3',
  cve: 'CVE-2022-3517',
  package: 'minimatch',
  version: '3.0.4',
  affected: '< 3.0.5',
  class: 'Regular expression denial of service',
  target: 'minimatch.js Minimatch(pattern, options)',
  // The fix rejects a pattern longer than 64 KiB (65536 characters) before brace expansion.
  rule: {
    probe: { package: 'minimatch', versions: '< 3.0.5', file: 'minimatch.js', function: 'Minimatch' },
    check: { on: 'arg:0', type: 'maxLength', value: 65536 },
  },
  run: (input) => {
    const mm = new minimatch.Minimatch(input.pattern);
    return { patternLength: mm.pattern.length, parts: mm.set.length, matched: minimatch(input.path, input.pattern) };
  },
  shows: (observed) => observed.result?.patternLength > 65536 && observed.result.parts >= 1,
  benign: [
    { path: 'a/b.js', pattern: '**/*.{js,ts}' },
    { path: 'src/x.ts', pattern: 'src/*.{js,ts}' },
    { path: 'docs/readme.md', pattern: 'docs/?eadme.md' },
  ],
  unsafe: [{ path: 'a', pattern: '{'.repeat(32) + 'a'.repeat(65536) }],
};
