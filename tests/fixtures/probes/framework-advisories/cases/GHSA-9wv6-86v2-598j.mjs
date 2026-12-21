// path-to-regexp 0.1.x through Express 4's router: every request path is matched against the route's
// compiled pattern, and a route with two parameters in one segment backtracks on a long segment.
// GHSA-rhx6-c78j-4q9w is the same pattern, left in 0.1.10 and 0.1.11; the rule covers both.
import http from 'node:http';
import { Layer } from 'express';

export default {
  ghsa: 'GHSA-9wv6-86v2-598j',
  also: ['GHSA-rhx6-c78j-4q9w'],
  package: 'express',
  rule: {
    probe: { package: 'express', versions: '< 4.21.2', file: 'lib/router/layer.js', function: 'Layer.match' },
    check: {
      all: [
        { on: 'this.regexp.source', type: 'regex', value: '/\\(\\[\\^\\\\?\\/\\]\\+\\?\\)\\)(?:[^\\\\(]|\\\\[^\\/])/' },
        { on: 'arg:0', type: 'regex', value: '/(?:^|\\/)[^\\/]{256}/' },
      ],
    },
  },
  start: () => {
    const route = new Layer('/range/:a-:b-:c', {}, null);
    return http.createServer((req, res) => {
      const path = req.url.split('?')[0];
      res.statusCode = route.match(path) ? 200 : 404;
      res.end(JSON.stringify(route.params ?? null));
    });
  },
  requests: [
    { name: 'a matching range', method: 'GET', path: '/range/1-2-3', status: 200 },
    { name: 'another route', method: 'GET', path: '/other', status: 404 },
    { name: 'a long segment of dashes', method: 'GET', path: `/range/${'-'.repeat(3000)}/x`, status: 403, within: 1000 },
  ],
};
