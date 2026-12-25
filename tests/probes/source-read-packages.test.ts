import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planProbes } from '../../src/probes/transform.js';

// Real package files whose error messages and minified code read, as text, names that functions elsewhere in
// the same file also have. None of those reads is of a function's own binding, so leaving functions as
// written for a source-text read must take no probe away from them.
//
// The packages are large and not dependencies of this repository, so the files are read from
// PS_TEST_PROBE_PACKAGES, a folder holding `next/` and `h3/` as installed (a node_modules folder, or the
// published tarballs unpacked under those names), or else from this repository's node_modules. The
// patterns these files contain are reproduced in small sources in transform.test.ts, which always run.
const root = process.env.PS_TEST_PROBE_PACKAGES ?? fileURLToPath(new URL('../../node_modules', import.meta.url));

const packages = [
  {
    name: 'next',
    version: '15.5.6',
    files: (dir: string) =>
      readdirSync(join(dir, 'dist/compiled/next-server'))
        .filter((f) => f.endsWith('.prod.js'))
        .map((f) => `dist/compiled/next-server/${f}`),
  },
  { name: 'h3', version: '2.1.2', files: () => ['dist/h3.mjs'] },
];

for (const pkg of packages) {
  const dir = join(root, pkg.name);
  const manifest = join(dir, 'package.json');
  const found = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version : undefined;
  const why =
    found === undefined
      ? `${pkg.name} is not installed; set PS_TEST_PROBE_PACKAGES to a folder holding ${pkg.name}@${pkg.version}`
      : found !== pkg.version
        ? `${pkg.name}@${found} is installed, not ${pkg.version}; set PS_TEST_PROBE_PACKAGES to a folder holding ${pkg.name}@${pkg.version}`
        : null;
  describe.skipIf(why !== null)(why ? `source-text reads in ${pkg.name} (skipped: ${why})` : `source-text reads in ${pkg.name}@${pkg.version}`, () => {
    it('leaves every function with its probe', () => {
      const info = { name: pkg.name, version: pkg.version, dir };
      const files = pkg.files(dir);
      expect(files.length).toBeGreaterThan(0);
      let probes = 0;
      const read: string[] = [];
      for (const rel of files) {
        const file = join(dir, rel);
        const plan = planProbes(readFileSync(file, 'utf8'), { file, package: info });
        expect(plan, rel).not.toBeNull();
        probes += plan!.probes.length;
        for (const s of plan!.skipped) if (s.reason === 'source-read') read.push(`${rel}: ${s.name}`);
      }
      expect(read).toEqual([]);
      expect(probes).toBeGreaterThan(pkg.name === 'next' ? 10000 : 200);
    });
  });
}
