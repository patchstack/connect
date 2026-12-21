// ws: an upgrade request without an Upgrade header throws in handleUpgrade, which crashes the server.
import { WebSocketServer } from 'ws';

// The request as Node's HTTP server hands it to an `upgrade` listener: `headers` is a getter over
// `rawHeaders`, so the rule is tested against what a real server passes, not a plain object. The edge
// build of this case has no Node HTTP module and passes the plain object.
function nodeRequest(input) {
  const IncomingMessage = globalThis.process?.getBuiltinModule?.('node:http')?.IncomingMessage;
  if (typeof IncomingMessage !== 'function') return input;
  const { method, headers } = input;
  const raw = Object.entries(headers).flat();
  const request = new IncomingMessage(null);
  request._addHeaderLines(raw, raw.length);
  request.method = method;
  return request;
}

// A socket that records what the server writes to it.
function recordingSocket() {
  return {
    written: [],
    on() {
      return this;
    },
    once() {
      return this;
    },
    write(data) {
      this.written.push(data);
      return true;
    },
    end(data) {
      if (data !== undefined) this.written.push(data);
    },
    destroy() {},
  };
}

export default {
  ghsa: 'GHSA-3h5v-q93c-6h6q',
  cve: 'CVE-2024-37890',
  package: 'ws',
  version: '8.17.0',
  affected: '>= 8.0.0, < 8.17.1',
  class: 'Denial of service (uncaught exception)',
  target: 'lib/websocket-server.js WebSocketServer.handleUpgrade(req, socket, head, cb)',
  // The fix answers a GET request with no Upgrade header with 400 instead of reading the missing header.
  rule: {
    probe: {
      package: 'ws',
      versions: '>= 2.1.0 < 5.2.4 || >= 6.0.0 < 6.2.3 || >= 7.0.0 < 7.5.10 || >= 8.0.0 < 8.17.1',
      file: 'lib/websocket-server.js',
      function: 'WebSocketServer.handleUpgrade',
    },
    check: {
      all: [
        { on: 'arg:0.method', type: 'equals', value: 'GET' },
        { on: 'arg:0.headers.upgrade', type: 'absent' },
      ],
    },
  },
  run: (input) => {
    const server = new WebSocketServer({ noServer: true });
    const socket = recordingSocket();
    let opened = null;
    server.handleUpgrade(nodeRequest(input), socket, new Uint8Array(0), (ws) => {
      opened = ws.readyState === 1;
    });
    return { written: socket.written.join(''), opened };
  },
  shows: (observed) => observed.error === 'TypeError',
  benign: [
    {
      method: 'GET',
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
    },
    { method: 'GET', headers: { connection: 'Upgrade', upgrade: 'h2c', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } },
    { method: 'POST', headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } },
  ],
  unsafe: [{ method: 'GET', headers: { connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }],
};
