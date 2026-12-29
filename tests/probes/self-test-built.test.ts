import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { patchstackProbesEsbuild } from '../../src/probes/esbuild.js';
import { instrumentOnDisk } from '../../src/probes/disk.js';
import { repoRoot, runNode, scratchDir } from './helpers.js';

// The probe self-test on the built artefact, the way an app ships: Connect installed from its package
// (`dist`), the server bundled by the build plugin or instrumented on disk, then started. The guard calls
// the canary at startup and says what it found in the app's log.
//
// Needs `npm run build` first (the package's `dist`), as the packed-package tests do.
const built = existsSync(join(repoRoot, 'dist', 'protect.js')) && existsSync(join(repoRoot, 'dist', 'probe-canary.cjs'));

const SERVER = [
  "import { createProtection } from '@patchstack/connect/protect';",
  "const protection = await createProtection({ rules: { firewall: [] }, mode: 'block' });",
  'await protection.stop();',
].join('\n');

/** An app with Connect installed as its package ships, and a server that starts the guard. */
function app(dir: string): void {
  const connect = join(dir, 'node_modules', '@patchstack', 'connect');
  mkdirSync(connect, { recursive: true });
  cpSync(join(repoRoot, 'package.json'), join(connect, 'package.json'));
  cpSync(join(repoRoot, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
  // The compiler the load-time hooks parse with, as an app that uses them installs it.
  symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(dir, 'node_modules', 'typescript'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, type: 'module', dependencies: { '@patchstack/connect': '*' } }));
  writeFileSync(join(dir, 'server.mjs'), SERVER);
}

const selfTest = (output: string) => /\[patchstack\] probe self-test: (\w+)/.exec(output)?.[1] ?? null;

function start(dir: string, file: string): string {
  return runNode([file], { cwd: dir, env: { NODE_OPTIONS: '', PATCHSTACK_PROBES: undefined } });
}

describe.skipIf(!built)('the probe self-test in a built server', () => {
  const scratch = scratchDir('self-test-built');
  beforeAll(() => app(scratch.dir));
  afterAll(() => scratch.remove());

  async function bundle(out: string, plugins: unknown[]): Promise<string> {
    const esbuild = await import('esbuild');
    const outfile = join(scratch.dir, 'build', out);
    await esbuild.build({
      entryPoints: [join(scratch.dir, 'server.mjs')], bundle: true, platform: 'node', format: 'esm', target: 'node22',
      outfile, absWorkingDir: scratch.dir, logLevel: 'silent', external: ['typescript'], plugins: plugins as never[],
    });
    return outfile;
  }

  it('is working where the build plugin bundled the server', async () => {
    const outfile = await bundle('instrumented.mjs', [patchstackProbesEsbuild()]);
    expect(readFileSync(outfile, 'utf8')).toMatch(/@patchstack\/connect@[^:]+:dist\/probe-canary\.cjs:/);
    expect(selfTest(start(scratch.dir, outfile))).toBe('working');
  });

  it('is not_instrumented where the server was bundled without the plugin', async () => {
    const outfile = await bundle('plain.mjs', []);
    expect(selfTest(start(scratch.dir, outfile))).toBe('not_instrumented');
  });

  it('is not_instrumented unbundled before `probes instrument`, and working after it', () => {
    const { dir, remove } = scratchDir('self-test-disk');
    try {
      app(dir);
      expect(selfTest(start(dir, join(dir, 'server.mjs')))).toBe('not_instrumented');
      const result = instrumentOnDisk(dir, {});
      expect(result.instrumented).toBeGreaterThanOrEqual(1);
      expect(readFileSync(join(dir, 'node_modules', '@patchstack', 'connect', 'dist', 'probe-canary.cjs'), 'utf8')).toContain('__patchstack_probes');
      // Nothing else of Connect carries probes.
      expect(readFileSync(join(dir, 'node_modules', '@patchstack', 'connect', 'dist', 'protect.js'), 'utf8')).not.toContain('/*patchstack:instrumented*/');
      expect(selfTest(start(dir, join(dir, 'server.mjs')))).toBe('working');
    } finally {
      remove();
    }
  });

  it('is working under the load-time hooks', () => {
    const { dir, remove } = scratchDir('self-test-hooks');
    try {
      app(dir);
      const output = runNode(['--import', '@patchstack/connect/probes/register', join(dir, 'server.mjs')], { cwd: dir, env: { NODE_OPTIONS: '', PATCHSTACK_PROBES: undefined } });
      expect(selfTest(output)).toBe('working');
    } finally {
      remove();
    }
  });
});
