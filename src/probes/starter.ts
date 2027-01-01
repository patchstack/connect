// The starter: `dist/probes-start.cjs` with what the application needs written in. Instrumented code loads
// it where no guard runs the probe rules (`src/protect/probes/self-start.js`).
//
// `.patchstackrc.json` and the guard's rules file may not ship, so the site and the fallback probe rules are
// recorded here, when the code is instrumented. So is the read-only rules credential `setup` keeps in that
// file (`_patchstack.rules_reader`), which a guard falls back to where the environment has no key. No other
// credential is ever read here.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRulesFile, otherApplication, ruleBundleOf } from '../build-stamp.js';
import { someSourceFile } from '../protect/install/source-files.js';
import { stripComments } from '../protect/install/source-scope.js';
import { findSiteUuidUp } from '../protect/install/util.js';
import { DISK_STARTER } from '../protect/probes/stub.js';
import { bundledRulesReader } from '../protect/rules/reader.js';
import { RULES_FILES } from './rule-files.js';

interface RecordedApp {
  /** The application's folder, from the folder the starter's reader resolves against (`base`). */
  dir: string;
  /** Its package's name: how a copy of it is known, and another application is not. */
  name?: string;
  siteUuid?: string;
  /**
   * One of its files holds or imports a guard that loads once the server already listens (`guardLoadsLate`). Not
   * said of any other: those load first, and a leftover file that imports a lost one must not delay the rules.
   */
  guard?: true;
  rules?: { probes: unknown[]; site?: unknown; probes_off?: true; enforcement?: string; _patchstack?: { rules_reader: string } };
}

/** An import of a guard `protect` generated. */
const GUARD_IMPORT = /["'`](?:[^"'`\s]*\/)?patchstack(?:\/guard[^"'`\s]*|\.next(?:\.[jt]s)?)["'`]/;
const NEXT_GUARD_IMPORT = /["'`](?:[^"'`\s]*\/)?patchstack\.next(?:\.[jt]s)?["'`]/;
/** Connect itself, imported by the file a framework loads (`hooks.server.ts`, a middleware file), which then holds the guard. */
const CONNECT_IMPORT = /["'`]@patchstack\/connect\/(?:protect|register)["'`]/;
/** A generated guard, which runs only where something imports it. */
const GUARD_FILE = /[\\/]patchstack(?:[\\/]guard[^\\/]*|\.next\.[jt]s)$/;

/** Whether a source file of the application in `dir` imports a guard `protect` generated, or holds one. */
export function guardWired(dir: string): boolean {
  return someSourceFile(dir, (path, code) => code !== null && (GUARD_IMPORT.test(code) || (CONNECT_IMPORT.test(code) && !GUARD_FILE.test(path)))) === true;
}

/** Whether that guard, not one of another workspace package, loads once the server already listens: Next.js's, and one in a Nuxt or Astro middleware file. */
function guardLoadsLate(dir: string): boolean {
  const elsewhere = otherApplication(dir, true);
  return someSourceFile(dir, (path, code) => code !== null && !elsewhere(path) && (NEXT_GUARD_IMPORT.test(code) || (/[\\/]middleware[.\\/]/.test(relative(dirname(dir), path)) && CONNECT_IMPORT.test(code)))) === true;
}

/**
 * Whether the application's `instrumentation` file (in its folder or `src`) loads its guard, which Next.js runs
 * inside the first request to any entry. A guard only a route or the proxy file imports is in no other function.
 */
export function instrumentationGuard(dir: string): boolean {
  return ['.', 'src'].some((folder) => ['', '.node', '-node'].some((kind) => ['ts', 'js', 'mts', 'mjs', 'tsx', 'jsx'].some((extension) => {
    try {
      const code = stripComments(readFileSync(join(dir, folder, `instrumentation${kind}.${extension}`), 'utf8'));
      return NEXT_GUARD_IMPORT.test(code) || CONNECT_IMPORT.test(code);
    } catch {
      return false;
    }
  })));
}

/**
 * The guard's rules files of the application in `dir`, the one its guard imports first. None of another
 * workspace package: its rules and credential go with its own site. A folder that is a package without being
 * one of the workspace's (`server/`) is part of the application, after the application's own files.
 */
function rulesFilesOf(dir: string): string[] {
  const elsewhere = otherApplication(dir, true);
  const found = findRulesFile(dir, true);
  const usual = RULES_FILES.map((name) => join(dir, name)).filter((file) => existsSync(file) && !elsewhere(file));
  if (found.kind !== 'one') return usual;
  let up = dirname(found.path);
  while (up !== dir && up !== dirname(up) && !existsSync(join(up, 'package.json'))) up = dirname(up);
  return up === dir ? [found.path, ...usual] : [...usual, found.path];
}

/** The probe rules in the guard's rules file, which can outlast the guard, and what applies to them; nothing else of it. */
function fallbackProbeRules(dir: string, credential: boolean): RecordedApp['rules'] {
  for (const file of rulesFilesOf(dir)) {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const bundle = ruleBundleOf(value) ?? value;
      const reader = credential ? bundledRulesReader(bundle) : undefined;
      const probes = Array.isArray(bundle.probes) ? bundle.probes : [];
      if (probes.length === 0 && reader === undefined) return undefined;
      return {
        probes,
        ...(bundle.site !== undefined ? { site: bundle.site } : {}),
        ...(bundle.probes_off === true ? { probes_off: true as const } : {}),
        ...(typeof bundle.enforcement === 'string' ? { enforcement: bundle.enforcement } : {}),
        ...(reader ? { _patchstack: { rules_reader: reader } } : {}),
      };
    } catch {
      // Not there, or not readable.
    }
  }
  return undefined;
}

function readPackageJson(dir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** What to record for the applications in `dirs`, their folders relative to `base`; the read-only credential with `credential`. */
export function recordedApps(dirs: readonly string[], base: string, credential = true): RecordedApp[] {
  return [...new Set(dirs.map((dir) => resolve(dir)))].sort().map((dir) => {
    const site = findSiteUuidUp(dir);
    const rules = fallbackProbeRules(dir, credential);
    const pkg = readPackageJson(dir);
    return {
      dir: relative(base, dir).split(sep).join('/') || '.',
      ...(typeof pkg?.name === 'string' ? { name: pkg.name } : {}),
      ...(site.found === 'uuid' ? { siteUuid: site.uuid } : {}),
      ...(guardLoadsLate(dir) ? { guard: true as const } : {}),
      ...(rules ? { rules } : {}),
    };
  });
}

/**
 * Whether the folder `at` of a build's output looks served to browsers: it, or a folder between it and the
 * project, has an `index.html` or the name of one that is. The starter there holds no credential.
 */
function served(at: string, root: string): boolean {
  const inside = relative(resolve(root), resolve(at)).split(sep);
  for (let dir = resolve(at), left = inside[0] === '..' ? 1 : inside.length; left > 0; left--, dir = dirname(dir)) {
    if (dir === resolve(root)) break;
    if (/^(?:public|static|client|www)$/.test(basename(dir)) || existsSync(join(dir, 'index.html'))) return true;
  }
  return false;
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
  // `node_modules` is on disk only; a build's output may not be.
  const open = basename(dirname(at)) !== 'node_modules' && served(at, dirs[0] ?? resolve(at, up));
  const apps = JSON.stringify(recordedApps(dirs, resolve(at, up), !open));
  if (open && JSON.stringify(recordedApps(dirs, resolve(at, up))) !== apps) {
    console.warn(`[patchstack] ${at} looks like a folder served to browsers, so the server code there gets no rules credential: without a guard it fetches live probe rules only with PATCHSTACK_API_KEY set where it runs. Build the server into a folder of its own.`);
  }
  // In a build's output, its node_modules included, the starter is this application's own.
  const output = basename(dirname(at)) !== 'node_modules' || relative(resolve(at, up), resolve(dirs[0] ?? at)).startsWith('..');
  return `${readFileSync(file, 'utf8').replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '')}\nmodule.exports.start({ base: require("node:path").resolve(__dirname, ${JSON.stringify(up)}),${output ? ' output: __dirname,' : ''} apps: JSON.parse(${JSON.stringify(apps)}) });\n`;
}

/** The applications a starter holds a site or probe rules for, from its text; null where that does not read. */
export function startedApps(source: string): RecordedApp[] | null {
  try {
    const recorded = /apps: JSON\.parse\((".*")\) \}\);\s*$/.exec(source.slice(source.lastIndexOf('\nmodule.exports.start(')))![1]!;
    return (JSON.parse(JSON.parse(recorded) as string) as RecordedApp[]).filter((app) => app.siteUuid !== undefined || app.rules !== undefined);
  } catch {
    return null;
  }
}

/** Whether a recorded application has a site but neither probe rules nor the credential for them: only a key where it runs brings any. */
export function needsKey(app: Pick<RecordedApp, 'siteUuid' | 'rules'>): boolean {
  return app.siteUuid !== undefined && app.rules === undefined;
}

/** The same for a starter written now for the application in `cwd`, and its rules file, where one is left. */
export function startNeedsKey(cwd: string): { rulesFile: string | null } | null {
  const [app] = recordedApps([cwd], cwd);
  const [file] = rulesFilesOf(resolve(cwd));
  return app !== undefined && needsKey(app) ? { rulesFile: file === undefined ? null : relative(resolve(cwd), file).split(sep).join('/') } : null;
}

/**
 * Whether the starter that serves the application in `cwd` starts its probe rules: the packages it is set up
 * for, and whether that is one of them. Null where nothing is instrumented yet, or the starter does not read.
 */
export function startsHere(cwd: string): { apps: string[]; here: boolean } | null {
  for (let base = resolve(cwd); ; base = dirname(base)) {
    const file = join(base, DISK_STARTER);
    if (existsSync(file)) {
      const apps = startedApps(readFileSync(file, 'utf8'));
      if (apps === null) return null;
      const holds = (dir: string) => !/^\.\.(?:[\\/]|$)/.test(relative(resolve(base, dir), resolve(cwd)));
      return { apps: apps.map((app) => app.name ?? app.dir), here: apps.some((app) => holds(app.dir)) };
    }
    if (base === dirname(base)) return null;
  }
}
