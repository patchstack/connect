// Two builds of one function (CommonJS in lib, module syntax in es/lib): trailing whitespace is tested one
// character at a time.
import guard from 'text-guard';

export default {
  id: 'synthetic-strip-tail',
  package: 'text-guard',
  rule: {
    probe: { package: 'text-guard', versions: '< 7.3.2', function: 'stripTail' },
    check: {
      all: [
        { on: 'arg:1', type: 'absent' },
        { on: 'arg:0', type: 'regex', value: '/(?:^|\\S)\\s{50,}\\S/' },
      ],
    },
  },
  run: (text) => guard.stripTail(text),
  shows: (observed) => observed.result?.steps >= 50,
  benign: ['\tx\t', 'b' + '\t'.repeat(70), ['p', 'q']],
  unsafe: ['b' + '\t'.repeat(70) + 'c'],
};
