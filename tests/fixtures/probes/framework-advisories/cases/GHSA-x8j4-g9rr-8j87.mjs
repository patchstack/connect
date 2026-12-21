// React Router 7 behind its Node server: matching runs in the request handler's promise chain. The rule
// names no file: the chunk that carries `matchPath` has a content hash in its name.
import http from 'node:http';
import { matchPath } from 'react-router';

export default {
  ghsa: 'GHSA-x8j4-g9rr-8j87',
  package: 'react-router',
  rule: {
    probe: { package: 'react-router', versions: '>= 6.0.0 < 7.18.3', function: 'matchPath' },
    check: {
      all: [
        { on: 'arg:0.path', type: 'regex', value: '/\\*$/' },
        { on: 'arg:1', type: 'regex', value: '/(?:^|[^\\/])\\/{1024}/' },
      ],
    },
  },
  start: () => http.createServer(async (req, res) => {
    await null;
    const match = matchPath({ path: '/docs/*' }, req.url.split('?')[0]);
    res.statusCode = match ? 200 : 404;
    res.end(JSON.stringify(match?.params ?? null));
  }),
  requests: [
    { name: 'a docs page', method: 'GET', path: '/docs/a/b/c', status: 200 },
    { name: 'a docs path ending in many slashes', method: 'GET', path: `/docs${'/'.repeat(14000)}x`, status: 403 },
  ],
};
