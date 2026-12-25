import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { wireProbes } from '../../src/protect/install/probes.js';
import { bundleForNode, repoRoot, scratchDir } from '../probes/helpers.js';

// A build script that instruments node_modules after the build must leave the next build reading the
// original files: a client bundler without the Connect build plugin would otherwise put the probes in the
// browser bundle on every build after the first.

const LIB = 'export function parse(s) { return String(s).split("&"); }\nexport function join(a) { return a.join("&"); }\n';

function app(dir: string): void {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'app', private: true, type: 'module', scripts: { build: 'vite build' }, dependencies: { lib: '1.0.0', express: '5.0.0' }, devDependencies: { vite: '7.0.0' } }, null, 2) + '\n',
    'index.html': '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>\n',
    'src/main.js': "import { parse, join } from 'lib';\ndocument.body.textContent = join(parse(location.search));\n",
    'server.mjs': "import express from 'express';\nexpress().listen(3000);\n",
    'vite.config.mjs': 'export default { logLevel: "silent", build: { minify: false } };\n',
    'node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', type: 'module', main: 'index.js' }),
    'node_modules/lib/index.js': LIB,
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function bundle(dir: string): string {
  const assets = join(dir, 'dist', 'assets');
  return readdirSync(assets).filter((f) => f.endsWith('.js')).sort().map((f) => readFileSync(join(assets, f), 'utf8')).join('\n');
}

describe('a post-build probes instrument step', () => {
  it('leaves the browser bundle byte-identical from one build to the next', async () => {
    const { dir, remove } = scratchDir('rebuild');
    try {
      app(dir);
      // A server beside a client bundle the generic installer wires: the step goes after the build.
      wireProbes(dir, 'generic');
      const build = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts.build as string;
      expect(build).toMatch(/ && patchstack-connect probes instrument /);

      const cli = await bundleForNode(join(repoRoot, 'src', 'cli.ts'), 'cli-for-rebuild');
      const bin = join(dir, '.bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'patchstack-connect'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`);
      chmodSync(join(bin, 'patchstack-connect'), 0o755);
      const env = { PATH: [bin, join(repoRoot, 'node_modules', '.bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: dir, PATCHSTACK_TELEMETRY: '0' };
      const run = () => {
        const out = spawnSync('sh', ['-c', build], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
        expect(out.status, `${out.stdout}\n${out.stderr}`).toBe(0);
        return bundle(dir);
      };

      const first = run();
      expect(first).not.toContain('__patchstack');
      // The step did instrument the dependency, for the server.
      expect(readFileSync(join(dir, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
      const second = run();
      expect(second).toBe(first);
      expect(readFileSync(join(dir, 'node_modules', 'lib', 'index.js'), 'utf8')).toContain('__patchstack_probes');
    } finally {
      remove();
    }
  }, 180_000);
});
