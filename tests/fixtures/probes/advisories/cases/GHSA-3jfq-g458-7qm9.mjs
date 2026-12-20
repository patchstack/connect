// tar: an entry path with several leading roots stays absolute after one is stripped, so it lands outside cwd.
import tar from 'tar';

const CWD = '/srv/extract';

// A ustar archive of empty files (or directories, for paths ending in '/'), checksums left out.
function archive(paths) {
  const encoder = new TextEncoder();
  const bytes = new Uint8Array(512 * (paths.length + 2));
  paths.forEach((path, i) => {
    const header = bytes.subarray(i * 512, (i + 1) * 512);
    header.set(encoder.encode(path).subarray(0, 100), 0);
    header.set(encoder.encode('00000000000'), 124);
    header[156] = path.endsWith('/') ? 0x35 : 0x30;
  });
  return bytes;
}

export default {
  ghsa: 'GHSA-3jfq-g458-7qm9',
  cve: 'CVE-2021-32804',
  package: 'tar',
  version: '6.1.0',
  affected: '>= 6.0.0, < 6.1.1',
  class: 'Path traversal (arbitrary file write)',
  target: 'lib/unpack.js Unpack[CHECKPATH](entry)',
  // The fix strips every leading root from an absolute entry path; this rule refuses a path with more than one.
  rule: {
    probe: {
      package: 'tar',
      versions: '< 3.2.2 || >= 4.0.0 < 4.4.14 || >= 5.0.0 < 5.0.6 || >= 6.0.0 < 6.1.1',
      file: 'lib/unpack.js',
      function: 'Unpack.[CHECKPATH]',
      fingerprint: 'd822ef64',
    },
    check: {
      all: [
        { on: 'this.preservePaths', type: 'falsy' },
        { on: 'arg:0.path', type: 'regex', value: '/^(?:[A-Za-z]:)?[\\\\/](?:[\\\\/]|[A-Za-z]:[\\\\/])/' },
      ],
    },
  },
  run: (input) => {
    const warnings = [];
    const unpack = tar.x({ cwd: CWD, onwarn: (code, message) => warnings.push(`${code}: ${message}`) });
    unpack.end(archive(input));
    const escaped = unpack.written.filter((w) => !w.path.startsWith(`${CWD}/`)).map((w) => w.path);
    return { written: unpack.written, warnings, escaped };
  },
  shows: (observed) => observed.result?.escaped?.length > 0,
  benign: [['pkg/', 'pkg/file.txt'], ['/abs.txt', 'c:/drive.txt', 'a/../../up.txt']],
  unsafe: [['pkg/file.txt', '////home/user/notes.txt'], ['c:/c:/notes.txt']],
};
