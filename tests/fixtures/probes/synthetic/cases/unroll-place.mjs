// A class method keyed by a symbol, targeted with its fingerprint: a `..` part takes the item out of the root.
import bundle from 'bundle-unroll';

export default {
  id: 'synthetic-unroll-place',
  package: 'bundle-unroll',
  rule: {
    probe: { package: 'bundle-unroll', versions: '< 1.9.4 || >= 2.0.3 < 2.7.4', file: 'lib/unroller.js', function: 'Unroller.[PLACE]', fingerprint: '8e91942b' },
    check: {
      all: [
        { on: 'this.keepAbsolute', type: 'falsy' },
        { on: 'arg:0.name', type: 'regex', value: '/(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)/' },
      ],
    },
  },
  run: ([settings, name]) => bundle.unroll(settings, [{ name }]),
  shows: (observed) => observed.result?.placed?.some((target) => !target.startsWith('/data/')) === true,
  benign: [[{}, 'x/y.txt'], [{}, '/abs/z.txt'], [{ keepAbsolute: true }, '../kept.txt']],
  unsafe: [[{}, '../escape.txt'], [{}, 'x\\..\\..\\escape.txt']],
};
