// `probes verify [dir]`: reads a built artefact and says whether the dormant probes and the guard's
// fallback rules made it in. `dir` is whatever ships: a project after its build (`.next`, `.vercel/output`,
// `.netlify/functions`, `dist` and `node_modules` under it), one of those folders on its own, or the
// application folder of a container image. It reads files and changes none.
//
// Probes: every JavaScript file carrying the probe registration (`isInstrumented`) names its package in the
// registration's ID prefix (`name@version:path:`), so the instrumented packages are read from the files
// themselves, bundled or not. The self-test's canary is one of them wherever the probes reached the output.
//
// Fallback rules: a guard reads them from a file beside it (`./rules.json`, `./patchstack.rules.json`), or a
// bundler inlined them. A guard whose rules file is not beside it, or whose bundle made `import.meta.url`
// empty, starts with no local rules.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { isInstrumented } from './transform.js';
import { includedPackageNames, PROBE_CANARY } from './include.js';
import { ownInstrumentStep } from './workspace.js';

export interface ProbeVerifyReport {
  dir: string;
  /** Files read (JavaScript only). */
  files: number;
  /** Instrumented packages, Connect's canary left out, with the number of instrumented files of each. */
  packages: Map<string, number>;
  /** `instrumented`, `not_instrumented` (the canary is in the output without probes), or `absent`. */
  canary: 'instrumented' | 'not_instrumented' | 'absent';
  /** Packages the app's `probes instrument --include` names that it depends on, with no probes in the output. */
  includedMissing: string[];
  /** One entry per guard found: where, and whether its fallback rules load. */
  rules: Array<{ file: string; ok: boolean; how: string }>;
  /** The walk stopped at its limit; the counts cover what was read. */
  truncated: boolean;
  /**
   * An unbundled guard here imports the protect build, which installs the load-time hooks as it loads
   * (`probes-guard.cjs` ships beside it), and the project turns them on (a `probes instrument` step, or
   * `probes.enabled` in .patchstackrc.json) and not off: the dependencies get
   * their probes as the server loads them, so files without probes on disk are expected.
   */
  loadTimeHooks: boolean;
}

const JS_FILE = /\.(?:[cm]?js)$/;
const SKIP_DIRS = new Set(['.git', '.cache']);
const MAX_FILES = 200_000;
const MAX_BYTES = 32 * 1024 * 1024;
/** The ID prefix argument of a probe registration: `__patchstack_probes.r("<key>", <count>, "<prefix>"`. */
const REGISTRATION = /__patchstack_probes\.r\(\s*(["'`])[^"'`]*\1\s*,\s*\d+\s*,\s*(["'`])([^"'`]+)\2/g;
/** A guard reading its fallback rules from a file beside it. */
const RULES_READ = /(?:require\(\s*|new URL\(\s*)(["'])\.\/((?:patchstack\.)?rules\.json)\1(\s*,\s*([\w$.]+))?/g;
/** The starter rule IDs every fallback rules file holds, whatever else it holds: proof they were inlined. */
const INLINED_RULES = /ps-fallback-[a-z0-9-]+/;
const CANARY_FUNCTION = 'function patchstackProbeCanary(';
/** The load-time hooks' build, beside Connect's protect build. */
const HOOKS_FILE = 'node_modules/@patchstack/connect/dist/probes-guard.cjs';
/** A generated Node guard: it starts the probe rules, which installs the hooks. */
const GUARD_HOOKS = /\bstartGuardProbeRules\b/;
/** Imported from the installed package, not inlined by a bundler (a bundle starts without the hooks). */
const CONNECT_IMPORT = /(?:from\s*|require\(\s*)["']@patchstack\/connect\/protect["']/;

/**
 * Whether the guard's hooks run for the app in `dir`: they need a `probes instrument` step in its
 * package.json or `"probes": { "enabled": true }` in .patchstackrc.json (`PATCHSTACK_PROBES=1`, the third
 * way, is the deployment's environment, which this cannot see), and `"enabled": false` turns them off.
 */
function hooksEnabled(dir: string): boolean {
  let enabled: unknown;
  try {
    enabled = (JSON.parse(readFileSync(join(dir, '.patchstackrc.json'), 'utf8')) as { probes?: { enabled?: unknown } }).probes?.enabled;
  } catch {
    enabled = undefined;
  }
  if (enabled === false) return false;
  return enabled === true || ownInstrumentStep(dir) !== null;
}

function packageOfPrefix(prefix: string): { name: string; rel: string } | null {
  const match = /^((?:@[^/@]+\/)?[^@/][^@]*)@[^:]*:(.*?):?$/.exec(prefix);
  return match ? { name: match[1]!, rel: match[2]! } : null;
}

/** Whether a path is inside Connect's own package, whose templates hold guard code that never runs. */
function insideConnect(rel: string): boolean {
  return /(?:^|\/)node_modules\/@patchstack\/connect\//.test(rel);
}

function rulesFileLoads(path: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** The package names the app's `probes instrument --include` names, among those it depends on directly. */
function includedDependencies(dir: string): string[] {
  const step = ownInstrumentStep(dir);
  if (step === null) return [];
  const include = /--include[= ]\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(step);
  const entries = include ? (include[1] ?? include[2] ?? include[3] ?? '').split(',').map((s) => s.trim()).filter(Boolean) : [];
  let deps: Record<string, unknown> = {};
  try {
    deps = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown> }).dependencies ?? {};
  } catch {
    return [];
  }
  return includedPackageNames(entries).filter((name) => Object.hasOwn(deps, name));
}

export function verifyProbes(dir: string): ProbeVerifyReport {
  const report: ProbeVerifyReport = { dir, files: 0, packages: new Map(), canary: 'absent', includedMissing: [], rules: [], truncated: false, loadTimeHooks: false };
  let canaryInstrumented = false;
  let canarySeen = false;
  let guardWithHooks = false;
  let hooksShipped = false;
  const visit = (abs: string): void => {
    if (report.truncated) return;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (report.files >= MAX_FILES) {
        report.truncated = true;
        return;
      }
      const full = join(abs, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(full);
        continue;
      }
      if (!entry.isFile() || !JS_FILE.test(entry.name)) continue;
      let source: string;
      try {
        if (statSync(full).size > MAX_BYTES) continue;
        source = readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      report.files++;
      const rel = relative(dir, full).split('\\').join('/');
      if (rel.endsWith(HOOKS_FILE)) hooksShipped = true;
      if (source.includes(CANARY_FUNCTION) || basename(full) === basename(PROBE_CANARY.rel)) canarySeen = true;
      if (isInstrumented(source)) {
        const seen = new Set<string>();
        for (const match of source.matchAll(REGISTRATION)) {
          const pkg = packageOfPrefix(match[3]!);
          if (!pkg) continue;
          if (pkg.name === PROBE_CANARY.name) {
            if (pkg.rel === PROBE_CANARY.rel) canaryInstrumented = true;
            continue;
          }
          // A bundle registers many files of one package: count files, not bundles.
          const key = `${pkg.name}\u0000${pkg.rel}`;
          if (seen.has(key)) continue;
          seen.add(key);
          report.packages.set(pkg.name, (report.packages.get(pkg.name) ?? 0) + 1);
        }
      }
      if (insideConnect(rel)) continue;
      // An unbundled guard that imports the protect build installs the load-time hooks as it loads.
      if (GUARD_HOOKS.test(source) && CONNECT_IMPORT.test(source)) guardWithHooks = true;
      // One verdict per file: a guard tries more than one way (a file beside it, then `require`, which a
      // bundler inlines), and its rules load where any of them does.
      if (INLINED_RULES.test(source)) {
        report.rules.push({ file: rel, ok: true, how: 'inlined in the file' });
        continue;
      }
      let failed: string | null = null;
      let loaded: string | null = null;
      for (const match of source.matchAll(RULES_READ)) {
        const name = match[2]!;
        const base = match[4];
        if (base !== undefined && base !== 'import.meta.url') {
          // esbuild's CommonJS output replaces `import.meta` with an empty object: the URL cannot be formed.
          failed ??= `reads ./${name} through ${base}, which a CommonJS bundle leaves empty`;
        } else if (existsSync(join(dirname(full), name)) && rulesFileLoads(join(dirname(full), name))) {
          loaded ??= `./${name} beside it`;
        } else {
          failed ??= `./${name} is not beside it${existsSync(join(dirname(full), name)) ? ' as valid JSON' : ''}`;
        }
      }
      if (loaded !== null) report.rules.push({ file: rel, ok: true, how: loaded });
      else if (failed !== null) report.rules.push({ file: rel, ok: false, how: failed });
    }
  };
  visit(dir);
  report.canary = canaryInstrumented ? 'instrumented' : canarySeen ? 'not_instrumented' : 'absent';
  report.loadTimeHooks = guardWithHooks && hooksShipped && hooksEnabled(dir);
  report.includedMissing = includedDependencies(dir).filter((name) => !report.packages.has(name));
  return report;
}

/** Whether the artefact ships working probes and loadable fallback rules. */
export function probeVerifyPassed(report: ProbeVerifyReport): boolean {
  const onDisk = report.packages.size > 0 && report.canary !== 'not_instrumented';
  return (onDisk || report.loadTimeHooks) && report.rules.every((r) => r.ok);
}

export function formatProbeVerify(report: ProbeVerifyReport): string[] {
  const lines = [`patchstack probes verify (${report.dir}): ${report.files} JavaScript file${report.files === 1 ? '' : 's'} read${report.truncated ? ', stopped at the file limit' : ''}`];
  const packages = [...report.packages.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const onDisk = packages.length > 0 && report.canary !== 'not_instrumented';
  if (report.loadTimeHooks && !onDisk) {
    lines.push('  ! probes are added at load time by the guard (the files here carry none on disk); run `npx @patchstack/connect probes verify --runtime` to confirm');
  } else if (packages.length > 0) {
    const shown = packages.slice(0, 20).map(([name, files]) => `${name} (${files})`).join(', ');
    lines.push(`  ✓ instrumented packages: ${packages.length} — ${shown}${packages.length > 20 ? ', …' : ''}`);
  } else {
    lines.push('  ✗ no instrumented dependency in this output — add a Connect build plugin, or run `npx @patchstack/connect probes instrument` after the final install');
  }
  if (report.includedMissing.length > 0) {
    lines.push(`  ! named by the app's --include, with no probes here: ${report.includedMissing.join(', ')} (bundled away, or not instrumented)`);
  }
  lines.push(
    report.canary === 'instrumented'
      ? '  ✓ self-test canary instrumented'
      : report.canary === 'not_instrumented' && report.loadTimeHooks && !onDisk
        ? '  ! self-test canary carries no probe on disk: the guard\'s load-time hooks add it as the server loads it'
        : report.canary === 'not_instrumented'
        ? '  ✗ self-test canary is in the output without probes: the probe step did not reach it'
        : '  ? self-test canary not in this output (no guard bundled here, or an older Connect)',
  );
  if (report.rules.length === 0) {
    lines.push('  ? no Patchstack guard found here: the fallback rules were not checked');
  } else {
    for (const rules of report.rules) lines.push(`  ${rules.ok ? '✓' : '✗'} fallback rules for ${rules.file}: ${rules.how}`);
  }
  lines.push(probeVerifyPassed(report) ? 'probes verified ✓' : 'probes NOT verified ✗');
  return lines;
}
