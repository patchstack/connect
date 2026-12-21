import { describe, it, expect } from 'vitest';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serverStartLine } from '../../src/probes/start-line.js';
import { spawnSync } from 'node:child_process';
import { repoRoot, scratchDir } from './helpers.js';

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
      // pnpm's shim: a shell script that runs Node on the package's script.
      const store = join(dir, 'node_modules', '.pnpm', 'pnpm-server@1.0.0', 'node_modules', 'pnpm-server');
      mkdirSync(join(store, 'lib'), { recursive: true });
      writeFileSync(join(store, 'lib', 'main.js'), 'require("http");\n');
      writeFileSync(join(dir, 'node_modules', '.bin', 'pnpm-server'), [
        '#!/bin/sh',
        'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
        'if [ -x "$basedir/node" ]; then',
        '  exec "$basedir/node"  "$basedir/../.pnpm/pnpm-server@1.0.0/node_modules/pnpm-server/lib/main.js" "$@"',
        'else',
        '  exec node  "$basedir/../.pnpm/pnpm-server@1.0.0/node_modules/pnpm-server/lib/main.js" "$@"',
        'fi',
        '',
      ].join('\n'));
      expect(serverStartLine(dir, 'pnpm-server')).toMatchObject({ line: 'node --import @patchstack/connect/register ./node_modules/.pnpm/pnpm-server@1.0.0/node_modules/pnpm-server/lib/main.js' });
      // Through the CLI: everything after `--` is the server's, flags included.
      const cli = spawnSync(process.execPath, [join(repoRoot, 'dist', 'cli.js'), 'probes', 'start-line', 'some-server', '--', '--port', '8080', '--include', 'x'], { cwd: dir, encoding: 'utf8' });
      expect(cli.status, cli.stderr).toBe(0);
      expect(cli.stdout.trim()).toBe('node --import @patchstack/connect/register ./node_modules/some-server/bin/serve --port 8080 --include x');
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
