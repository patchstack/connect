// A method of an object literal inside a function, checked with an engine match: an inherited member.
import kit from 'view-kit';

const INHERITED = ['__proto__', 'constructor', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf', '__defineGetter__', '__lookupGetter__'];

export default {
  id: 'synthetic-view-field',
  package: 'view-kit',
  rule: {
    probe: { package: 'view-kit', versions: '< 1.11.1', file: 'dist/node/render-core.js', function: 'createView.helpers.pickKey' },
    check: { on: 'arg:1', match: { type: 'in_array', value: INHERITED } },
  },
  run: (key) => kit.createView({ main: (helpers, scope) => typeof helpers.pickKey(scope, key) })({ heading: 'x' }),
  shows: (observed) => observed.result === 'function',
  benign: ['heading'],
  unsafe: ['valueOf', 'isPrototypeOf'],
};
