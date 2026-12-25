// A handler called from the server's `upgrade` listener, which throws on a missing header.
import http from 'node:http';
import { Gate } from 'pipe-gate';

export default {
  id: 'synthetic-gate-upgrade',
  rule: {
    probe: { package: 'pipe-gate', versions: '>= 1.4.2 < 3.6.2', file: 'lib/gate.js', function: 'Gate.acceptStream' },
    check: { all: [{ on: 'arg:0.method', type: 'equals', value: 'GET' }, { on: 'arg:0.headers.x-gate-ticket', type: 'absent' }] },
  },
  start: () => {
    const gate = new Gate();
    const server = http.createServer((_req, res) => res.end('ok'));
    server.on('upgrade', (req, socket, head) =>
      gate.acceptStream(req, socket, head, () => socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: gate\r\n\r\n')),
    );
    return server;
  },
  requests: [
    { name: 'a handshake with its ticket', upgrade: ['Connection: Upgrade', 'Upgrade: gate', 'X-Gate-Proto: 2', 'X-Gate-Ticket: k1'], status: 101 },
    { name: 'a handshake without a ticket', upgrade: ['Connection: Upgrade', 'Upgrade: gate', 'X-Gate-Proto: 2'], status: 403 },
  ],
};
