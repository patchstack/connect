// A query string decoded in the server's `request` event, and a form body decoded once the whole stream is read.
import http from 'node:http';
import form from 'form-nest';

async function readAll(stream) {
  const parts = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts).toString('utf8');
}

export default {
  id: 'synthetic-nest-query-body',
  rule: {
    probe: { package: 'form-nest', versions: '< 0.14.3', file: 'src/decode.js', function: 'buildBranch' },
    check: { on: 'arg:0.*', type: 'in', value: ['__proto__', '(__proto__)'] },
  },
  start: () => http.createServer(async (req, res) => {
    const search = new URL(req.url, 'http://local.test').search.slice(1);
    try {
      const fromQuery = form.decode(search);
      const fromBody = req.method === 'POST' ? form.decode(await readAll(req)) : {};
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ fromQuery: Object.keys(fromQuery), fromBody: Object.keys(fromBody) }));
    } catch (error) {
      res.statusCode = error.status || 422;
      res.end('not decoded');
    }
  }),
  requests: [
    { name: 'a grouped search field', method: 'GET', path: '/search?opt(view)=list&page=3', status: 200 },
    { name: 'a search field through __proto__', method: 'GET', path: '/search?opt(__proto__)(flag)=1', status: 403 },
    { name: 'a grouped submitted field', method: 'POST', path: '/submit', body: 'opt(view)=grid', status: 200 },
    { name: 'a submitted field through __proto__', method: 'POST', path: '/submit', body: 'opt(__proto__)(flag)=1', status: 403 },
  ],
};
