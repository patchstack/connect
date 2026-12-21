// Fastify 4: the content-type parser is looked up synchronously in the server's `request` event, where
// nothing catches what it throws.
import fastify from 'fastify';

export default {
  ghsa: 'GHSA-455w-c45v-86rg',
  package: 'fastify',
  rule: {
    probe: { package: 'fastify', versions: '>= 4.0.0 < 4.8.1', file: 'lib/contentTypeParser.js', function: 'ContentTypeParser.getParser' },
    check: { on: 'arg:0', type: 'regex', value: '/^(?:constructor|__proto__|toString|valueOf|hasOwnProperty|isPrototypeOf|propertyIsEnumerable|toLocaleString|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)$/' },
  },
  start: () => {
    const app = fastify();
    app.post('/', (body) => JSON.stringify(body));
    return app.server;
  },
  requests: [
    { name: 'a JSON body', method: 'POST', path: '/', body: '{"a":1}', headers: { 'Content-Type': 'application/json' }, status: 200 },
    { name: 'a text body', method: 'POST', path: '/', body: 'hi', headers: { 'Content-Type': 'text/plain' }, status: 200 },
    { name: 'an Object.prototype name as content type', method: 'POST', path: '/', body: 'hi', headers: { 'Content-Type': 'constructor' }, status: 403 },
  ],
};
