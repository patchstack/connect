import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { planProbes, renderPlan, type PreludeMode } from '../../src/probes/transform.js';
import { packageFileOf } from '../../src/probes/build.js';
import { fileFilter } from '../../src/probes/include.js';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const fixturesRoot = join(repoRoot, 'tests', 'fixtures', 'probes');

/** Remove the probe registry and every probe flag from this realm, so a test starts with none. */
export function resetProbeGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  delete g.__patchstack_probes;
  // The probe self-test and staleness results, kept once per process.
  delete (g as Record<symbol, unknown>)[Symbol.for('@patchstack/connect.probeSelfTest')];
  delete (g as Record<symbol, unknown>)[Symbol.for('@patchstack/connect.probeStaleness')];
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (/^\$ps_?[0-9a-z]{9,}$/.test(key)) delete g[key];
  }
}

/** A fresh scratch directory, removed by the returned function. */
export function scratchDir(label: string): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `ps-probes-${label}-`));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/**
 * Copy a fixture tree and instrument every script under its `node_modules`, the way a build would leave
 * them on disk. Each file carries the registry stub, so it runs without a bundler banner. Returns the
 * probe IDs in file and probe order.
 */
export function instrumentTree(
  from: string,
  to: string,
  options: { returnProbes?: boolean; prelude?: PreludeMode; trivialFunctions?: boolean; include?: string[] | '*'; patchSites?: boolean } = {},
): { ids: string[]; fingerprints: string[] } {
  cpSync(from, to, { recursive: true });
  const ids: string[] = [];
  const fingerprints: string[] = [];
  // Only what `include` selects, when given; every file otherwise.
  const selects = options.include === undefined ? null : fileFilter(options.include);
  for (const file of walk(join(to, 'node_modules')).sort()) {
    if (!/\.(c|m)?js$/.test(file)) continue;
    const found = selects && packageFileOf(file);
    if (selects && (!found || !selects(found.name, found.rel))) continue;
    const source = readFileSync(file, 'utf8');
    const plan = planProbes(source, { file, returnProbes: options.returnProbes, trivialFunctions: options.trivialFunctions, patchSites: options.patchSites });
    if (!plan) continue;
    const out = renderPlan(source, plan, { prelude: options.prelude ?? 'inline' });
    writeFileSync(file, out.code);
    for (const probe of plan.probes) {
      ids.push(plan.prefix + probe.name);
      fingerprints.push(probe.fingerprint);
    }
  }
  return { ids, fingerprints };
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
