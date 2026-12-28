import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const fixturesRoot = join(repoRoot, 'tests', 'fixtures', 'probes');

/** Remove the probe registry and every probe flag from this realm, so a test starts with none. */
export function resetProbeGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  delete g.__patchstack_probes;
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (/^\$ps_?[0-9a-z]{9,}$/.test(key)) delete g[key];
  }
}

/** A fresh scratch directory, removed by the returned function. */
export function scratchDir(label: string): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `ps-probes-${label}-`));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Run a Node script and return its stdout. Throws with stderr on a non-zero exit. */
export function runNode(args: string[], options: { cwd?: string; env?: Record<string, string | undefined> } = {}): string {
  return execFileSync(process.execPath, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });
}

/**
 * Bundle a TypeScript entry from this repository into a Node ESM file under `node_modules/.cache`, where
 * it still resolves Connect's own `typescript`. For running source modules in a child process without a
 * full build.
 */
export async function bundleForNode(entry: string, name: string): Promise<string> {
  const esbuild = await import('esbuild');
  const outfile = join(repoRoot, 'node_modules', '.cache', 'patchstack-probes-tests', `${name}.mjs`);
  mkdirSync(dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile,
    external: ['typescript'],
    logLevel: 'silent',
  });
  return outfile;
}

export function relativeToRepo(path: string): string {
  return relative(repoRoot, path);
}
