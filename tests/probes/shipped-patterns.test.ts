import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { probePatternProblem } from '../../src/protect/probes/linear-regex.js';
import { repoRoot } from './helpers.js';

// Every regex a probe rule example ships with (the docs, the advisory fixtures and the advisory case
// tables) is one the runtime accepts: an example the screen refuses would be copied and refused.
const SOURCES = [
  'docs/dormant-probes.md',
  'README.md',
  'tests/fixtures/probes',
  'tests/probes/check-advisories.test.ts',
  'tests/probes/patch-advisories.test.ts',
  'tests/probes/framework-advisories.test.ts',
  'tests/probes/nextjs-advisories.test.ts',
  'tests/probes/advisories.test.ts',
];
const LEAF = /type["']?\s*:\s*["']regex["']\s*,\s*value["']?\s*:\s*(["'`])((?:\\.|(?!\1).)*)\1/g;

function files(path: string): string[] {
  const full = join(repoRoot, path);
  if (!statSync(full).isDirectory()) return [full];
  return readdirSync(full).flatMap((name) => (name === 'node_modules' ? [] : files(join(path, name))));
}

describe('the patterns probe rule examples ship with', () => {
  it('are all in the linear-time subset', () => {
    const refused: string[] = [];
    let seen = 0;
    for (const file of SOURCES.flatMap(files).filter((f) => /\.(?:md|json|mjs|ts|js)$/.test(f))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(LEAF)) {
        // The string's own escapes: a doubled backslash, an escaped quote or slash.
        let pattern = m[2].replace(/\\([\\"'`/])/g, '$1');
        if (file.endsWith('.md')) pattern = pattern.replace(/\\\|/g, '|');
        if (!pattern.startsWith('/')) continue;
        seen++;
        const why = probePatternProblem(pattern);
        if (why) refused.push(`${file.slice(repoRoot.length + 1)}: ${pattern} (${why})`);
      }
    }
    expect(seen).toBeGreaterThan(40);
    expect(refused).toEqual([]);
  });
});
