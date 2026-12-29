// One IIFE around the library, targeted by fingerprint alone: each run of leader dots is walked again from
// every dot in it.
import entry from 'toc-dots';

export default {
  id: 'synthetic-dot-leaders',
  package: 'toc-dots',
  rule: {
    probe: { package: 'toc-dots', versions: '>=3.0.7 <3.1.5 || >=2.6.10 <2.6.12', file: 'build/toc-dots.js', fingerprint: '2f97d368' },
    check: { on: 'arg:0', type: 'regex', value: '/(?:^|[^.])\\.{40,}[^.]/' },
  },
  run: (line) => entry(line),
  shows: (observed) => observed.result?.steps >= 40,
  benign: ['Preface ... 3', 'Glossary' + '.'.repeat(55)],
  unsafe: ['Glossary' + '.'.repeat(55) + '9'],
};
