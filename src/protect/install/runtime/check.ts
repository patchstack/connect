// `protect --check --runtime`: the opt-in half of the wiring check.
//
// The default `--check` reads the app's source and can say the guard is wired. It cannot say a request
// ever reached it. This adds that one fact, and it is opt-in because the only way to establish it is to
// start the application — which the default check, `setup` and `guide` must never do.
//
// Three answers, never two, and each one keeps its own exit code. `proven` means a request traversed the
// scaffolded seam; `not-traversed` means a listener answered and the seam did not; `unavailable` means
// this could not be established from here, which is neither a pass nor a failure. `unavailable` is the
// answer whenever the run cannot speak for the whole app — an entry it may not launch, a listener it
// cannot probe, an attempted process launch, a worker whose listeners cannot report back, or anything
// the app opened after discovery closed.

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { resolveEntry } from './entry.js';
import { probeRuntimeTraversal, type ListenerResult } from './probe.js';

export interface RuntimeCheckReport {
  outcome: 'proven' | 'not-traversed' | 'unavailable';
  /** Why the run was `unavailable`. */
  reason?: string;
  /** The entry that was launched, repo-relative, and where it came from. Absent if nothing was. */
  entry?: { file: string; from: string };
  listeners: ListenerResult[];
  /** Bounded child output, kept for the failure lines. */
  output: string;
  /** Set where this check does not apply to the stack, with what to run instead. Exits 0. */
  notApplicable?: string;
}

export interface RuntimeCheckOptions {
  timeoutMs?: number;
  settleMs?: number;
  platform?: string;
  /** A log line to wait for, after one plain request where it has not appeared (see `ProbeOptions`). */
  awaitOutput?: RegExp;
}

/** The probe self-test's line in the app's log, which `probeProof` reads. */
export const SELF_TEST_LINE = /\[patchstack\] probe self-test: [a-z_]+\b/;

/** What `--check --runtime` says in a Next.js app, whose server it cannot start as one process. */
export const NEXT_RUNTIME_NOTE =
  'not available for Next.js, whose server this cannot start as one process. Check the running app instead: build and start it (for example `npm run build && npm start`), then run `npx @patchstack/connect protect --check --runtime-url http://localhost:3000`.';

function dependsOn(cwd: string, name: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    return manifest.dependencies?.[name] !== undefined || manifest.devDependencies?.[name] !== undefined;
  } catch {
    return false;
  }
}

const nextApp = (cwd: string): boolean => dependsOn(cwd, 'next');

/** Why an Astro app's answer without the sentinel is not a failure. */
export const ASTRO_PRERENDERED_NOTE =
  'an Astro app serves a prerendered page as a static file, which never reaches the middleware, and the guard logged nothing: check a route rendered on demand on the running app (`npx @patchstack/connect protect --check --runtime-url http://localhost:4321/<route>`)';

export async function runRuntimeCheck(cwd: string, options: RuntimeCheckOptions = {}): Promise<RuntimeCheckReport> {
  const entry = resolveEntry(cwd);
  if (entry.kind === 'unavailable') {
    // `next start` is not an entry this can launch; a custom Next.js server file is, and is checked as one.
    if (nextApp(cwd)) return { outcome: 'unavailable', reason: NEXT_RUNTIME_NOTE, notApplicable: NEXT_RUNTIME_NOTE, listeners: [], output: '' };
    return { outcome: 'unavailable', reason: entry.reason, listeners: [], output: '' };
  }

  const result = await probeRuntimeTraversal({
    cwd,
    entry: entry.file,
    nodeArgs: entry.nodeArgs,
    appArgs: entry.appArgs,
    timeoutMs: options.timeoutMs,
    settleMs: options.settleMs,
    platform: options.platform,
    awaitOutput: options.awaitOutput,
  });

  const launched = { file: relative(cwd, entry.file).replace(/\\/g, '/'), from: entry.from };
  // Astro serves a prerendered `/` before its middleware runs. Where the guard logged nothing, the request
  // did not reach it: that answers nothing about the routes rendered on demand.
  if (result.outcome === 'not-traversed' && !SELF_TEST_LINE.test(result.output) && dependsOn(cwd, 'astro')) {
    const listeners = result.listeners.map((listener): ListenerResult => listener.outcome === 'answered-without-sentinel'
      ? { ...listener, outcome: 'unreachable', detail: 'answered from a prerendered page, before the middleware' }
      : listener);
    return { ...result, outcome: 'unavailable', reason: ASTRO_PRERENDERED_NOTE, listeners, entry: launched };
  }
  return { ...result, entry: launched };
}

/**
 * 0 proven, 1 observed and not traversed, 2 could not be established.
 *
 * `unavailable` is deliberately its own code rather than folded into either neighbour: a caller that
 * treats it as success ships an unverified app believing it verified one, and a caller that treats it as
 * failure fails apps whose entry this cannot start — which is most TypeScript projects.
 */
export function runtimeExitCode(report: RuntimeCheckReport): 0 | 1 | 2 {
  if (report.outcome === 'proven' || report.notApplicable !== undefined) return 0;

  return report.outcome === 'not-traversed' ? 1 : 2;
}

/** Under `--strict`: a probe self-test the started app logged that is not `working` fails the check. */
export function selfTestFailsStrict(output: string): boolean {
  const { selfTest } = probeProof(output);
  return selfTest !== null && selfTest !== 'working';
}

/**
 * What the started app's guard said about its dormant probes, read from its log: the probe self-test's
 * result and how many instrumented packages are stale. Null for either the app did not print.
 */
export function probeProof(output: string): { selfTest: string | null; stale: number | null; preloaded: number | null } {
  const selfTest = /\[patchstack\] probe self-test: ([a-z_]+)\b/.exec(output)?.[1] ?? null;
  const stale = /\[patchstack\] probes stale: (\d+) package/.exec(output)?.[1];
  const preloaded = /\[patchstack\] probes: (\d+) packages? loaded before the guard/.exec(output)?.[1];
  return { selfTest, stale: stale === undefined ? null : Number(stale), preloaded: preloaded === undefined ? null : Number(preloaded) };
}

/** The lines the CLI prints. Kept here so what the command says is covered by tests. */
export function formatRuntimeCheck(report: RuntimeCheckReport): string[] {
  const lines = ['runtime traversal (--runtime):'];
  if (report.notApplicable !== undefined) return [...lines, `  ${report.notApplicable}`];
  if (report.entry) lines.push(`  entry: ${report.entry.file} (from ${report.entry.from})`);

  for (const listener of report.listeners) {
    const mark = listener.outcome === 'traversed' ? '✓' : listener.outcome === 'answered-without-sentinel' ? '✗' : '?';
    const note =
      listener.outcome === 'traversed'
        ? 'runtime traversal reached the scaffolded guard seam'
        : listener.outcome === 'answered-without-sentinel'
          ? 'the listener answered and the guard seam did not'
          : (listener.detail ?? 'could not be reached');
    // The address that was actually bound, not the one this hoped for: a line that prints a fixed
    // loopback address would read the same whatever the app did.
    const authority = listener.host.includes(':') ? `[${listener.host}]` : listener.host;
    lines.push(`  ${mark} ${listener.scheme}://${authority}:${listener.port} — ${note}`);
  }

  if (report.outcome === 'proven') {
    lines.push('runtime traversal reached the scaffolded guard seam ✓');
  } else if (report.outcome === 'not-traversed') {
    lines.push('runtime traversal did NOT reach the scaffolded guard seam ✗');
  } else {
    // Neither verdict. The reason is always printed, because "could not be established" without a cause
    // is the kind of line people learn to scroll past.
    lines.push(`? runtime traversal could not be established — ${report.reason ?? 'no reason given'}`);
    lines.push('  This is not a failure. The structural checks above still stand on their own.');
  }

  // The probe self-test runs as the guard starts; it says nothing where the guard did not start, or
  // where probes are off.
  const proof = probeProof(report.output);
  if (proof.selfTest !== null) {
    const mark = proof.selfTest === 'working' ? '✓' : '✗';
    lines.push(`probe self-test: ${proof.selfTest} ${mark}`);
  }
  if (proof.preloaded !== null && proof.preloaded > 0) {
    lines.push(`probes preloaded: ${proof.preloaded} package${proof.preloaded === 1 ? '' : 's'} loaded before the guard without probes (an ES module entry's static imports); run \`probes instrument\` after install, or start with \`node --import @patchstack/connect/probes/register\` ✗`);
  }
  if (proof.stale !== null && proof.stale > 0) {
    lines.push(`probes stale: ${proof.stale} package${proof.stale === 1 ? '' : 's'} changed or added since \`probes instrument\` ran ✗`);
  }

  if (report.outcome !== 'proven' && report.output.trim() !== '') {
    lines.push('  the app printed:');
    for (const line of report.output.trim().split('\n').slice(0, 20)) lines.push(`    ${line}`);
  }

  return lines;
}
