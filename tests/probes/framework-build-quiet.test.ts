import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// `astro build` prerenders pages through the middleware, so the guard starts before the build's `probes
// instrument` step has run: the self-test stays quiet there, as it does in a Next.js build, and speaks in
// any other run of the same script.

const protect = resolve(__dirname, '../../dist/protect.js');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!existsSync(protect))('the probe self-test line', () => {
  it('is not logged during astro build, and is in astro dev', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-astro-build-'));
    dirs.push(dir);
    const bin = join(dir, 'node_modules', 'astro');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'package.json'), '{"type":"module"}');
    writeFileSync(join(bin, 'astro.js'), "const { createProtection } = await import(process.env.PROTECT);\nconst p = await createProtection({ rules: { firewall: [], probes: [] }, mode: 'block' });\nawait p.stop();\n");
    const run = (command: string) => spawnSync(process.execPath, [join(bin, 'astro.js'), command], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PROTECT: protect, PATCHSTACK_TELEMETRY: 'off', NEXT_PHASE: '' },
    });
    const build = run('build');
    expect(build.status, build.stderr).toBe(0);
    expect(`${build.stdout}${build.stderr}`).not.toContain('probe self-test');
    expect(`${run('dev').stdout}${run('dev').stderr}`).toContain('[patchstack] probe self-test: not_instrumented');
  });
});
