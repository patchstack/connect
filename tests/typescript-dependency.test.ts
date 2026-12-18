import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

describe('typescript is not installed with Connect', () => {
  it('is not a runtime dependency', () => {
    expect(pkg.dependencies?.typescript).toBeUndefined();
  });

  it('declares no peer range that could conflict with the app\'s own typescript', () => {
    expect(pkg.peerDependencies?.typescript).toBeUndefined();
    expect(pkg.peerDependenciesMeta?.typescript).toBeUndefined();
  });

  it('is kept external to the bundles', () => {
    const config = readFileSync(new URL('../tsup.config.ts', import.meta.url), 'utf8');
    expect(config).toContain("external: ['typescript']");
  });
});
