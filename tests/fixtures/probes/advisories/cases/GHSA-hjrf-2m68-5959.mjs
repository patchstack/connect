// jsonwebtoken: an HS* token is checked with the public key text as its HMAC secret.
import jwt from 'jsonwebtoken';

const PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nAAAAexamplepublickey\n-----END PUBLIC KEY-----';

export default {
  ghsa: 'GHSA-hjrf-2m68-5959',
  cve: 'CVE-2022-23541',
  package: 'jsonwebtoken',
  version: '8.5.1',
  affected: '<= 8.5.1',
  class: 'Algorithm confusion',
  target: 'verify.js module.exports(jwtString, secretOrPublicKey, options, callback)',
  // The fix rejects an HS* token unless the key is symmetric. At entry: an HS* header with a public key text,
  // or with a key retrieval function while the allowed algorithms also include asymmetric ones.
  rule: {
    probe: { package: 'jsonwebtoken', versions: '<= 8.5.1', file: 'verify.js', function: 'module.exports' },
    check: {
      all: [
        // "alg":"HS in the base64url header, at each of its three possible alignments.
        { on: 'arg:0', type: 'regex', value: '/^[^.]*(ImFsZyI6IkhT|bGciOiJIU|YWxnIjoiSF)/' },
        {
          any: [
            { on: 'arg:1', type: 'regex', value: '/-----BEGIN [A-Z ]*(PUBLIC KEY|CERTIFICATE)-----/' },
            {
              all: [
                { not: { on: 'arg:1', type: 'typeof', value: 'function' } },
                { on: 'arg:2.algorithms.*', type: 'regex', value: '/^(RS|PS|ES)/' },
              ],
            },
          ],
        },
      ],
    },
  },
  run: (input) => {
    const token = jwt.sign({ sub: 'user' }, input.signKey, { algorithm: input.signAlg });
    const key = input.keyFunction ? (header, cb) => cb(null, input.verifyKey) : input.verifyKey;
    return new Promise((resolve) => {
      jwt.verify(token, key, input.options, (err, decoded) => resolve(err ? { valid: false, error: err.message } : { valid: true, decoded }));
    });
  },
  shows: (observed) => observed.result?.valid === true,
  benign: [
    { signAlg: 'HS256', signKey: 'shared-secret', verifyKey: 'shared-secret', keyFunction: true, options: { algorithms: ['HS256'] } },
    { signAlg: 'RS256', signKey: PUBLIC_KEY, verifyKey: PUBLIC_KEY, keyFunction: true, options: { algorithms: ['RS256', 'HS256'] } },
    { signAlg: 'HS256', signKey: 'shared-secret', verifyKey: 'shared-secret', options: { algorithms: ['RS256', 'HS256'] } },
  ],
  unsafe: [
    { signAlg: 'HS256', signKey: PUBLIC_KEY, verifyKey: PUBLIC_KEY, keyFunction: true, options: { algorithms: ['RS256', 'HS256'] } },
    { signAlg: 'HS256', signKey: PUBLIC_KEY, verifyKey: PUBLIC_KEY, options: { algorithms: ['RS256', 'HS256'] } },
  ],
};
