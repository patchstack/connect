// A function held in a variable, checked on every element of its first argument.
import form from 'form-nest';

export default {
  id: 'synthetic-paren-branch',
  package: 'form-nest',
  rule: {
    probe: { package: 'form-nest', versions: '< 0.14.3', file: 'src/decode.js', function: 'buildBranch' },
    check: { on: 'arg:0.*', type: 'regex', value: '/^\\(?__proto__\\)?$/' },
  },
  run: (text) => {
    const decoded = form.decode(text);
    return { fields: Object.keys(decoded), inherited: decoded.cfg?.nestFlag };
  },
  shows: (observed) => observed.result?.inherited === 'on',
  benign: ['cfg(mode)=1&n=2', 'list()=1&list()=2'],
  unsafe: ['cfg(__proto__)(nestFlag)=on', 'n=1&cfg(__proto__)(nestFlag)=on'],
};
