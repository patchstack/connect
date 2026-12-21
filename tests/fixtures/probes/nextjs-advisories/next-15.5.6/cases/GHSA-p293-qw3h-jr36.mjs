// next: a cache key becomes a file path for the ISR cache without a check that it stays in the cache.
import cache from 'next/dist/server/lib/incremental-cache/file-system-cache.js';

const DIST = '/srv/app/.next/server';

export default {
  ghsa: 'GHSA-p293-qw3h-jr36',
  cve: 'CVE-2026-75604',
  package: 'next',
  version: '15.5.6',
  affected: '>= 13.4 < 15.5.24',
  class: 'Path traversal',
  target: 'dist/server/lib/incremental-cache/file-system-cache.js FileSystemCache.getFilePath(pathname, kind)',
  // The fix keeps the path inside the cache directory: the input it rejects has a `..` segment or a
  // backslash (a separator on Windows).
  rule: {
    probe: { package: 'next', versions: '>= 13.4 < 15.5.24', file: 'dist/server/lib/incremental-cache/file-system-cache.js', function: 'FileSystemCache.getFilePath' },
    check: { on: 'arg:0', type: 'regex', value: '/(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)|\\\\/' },
  },
  run: (pathname) => new cache.default({ serverDistDir: DIST }).getFilePath(pathname, 'app'),
  shows: (observed) => typeof observed.result === 'string' && !observed.result.startsWith(`${DIST}/`),
  benign: ['/blog/post-1.html', '/notes/a..b.html'],
  unsafe: ['/../../../outside.html'],
};
