import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { wireInstrumentScript } from '../../src/protect/install/probes.js';
import { bundleForNode, repoRoot, scratchDir } from '../probes/helpers.js';

// The build script the installer writes puts the originals back before the build and instruments after
// it, so a client bundler without the Connect build plugin never reads instrumented files: not on a
// second build, and not on one with PATCHSTACK_PROBES off, where `probes instrument` changes nothing.

const LIB = 'export function parse(s) { return String(s).split("&"); }\nexport function join(a) { return a.join("&"); }\n';

function app(dir: string): void {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'app', private: true, type: 'module', scripts: { build: 'vite build' }, dependencies: { lib: '1.0.0' } }, null, 2) + '\n',
    'index.html': '<!doctype html><html><body><script type="module" src="/src/main.js"></script></body></html>\n',
    'src/main.js': "import { parse, join } from 'lib';\ndocument.body.textContent = join(parse(location.search));\n",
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

describe('the build script the installer writes, built again', () => {
  it('leaves the browser bundle byte-identical, with probes on and with PATCHSTACK_PROBES off', async () => {
    const { dir, remove } = scratchDir('rebuild-off');
    try {
      app(dir);
      expect(wireInstrumentScript(dir, '*,profile:advisories').changed).toEqual(['package.json']);
      const build = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts.build as string;
      expect(build).toBe('patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --include "*,profile:advisories" --best-effort');

      const cli = await bundleForNode(join(repoRoot, 'src', 'cli.ts'), 'cli-for-rebuild-off');
      const bin = join(dir, '.bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'patchstack-connect'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`);
      chmodSync(join(bin, 'patchstack-connect'), 0o755);
      const env = { PATH: [bin, join(repoRoot, 'node_modules', '.bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: dir, PATCHSTACK_TELEMETRY: '0' };
      const run = (extra: Record<string, string> = {}) => {
        const out = spawnSync('sh', ['-c', build], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120_000 });
        expect(out.status, `${out.stdout}\n${out.stderr}`).toBe(0);
        return bundle(dir);
      };
      const lib = () => readFileSync(join(dir, 'node_modules', 'lib', 'index.js'), 'utf8');

      const first = run();
      expect(first).not.toContain('__patchstack');
      expect(lib()).toContain('__patchstack_probes');
      // Switched off: the build reads the originals, and nothing is instrumented after it.
      expect(run({ PATCHSTACK_PROBES: 'off' })).toBe(first);
      expect(lib()).toBe(LIB);
      // And on again.
      expect(run()).toBe(first);
      expect(lib()).toContain('__patchstack_probes');
    } finally {
      remove();
    }
  }, 180_000);
});
