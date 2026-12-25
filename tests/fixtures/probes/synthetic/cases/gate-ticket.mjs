// A class method that throws on a header it expects every client to send.
import { Gate } from 'pipe-gate';

export default {
  id: 'synthetic-gate-ticket',
  package: 'pipe-gate',
  rule: {
    probe: { package: 'pipe-gate', versions: '>= 1.4.2 < 3.6.2 || >= 4.1.2 < 4.1.4', file: 'lib/gate.js', function: 'Gate.acceptStream' },
    check: {
      all: [
        { on: 'arg:0.method', type: 'equals', value: 'GET' },
        { on: 'arg:0.headers.x-gate-ticket', type: 'absent' },
      ],
    },
  },
  run: (req) => {
    const gate = new Gate();
    let seen;
    gate.acceptStream(req, {}, new Uint8Array(3), (stream, info) => (seen = { stream, info }));
    return seen;
  },
  shows: (observed) => observed.error === 'TypeError',
  benign: [
    { method: 'GET', headers: { 'x-gate-proto': '2', 'x-gate-ticket': ' k1 ' } },
    { method: 'PUT', headers: { 'x-gate-proto': '2', 'x-gate-ticket': 'k1' } },
  ],
  unsafe: [{ method: 'GET', headers: { 'x-gate-proto': '2' } }],
};
