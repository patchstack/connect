// ws, behind a Node server's `upgrade` event. Node stops reading headers at `maxHeadersCount`; a request
// whose Upgrade header comes after that still reaches the listener, and the affected ws reads the missing
// header. Lowered here from 2000 so the request stays small. Node 22 and later refuse such a request
// themselves (431) before any listener sees it; Node 20 passes it on.
import http from 'node:http';
import { WebSocketServer } from 'ws';

export default {
  ghsa: 'GHSA-3h5v-q93c-6h6q',
  package: 'ws',
  rule: {
    probe: { package: 'ws', versions: '>= 8.0.0 < 8.17.1', file: 'lib/websocket-server.js', function: 'WebSocketServer.handleUpgrade' },
    check: { all: [{ on: 'arg:0.method', type: 'equals', value: 'GET' }, { on: 'arg:0.headers.upgrade', type: 'absent' }] },
  },
  start: () => {
    const wss = new WebSocketServer({ noServer: true });
    const server = http.createServer((_req, res) => res.end('ok'));
    server.maxHeadersCount = 6;
    server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => ws.close?.()));
    return server;
  },
  requests: [
    { name: 'a WebSocket handshake', upgrade: ['Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13'], status: 101 },
    { name: 'an Upgrade header past the header limit', upgrade: ['Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', 'X-A: 1', 'X-B: 2', 'Upgrade: websocket'], status: 403, orNode: 431 },
  ],
};
