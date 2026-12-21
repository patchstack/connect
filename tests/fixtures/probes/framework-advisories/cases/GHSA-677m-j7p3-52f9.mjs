// socket.io: packets arrive on an upgraded socket, long after the HTTP request that opened it, and the
// server's client wrapper catches a decoding error and closes that connection. So the rule says its
// callers catch (`scope: caller`).
import http from 'node:http';
import parser from 'socket.io-parser';

export default {
  ghsa: 'GHSA-677m-j7p3-52f9',
  package: 'socket.io-parser',
  rule: {
    probe: { package: 'socket.io-parser', versions: '< 4.2.6', function: 'BinaryReconstructor.takeBinaryData' },
    check: { on: 'this.reconPack.attachments', match: { type: 'more_than', value: 10 } },
    scope: 'caller',
    outsideRequest: 'block',
  },
  start: () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    server.on('upgrade', (_req, socket, head) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n');
      const decoder = new parser.Decoder((packet) => socket.write(`ack ${packet.data.length}\n`));
      let pending = '';
      const ondata = (chunk) => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop();
        // socket.io's Client.ondata: a packet that fails to decode closes the connection.
        try {
          for (const line of lines) decoder.add(line);
        } catch {
          socket.end('closed\n');
        }
      };
      // Bytes that arrived with the upgrade request come as `head`, the rest as socket data.
      socket.on('data', ondata);
      if (head.length > 0) ondata(head);
    });
    return server;
  },
  requests: [
    { name: 'an event with 2 attachments', packets: ['52-["upload"]', 'a', 'b'], reply: 'ack 2' },
    { name: 'an event with 12 attachments', packets: ['512-["upload"]', ...'abcdefghijkl'], reply: 'closed' },
  ],
};
