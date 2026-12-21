// qs, as Express 4 runs it: the query string is parsed in the first router layer, synchronously in the
// server's `request` event, and a urlencoded body is parsed as the request stream ends.
import http from 'node:http';
import qs from 'qs';

export default {
  ghsa: 'GHSA-hrpp-h998-j3pp',
  package: 'qs',
  rule: {
    probe: { package: 'qs', versions: '< 6.10.3', file: 'lib/parse.js', function: 'parseObject' },
    check: { on: 'arg:0.*', type: 'regex', value: '/^\\[?__proto__\\]?$/' },
  },
  start: () => http.createServer((req, res) => {
    const query = qs.parse(req.url.split('?')[1] ?? '');
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        const form = qs.parse(body);
        res.end(JSON.stringify({ query: Object.keys(query), form: Object.keys(form) }));
      } catch (error) {
        // body-parser hands a parse error to `next`, which answers with its status.
        res.statusCode = error.status || 400;
        res.end('rejected');
      }
    });
  }),
  requests: [
    { name: 'a nested query key', method: 'GET', path: '/q?a[b]=1&c=2', status: 200 },
    { name: 'a __proto__ query segment', method: 'GET', path: '/q?a[__proto__]=b&a[__proto__]&a[length]=5', status: 403 },
    { name: 'a nested form field', method: 'POST', path: '/f', body: 'a[b]=1', status: 200 },
    { name: 'a __proto__ form field', method: 'POST', path: '/f', body: 'a[__proto__]=b&a[__proto__]&a[length]=5', status: 403 },
  ],
};
