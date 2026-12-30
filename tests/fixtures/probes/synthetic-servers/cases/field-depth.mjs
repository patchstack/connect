// A field setter called once the body has streamed in, through a middleware that hands errors to `next`.
import http from 'node:http';
import fields from 'field-tree';

export default {
  id: 'synthetic-field-depth',
  rule: {
    probe: { package: 'field-tree', versions: '< 0.6.3', file: 'lib/set-field.js', function: 'module.exports' },
    check: { on: 'arg:1', type: 'regex', value: '/^[^.]*\\.[^.]*\\.[^.]*\\.[^.]*\\.[^.]*\\.[^.]*\\.[^.]*\\.[^.]*\\./' },
  },
  start: () => {
    const middleware = fields();
    return http.createServer((req, res) => {
      middleware(req, res, (error) => {
        if (error) {
          res.statusCode = error.status || 500;
          res.end('declined');
          return;
        }
        res.end(JSON.stringify(Object.keys(req.fields)));
      });
    });
  },
  requests: [
    { name: 'single and dotted fields', method: 'POST', path: '/form', body: 'name=x\ntags.0=a\ntags.1=b', status: 200 },
    { name: 'a field nested 10 deep', method: 'POST', path: '/form', body: `f${'.k'.repeat(9)}=x`, status: 403 },
  ],
};
