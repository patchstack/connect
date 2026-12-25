// A module build picked by export conditions, a method named without a file: a span that is never closed
// is read to the end of the text.
import { render } from 'wiki-scan';

export default {
  id: 'synthetic-strike-spans',
  package: 'wiki-scan',
  rule: {
    probe: { package: 'wiki-scan', versions: '< 0.9.5', function: 'Scanner.readSpans' },
    check: {
      all: [
        { not: { on: 'this.state.refs', type: 'maxKeys', value: 0 } },
        { on: 'arg:0', type: 'regex', value: '/~[^~]{200}/' },
      ],
    },
  },
  run: (text) => render(text),
  shows: (observed) => observed.result?.steps >= 200,
  benign: ['plain ~struck~ words', '~~~'],
  unsafe: ['~' + 'b'.repeat(240)],
};
