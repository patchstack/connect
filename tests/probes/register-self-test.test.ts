import { describe, it, expect, afterAll } from 'vitest';
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot, scratchDir } from './helpers.js';

// The `@patchstack/connect/register` preload with `PATCHSTACK_PROBES=1`: its load-time hooks go in after
// Connect itself loaded, the self-test's canary with it. Needs `npm run build` first.
const built = existsSync(join(repoRoot, 'dist', 'register.js')) && existsSync(join(repoRoot, 'dist', 'probe-canary.cjs'));

describe.skipIf(!built)('the register preload with dormant probes', () => {
  const scratch = scratchDir('register-self-test');
  afterAll(() => scratch.remove());

  it('runs the self-test on a canary loaded through its hooks: working, not not_instrumented', () => {
    const dir = scratch.dir;
    // Connect as its package installs, so the canary sits in node_modules where the hooks instrument it.
    const connect = join(dir, 'node_modules', '@patchstack', 'connect');
    mkdirSync(connect, { recursive: true });
    cpSync(join(repoRoot, 'package.json'), join(connect, 'package.json'));
    cpSync(join(repoRoot, 'dist'), join(connect, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
    symlinkSync(join(repoRoot, 'node_modules', 'typescript'), join(dir, 'node_modules', 'typescript'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, type: 'module' }));
    writeFileSync(join(dir, 'server.js'), "await import('@patchstack/connect/register');\n");
    const run = spawnSync(process.execPath, ['--import', '@patchstack/connect/register', 'server.js'], {
      cwd: dir,
      env: { ...process.env, NODE_OPTIONS: '', PATCHSTACK_PROBES: '1', PATCHSTACK_SITE_UUID: undefined, PATCHSTACK_API_KEY: undefined },
      encoding: 'utf8',
      timeout: 60_000,
    });
    const out = `${run.stdout}${run.stderr}`;
    expect(run.status, out).toBe(0);
    expect(out).toMatch(/\[patchstack\] probe self-test: working/);
  }, 60_000);
});
