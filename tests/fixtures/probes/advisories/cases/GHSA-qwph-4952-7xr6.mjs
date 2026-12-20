// jsonwebtoken: an unsigned token with a falsy key and no algorithms option verifies as alg "none".
import jwt from 'jsonwebtoken';

export default {
  ghsa: 'GHSA-qwph-4952-7xr6',
  cve: 'CVE-2022-23540',
  package: 'jsonwebtoken',
  version: '8.5.1',
  affected: '< 9.0.0',
  class: 'Signature verification skipped',
  target: 'verify.js module.exports(jwtString, secretOrPublicKey, options, callback)',
  // The fix accepts a token with an empty signature only when options.algorithms names "none".
  rule: {
    probe: { package: 'jsonwebtoken', versions: '< 9.0.0', file: 'verify.js', function: 'module.exports' },
    check: {
      all: [
        { on: 'arg:0', type: 'regex', value: '/^[^.]*\\.[^.]*\\.$/' },
        { not: { on: 'arg:2.algorithms.*', type: 'equals', value: 'none' } },
      ],
    },
  },
  run: (input) => {
    const token = jwt.sign({ sub: 'user' }, input.signKey, { algorithm: input.signAlg });
    return new Promise((resolve) => {
      jwt.verify(token, input.verifyKey, input.options, (err, decoded) => resolve(err ? { valid: false, error: err.message } : { valid: true, decoded }));
    });
  },
  shows: (observed) => observed.result?.valid === true,
  benign: [
    { signAlg: 'HS256', signKey: 'shared-secret', verifyKey: 'shared-secret', options: { algorithms: ['HS256'] } },
    { signAlg: 'HS256', signKey: 'shared-secret', verifyKey: 'shared-secret' },
    { signAlg: 'none', signKey: null, verifyKey: null, options: { algorithms: ['none'] } },
  ],
  unsafe: [{ signAlg: 'none', signKey: null, verifyKey: undefined }],
};
