import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MINIMUM_NODE, nodeSupported, unsupportedNodeMessage } from '../src/node-version.js';

describe('the Node.js version the CLI runs on', () => {
  it('is the one package.json declares', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { engines: { node: string } };
    expect(manifest.engines.node).toBe(`>=${MINIMUM_NODE}`);
  });

  it('refuses an older Node.js and takes the minimum or anything later', () => {
    expect(nodeSupported('20.16.0')).toBe(false);
    expect(nodeSupported('22.11.9')).toBe(false);
    expect(nodeSupported('22.12.0')).toBe(true);
    expect(nodeSupported('22.22.1')).toBe(true);
    expect(nodeSupported('24.0.0')).toBe(true);
    expect(nodeSupported(process.versions.node)).toBe(true);
  });

  it('names both versions and the fix', () => {
    expect(unsupportedNodeMessage('20.16.0')).toBe(
      'Patchstack Connect needs Node.js 22.12.0 or later, and this is Node.js 20.16.0. Upgrade Node.js, then run the command again.',
    );
  });
});
