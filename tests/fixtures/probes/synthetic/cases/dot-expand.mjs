// A dotted key that leads into a shared prototype, read as the keys of the argument object.
import dots from 'dot-expand';

export default {
  id: 'synthetic-dot-expand',
  package: 'dot-expand',
  rule: {
    probe: { package: 'dot-expand', versions: '< 0.9.3 || >= 1.0.6 < 1.4.8', file: 'lib/expand.js', function: 'unfold' },
    check: { on: 'arg:0', type: 'deniedKeys', value: ['__proto__'] },
  },
  run: (source) => ({ unfolded: dots.unfold(source) }),
  shows: (observed) => observed.polluted?.includes('expandFlag') === true,
  benign: [{ 'm.n': 1, 'o.p.q': 2 }, { 'arr.0': 'x', 'arr.1': 'y', proto: true }],
  unsafe: [{ '__proto__.expandFlag': true }],
};
