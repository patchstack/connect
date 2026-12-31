// The starter: `dist/probes-start.cjs` with what the application needs written in. Instrumented code loads
// it where no guard runs the probe rules (`src/protect/probes/self-start.js`).
//
// `.patchstackrc.json` and the guard's rules file may not ship, so the site and the fallback probe rules are
// recorded here, when the code is instrumented. No credential is: the read-only one in the rules file is
// left out, and the running app takes its own from the environment.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRulesFile, ruleBundleOf } from '../build-stamp.js';
import { someSourceFile } from '../protect/install/source-files.js';
import { findSiteUuidUp } from '../protect/install/util.js';
import { RULES_FILES } from './rule-files.js';

interface RecordedApp {
  /** The application's folder, from the folder the starter's reader resolves against (`base`). */
  dir: string;
  siteUuid?: string;
  /**
   * One of its files imports the Next.js guard, which loads once the server already listens. Not said of any
   * other: those load first, and a leftover file that imports a lost one must not delay the rules.
   */
  guard?: true;
  rules?: { probes: unknown[]; site?: unknown; probes_off?: true; enforcement?: string };
}

/** An import of a guard `protect` generated. */
const GUARD_IMPORT = /["'`](?:[^"'`\s]*\/)?patchstack(?:\/guard[^"'`\s]*|\.next(?:\.[jt]s)?)["'`]/;

const NEXT_GUARD_IMPORT = /["'`](?:[^"'`\s]*\/)?patchstack\.next(?:\.[jt]s)?["'`]/;

/** Whether a source file of the application in `dir` imports a guard `protect` generated. */
export function guardWired(dir: string, by = GUARD_IMPORT): boolean {
  return someSourceFile(dir, (_path, code) => code !== null && by.test(code)) === true;
}

/** The probe rules in the guard's rules file, which can outlast the guard, and what applies to them; nothing else of it. */
function fallbackProbeRules(dir: string): RecordedApp['rules'] {
  const found = findRulesFile(dir);
  for (const file of [...(found.kind === 'one' ? [found.path] : []), ...RULES_FILES.map((name) => join(dir, name))]) {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const bundle = ruleBundleOf(value) ?? value;
      if (!Array.isArray(bundle.probes) || bundle.probes.length === 0) return undefined;
      return {
        probes: bundle.probes,
        ...(bundle.site !== undefined ? { site: bundle.site } : {}),
        ...(bundle.probes_off === true ? { probes_off: true as const } : {}),
        ...(typeof bundle.enforcement === 'string' ? { enforcement: bundle.enforcement } : {}),
      };
    } catch {
      // Not there, or not readable.
    }
  }
  return undefined;
}

/** What to record for the applications in `dirs`, their folders relative to `base`. */
export function recordedApps(dirs: readonly string[], base: string): RecordedApp[] {
  return [...new Set(dirs.map((dir) => resolve(dir)))].sort().map((dir) => {
    const site = findSiteUuidUp(dir);
    const rules = fallbackProbeRules(dir);
    return {
      dir: relative(base, dir).split(sep).join('/') || '.',
      ...(site.found === 'uuid' ? { siteUuid: site.uuid } : {}),
      ...(guardWired(dir, NEXT_GUARD_IMPORT) ? { guard: true as const } : {}),
      ...(rules ? { rules } : {}),
    };
  });
}

/** The built starter: beside this build, or in `dist` where the sources run (the tests). */
function builtStarter(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  return [join(here, 'probes-start.cjs'), join(here, '..', '..', 'dist', 'probes-start.cjs')].find((file) => existsSync(file)) ?? null;
}

/**
 * The starter's text for the applications in `dirs`, to be written into the folder `at`; `up` is the way
 * from there to the folder their paths are relative to. Null where this copy of Connect has none.
 */
export function starterSource(dirs: readonly string[], at: string, up: string): string | null {
  const file = builtStarter();
  if (file === null) return null;
  const apps = JSON.stringify(recordedApps(dirs, resolve(at, up)));
  return `${readFileSync(file, 'utf8').replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '')}\nmodule.exports.start({ base: require("node:path").resolve(__dirname, ${JSON.stringify(up)}), apps: JSON.parse(${JSON.stringify(apps)}) });\n`;
}
