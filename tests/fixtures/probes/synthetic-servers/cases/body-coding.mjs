// An ES module handler chain whose handler runs in the route's promise chain, checked on a header deep in
// its context argument.
import http from 'node:http';
import { createChain, collectBody, toListener } from 'handler-chain';

export default {
  id: 'synthetic-body-coding',
  rule: {
    probe: { package: 'handler-chain', versions: '< 0.8.7', file: 'dist/handler-chain.mjs', function: 'collectBody' },
    check: {
      all: [
        { on: 'arg:0.raw.req.headers.content-encoding', type: 'regex', value: '/identity/i' },
        { not: { on: 'arg:0.raw.req.headers.content-encoding', type: 'equals', value: 'identity' } },
      ],
    },
  },
  start: () => {
    const chain = createChain();
    chain.add(async (ctx) => ({ body: (await collectBody(ctx)) ?? null }));
    return http.createServer(toListener(chain));
  },
  requests: [
    { name: 'a body without a content coding', method: 'POST', path: '/collect', body: 'payload-1', status: 200 },
    { name: 'a body marked identity', method: 'POST', path: '/collect', body: 'payload-1', headers: { 'Content-Encoding': 'identity' }, status: 200 },
    { name: 'the identity coding in capitals', method: 'POST', path: '/collect', body: 'payload-1', headers: { 'Content-Encoding': 'IDENTITY' }, status: 403 },
  ],
};
