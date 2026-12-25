// A module package with a CommonJS build behind nested conditions; the function is named without a file and
// found in both builds. A reference that opens with two slashes, either way round, leaves the base's host.
import { joinAsset } from 'asset-base';

export default {
  id: 'synthetic-asset-join',
  package: 'asset-base',
  rule: {
    probe: { package: 'asset-base', versions: '>= 2.1.4 <= 2.5.0', function: 'joinAsset' },
    check: {
      any: [
        { on: 'arg:1', type: 'regex', value: '/^\\/\\/[^/]/' },
        { on: 'arg:1', type: 'regex', value: '/^\\/*\\\\/' },
      ],
    },
  },
  run: (ref) => joinAsset('https://cdn.local/assets', ref),
  shows: (observed) => observed.result?.startsWith('//') === true,
  benign: ['img/a.png', '/css/site.css', 'https://mirror.local/lib.js'],
  unsafe: ['//mirror.local/x.js', '/\\mirror.local/x.js', '\\\\mirror.local/x.js'],
};
