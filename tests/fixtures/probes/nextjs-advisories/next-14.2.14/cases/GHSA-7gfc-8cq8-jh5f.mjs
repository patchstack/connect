// next: without i18n configured, locale keys in an incoming query are taken as the request's locale.
import base from 'next/dist/server/base-server.js';

export default {
  ghsa: 'GHSA-7gfc-8cq8-jh5f',
  cve: 'CVE-2024-51479',
  package: 'next',
  version: '14.2.14',
  affected: '>= 9.5.5 <= 14.2.14',
  class: 'Improper authorization',
  target: 'dist/server/base-server.js Server.attachRequestMeta(req, parsedUrl)',
  // Without i18n, the fix removes the `__nextLocale` keys from the incoming query: the input it rejects
  // carries them. (With i18n configured, valid locales are kept; this rule is for apps without i18n.)
  rule: {
    probe: { package: 'next', versions: '>= 9.5.5 < 14.2.15', file: 'dist/server/base-server.js', function: 'Server.attachRequestMeta' },
    check: {
      any: [
        { on: 'arg:1.query.__nextLocale', type: 'present' },
        { on: 'arg:1.query.__nextDefaultLocale', type: 'present' },
        { on: 'arg:1.query.__nextInferredLocaleFromDefault', type: 'present' },
      ],
    },
  },
  run: (query) => new base.default().localeOf(query),
  shows: (observed) => observed.result === 'fr',
  benign: [{ page: '1' }, { locale: 'fr' }],
  unsafe: [{ __nextLocale: 'fr' }],
};
