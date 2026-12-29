// Messages on an upgraded socket, long after the request that opened it; the connection's own handler
// catches a decoding error and closes it, so the rule says its callers catch (`scope: caller`), and it
// applies outside a request.
import http from 'node:http';
import { FrameReader } from 'line-frames';

export default {
  id: 'synthetic-frame-chunks',
  rule: {
    probe: { package: 'line-frames', versions: '< 1.5.4', function: 'Assembler.addChunk' },
    check: { on: 'this.header.chunks', match: { type: 'more_than', value: 6 } },
    scope: 'caller',
    outsideRequest: 'block',
  },
  start: () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    server.on('upgrade', (_req, socket, head) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lines\r\n\r\n');
      const reader = new FrameReader((message) => socket.write(`took ${message.data.length}\n`));
      let partial = '';
      const onChunk = (chunk) => {
        partial += chunk;
        const lines = partial.split('\n');
        partial = lines.pop();
        try {
          lines.forEach((line) => reader.feedLine(line));
        } catch {
          socket.end('shut\n');
        }
      };
      socket.on('data', onChunk);
      if (head.length > 0) onChunk(head);
    });
    return server;
  },
  requests: [
    { name: 'a message in 2 chunks', packets: ['#2:put', 'a', 'b'], reply: 'took 2' },
    { name: 'a message in 9 chunks', packets: ['#9:put', ...'abcdefghi'], reply: 'shut' },
  ],
};
