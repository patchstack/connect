// A function in a bundled request runtime under dist/compiled/next-server: an inherited member on a pointer.
import runtime from 'next/dist/compiled/next-server/form-state.runtime.prod.js';

export default {
  id: 'synthetic-next-follow-pointer',
  package: 'next',
  rule: {
    probe: { package: 'next', versions: '>= 14.3.0 < 14.7.3', file: 'dist/compiled/next-server/form-state.runtime.prod.js', function: 'followPointer' },
    check: { on: 'arg:1', type: 'regex', value: '/(?:^|\\/)(?:__proto__|constructor|prototype|valueOf|toString)(?:\\/|$)/' },
  },
  run: (pointer) => typeof runtime.readFormState({ 0: { a: { b: 1 } } }, pointer),
  shows: (observed) => observed.result === 'function',
  benign: ['0/a', '0/a/b'],
  unsafe: ['0/toString', '0/a/constructor'],
};
