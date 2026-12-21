// multer: fields are stored with append-field as the multipart body streams in; an error goes to
// `next`, which answers with its status.
import http from 'node:http';
import multer from 'multer';

export default {
  ghsa: 'GHSA-72gw-mp4g-v24j',
  package: 'append-field',
  rule: {
    probe: { package: 'append-field', versions: '< 2.0.0', function: 'appendField' },
    check: { on: 'arg:1', type: 'regex', value: '/^[^\\[]*\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]\\[[^\\]]*\\]/' },
  },
  start: () => {
    const upload = multer();
    return http.createServer((req, res) => {
      upload(req, res, (error) => {
        if (error) {
          res.statusCode = error.status || 500;
          res.end('rejected');
          return;
        }
        res.end(JSON.stringify(Object.keys(req.body)));
      });
    });
  },
  requests: [
    { name: 'flat and nested fields', method: 'POST', path: '/upload', body: 'name=x\ntags[0]=a\ntags[1]=b', status: 200 },
    { name: 'a field nested 11 deep', method: 'POST', path: '/upload', body: `a${'[0]'.repeat(11)}=x`, status: 403 },
  ],
};
