// Decoded synchronously in the request's own callbacks, with a time bound on the answer.
import createServer from 'payload-kit';

export default {
  id: 'synthetic-media-type',
  rule: {
    probe: { package: 'payload-kit', versions: '< 2.3.1', file: 'lib/decoders.js', function: 'DecoderTable.decoderFor' },
    check: { on: 'arg:0', type: 'regex', value: '/^(?:__proto__|constructor|hasOwnProperty|isPrototypeOf|propertyIsEnumerable|toLocaleString|toString|valueOf|__lookupSetter__)(?:[;\\s]|$)/' },
  },
  start: () => {
    const app = createServer();
    app.accept('/', (decoded) => JSON.stringify(decoded));
    return app.server;
  },
  requests: [
    { name: 'a JSON document', method: 'POST', path: '/', body: '{"n":2}', headers: { 'Content-Type': 'application/json' }, status: 200, within: 2000 },
    { name: 'plain words', method: 'POST', path: '/', body: 'some words', headers: { 'Content-Type': 'text/plain' }, status: 200 },
    { name: 'an inherited member as media type', method: 'POST', path: '/', body: 'some words', headers: { 'Content-Type': '__lookupSetter__' }, status: 403, within: 2000 },
  ],
};
