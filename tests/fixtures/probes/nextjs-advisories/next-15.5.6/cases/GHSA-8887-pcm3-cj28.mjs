// next: the image optimizer decodes TIFF input it detects from the upstream image's first bytes.
import images from 'next/dist/server/image-optimizer.js';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46];

export default {
  ghsa: 'GHSA-8887-pcm3-cj28',
  cve: 'CVE-2026-154800',
  package: 'next',
  version: '15.5.6',
  affected: '>= 15.5.0 <= 15.5.29',
  class: 'Uncontrolled resource consumption',
  target: 'dist/server/image-optimizer.js detectContentType(buffer)',
  // The fix serves TIFF input as it is instead of decoding it: the input it rejects starts with a TIFF
  // byte-order mark (`II*\0` or `MM\0*`).
  rule: {
    probe: { package: 'next', versions: '>= 15.5.0 < 15.5.31', file: 'dist/server/image-optimizer.js', function: 'detectContentType' },
    check: {
      any: [
        { all: [{ on: 'arg:0.0', type: 'equals', value: 73 }, { on: 'arg:0.1', type: 'equals', value: 73 }, { on: 'arg:0.2', type: 'equals', value: 42 }, { on: 'arg:0.3', type: 'equals', value: 0 }] },
        { all: [{ on: 'arg:0.0', type: 'equals', value: 77 }, { on: 'arg:0.1', type: 'equals', value: 77 }, { on: 'arg:0.2', type: 'equals', value: 0 }, { on: 'arg:0.3', type: 'equals', value: 42 }] },
      ],
    },
  },
  run: (bytes) => images.optimizeImage(Uint8Array.from(bytes)),
  shows: (observed) => observed.result?.contentType === 'image/tiff' && observed.result?.decoded === true,
  benign: [PNG, JPEG, [0x49, 0x49, 0x2b, 0x01]],
  unsafe: [[0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0], [0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8]],
};
