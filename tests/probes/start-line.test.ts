import { describe, it, expect } from 'vitest';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serverStartLine } from '../../src/probes/start-line.js';
import { scratchDir } from './helpers.js';

// A server that is itself an installed package has no entry file of the application's for the installer
// to wire: it starts from its bin, which the start line runs with the preload.
describe('the start line for a server that is an installed package', () => {
  it('runs the script a bin links to with the preload, and nothing else', () => {
    const { dir, remove } = scratchDir('start-line');
    try {
      const pkg = join(dir, 'node_modules', 'some-server');
      mkdirSync(join(pkg, 'bin'), { recursive: true });
      mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(join(pkg, 'bin', 'serve'), '#!/usr/bin/env node\nrequire("../lib/app");\n');
      chmodSync(join(pkg, 'bin', 'serve'), 0o755);
      symlinkSync(join('..', 'some-server', 'bin', 'serve'), join(dir, 'node_modules', '.bin', 'some-server'));
      expect(serverStartLine(dir, 'some-server', ['--port', '8080', 'a b'])).toEqual({
        line: 'node --import @patchstack/connect/register ./node_modules/some-server/bin/serve --port 8080 "a b"',
        script: expect.stringContaining('serve'),
      });
      // Not a Node script: no preload can reach it.
      writeFileSync(join(dir, 'node_modules', '.bin', 'shell-tool'), '#!/bin/sh\necho hi\n');
      expect(serverStartLine(dir, 'shell-tool')).toEqual({ problem: expect.stringMatching(/not a Node script/) });
      expect(serverStartLine(dir, 'missing')).toEqual({ problem: expect.stringMatching(/no missing in node_modules\/.bin/) });
      expect(serverStartLine(dir, '../../etc/passwd')).toEqual({ problem: expect.stringMatching(/not the name/) });
    } finally {
      remove();
    }
  });
});
