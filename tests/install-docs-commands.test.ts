import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The README and AGENT-INSTALL.md run the installed CLI the same way, and the quick start installs the
// package before it runs any of its commands, so they run the version installed in the project.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string): string => readFileSync(path.join(root, relative), 'utf8');

describe('install docs', () => {
  it('run the CLI with npm as AGENT-INSTALL.md does', () => {
    expect(read('README.md')).not.toContain('npx --no-install patchstack-connect');
    expect(read('README.md')).toContain('`npx @patchstack/connect setup`');
  });

  it('install the package before the quick start runs a command of it', () => {
    const quick = read('AGENT-INSTALL.md').split('## Quick start')[1]!.split('\n## ')[0]!;
    const steps = quick.split('\n').filter((line) => /^\d\. /.test(line));
    expect(steps[0]).toMatch(/^1\. Install `@patchstack\/connect`/);
    expect(steps.findIndex((line) => line.includes('npx @patchstack/connect'))).toBeGreaterThan(0);
  });
});
