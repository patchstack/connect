// next: the image optimizer decodes AVIF input it detects from the upstream image's first bytes.
import images from 'next/dist/server/image-optimizer.js';

const ascii = (text) => [...text].map((c) => c.charCodeAt(0));

export default {
  ghsa: 'GHSA-2xp9-vwfh-vxw4',
  cve: null,
  package: 'next',
  version: '15.5.6',
  affected: '>= 10.0.0 < 15.5.24',
  class: 'Unsafe decoding of untrusted input',
  target: 'dist/server/image-optimizer.js detectContentType(buffer)',
  // The fix serves AVIF input as it is instead of decoding it: the input it rejects has the brand
  // `ftypavif` at bytes 4 to 11.
  rule: {
    probe: { package: 'next', versions: '>= 10.0.0 < 15.5.24', file: 'dist/server/image-optimizer.js', function: 'detectContentType' },
    check: { all: ascii('ftypavif').map((value, i) => ({ on: `arg:0.${i + 4}`, type: 'equals', value })) },
  },
  run: (bytes) => images.optimizeImage(Uint8Array.from(bytes)),
  shows: (observed) => observed.result?.contentType === 'image/avif' && observed.result?.decoded === true,
  benign: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0, 0, 0, 0x1c, ...ascii('ftypisom')]],
  unsafe: [[0, 0, 0, 0x1c, ...ascii('ftypavif'), 0, 0, 0, 0]],
};
