// h3 v1 on Node (Nitro's node-server preset): the body is read in the route's promise chain. The fix
// treats any letter case of `chunked` as chunked; the rule flags a value that says chunked in some case
// other than the one the affected code recognises.
import http from 'node:http';
import { createApp, readRawBody, toNodeListener } from 'h3';

export default {
  ghsa: 'GHSA-mp2g-9vg9-f4cg',
  package: 'h3',
  rule: {
    probe: { package: 'h3', versions: '< 1.15.5', function: 'readRawBody' },
    check: {
      all: [
        { on: 'arg:0.node.req.headers.transfer-encoding', type: 'regex', value: '/chunked/i' },
        { not: { on: 'arg:0.node.req.headers.transfer-encoding', type: 'equals', value: 'chunked' } },
      ],
    },
  },
  start: () => {
    const app = createApp();
    app.use(async (event) => ({ body: (await readRawBody(event)) ?? null }));
    return http.createServer(toNodeListener(app));
  },
  requests: [
    { name: 'a body with Content-Length', method: 'POST', path: '/echo', body: 'hello', status: 200 },
    { name: 'a chunked body', method: 'POST', path: '/echo', body: 'hello', headers: { 'Transfer-Encoding': 'chunked' }, status: 200 },
    { name: 'Transfer-Encoding in mixed case', method: 'POST', path: '/echo', body: 'hello', headers: { 'Transfer-Encoding': 'ChunKed' }, status: 403 },
  ],
};
