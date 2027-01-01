// Probe rules without a guard. An application can lose its guard: the server file is written again without
// it, or it was never connected. Instrumented code then starts the probe rules itself.
//
// This is the entry of `dist/probes-start.cjs`, one file with everything in it, which `probes instrument`
// and the build plugins copy beside the code they instrument with the site and the fallback probe rules
// written in (`src/probes/starter.ts`). The snippet in instrumented code (`startSource` in `stub.js`) loads
// it on the first connection to an HTTP server of this process, so a build, a script or a test never does.
//
// It builds the protection a guard builds, for its probe rules alone: the same fetch, refresh, cache, mode,
// off switch and reports. No request, response or egress rule applies.
import { createProtection, REQUEST_REFRESH, resolvePulseAuth } from '../runtime.js';
import { bundledRulesReader } from '../rules/reader.js';
import { probesSwitchedOff } from './core.js';
import { entryRequests, holdEntryRequests } from './entry-requests.js';
import { holdRequests, installNodeServerSeam } from './server-seam.js';
import { SELF_STARTED, startState } from './start-state.js';

/** How long after a guard's module loaded, or a guard began to build, this looks whether one is in charge. */
const GUARD_WAIT_MS = 2_000;
/** The most a request waits for the first rules: what a guard's own start is bound to, and a little. */
const FIRST_RULES_MS = 6_000;

const STARTED = Symbol.for('@patchstack/connect.probesStarted');

/** Set by a guard of any version whose probe rules are active. */
const ANNOUNCED = Symbol.for('@patchstack/connect.probesAnnounced');

/** What this copy answered: a recorded copy starts itself as it loads, and the snippet asks again. */
let answer = null;
/** What was recorded in this copy: only its own first call has it. */
let known = null;

/** A build or a test run, which may well start a server: nothing starts there. */
function notServing(proc) {
  const env = proc.env ?? {};
  return env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT || env.VITEST || env.JEST_WORKER_ID)
    || env.NEXT_PHASE === 'phase-production-build'
    || /^(?:(?:pre|post)?(?:build|test)|test:.*)$/.test(env.npm_lifecycle_event ?? '')
    || proc.argv?.[2] === 'build';
}

/** A JSON object from a file, `null` where there is no such file, `{}` where it holds none. */
function readObject(proc, ...at) {
  const fs = proc.getBuiltinModule('node:fs');
  const file = proc.getBuiltinModule('node:path').join(...at);
  if (!fs.existsSync(file)) return null;
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    return read && typeof read === 'object' ? read : {};
  } catch {
    return {};
  }
}

const inside = (path, dir, at) => {
  const rel = path.relative(dir, at);
  return rel === '' || (!/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel));
};

const real = (proc, at) => {
  try {
    return proc.getBuiltinModule('node:fs').realpathSync(at);
  } catch {
    return at;
  }
};

/**
 * The application's main script: Node's own, or the one a process manager named where its launcher was
 * started instead (pm2 loads a CommonJS script as the main module, an ES module by its path). Null for a
 * tool in node_modules (`next start`), whose application is in the working directory.
 */
function mainScript(proc) {
  const { argv, env } = proc;
  const scripts = [argv?.[1], proc.mainModule?.filename, /[\\/]ProcessContainer\w*\.js$/.test(argv?.[1]) ? env?.pm_exec_path : undefined];
  for (const script of scripts) {
    if (typeof script !== 'string' || !proc.getBuiltinModule('node:path').isAbsolute(script)) continue;
    const main = real(proc, script);
    if (![script, main].some((at) => /[\\/]node_modules[\\/]/.test(at))) return main;
  }
  return null;
}

/** The package in a folder, by its package.json or a `.patchstackrc.json`, else null. A package.json that only says `type`, as build output has, marks none. */
function packageIn(proc, dir) {
  const found = readObject(proc, dir, 'package.json');
  return (found !== null && Object.keys(found).some((key) => key !== 'type')) || readObject(proc, dir, '.patchstackrc.json') !== null ? found ?? {} : null;
}

/**
 * The application this process runs: `{ dir, name }` of the nearest package from the main script up, else
 * from the working directory up. `base`, the folder of a node_modules, counts as one where it is reached
 * first. Null where there is none.
 */
export function runningApp(proc, base = null) {
  const path = proc.getBuiltinModule('node:path');
  const top = base === null ? null : real(proc, base);
  for (const from of [mainScript(proc), real(proc, proc.cwd())]) {
    for (let dir = from; dir !== null; dir = dir === path.dirname(dir) ? null : path.dirname(dir)) {
      const found = packageIn(proc, dir);
      if (found !== null) return { dir, ...(typeof found.name === 'string' ? { name: found.name } : {}) };
      if (dir === top) return { dir };
    }
  }
  return null;
}

/** The guard's rules files a generated guard keeps, where nothing was recorded: Connect's own starter, or a preload. */
const RULES_FILES = ['patchstack.rules.json', 'src/patchstack.rules.json', 'server/middleware/patchstack.rules.json', ...['', 'src/', 'server/', 'src/integrations/'].map((dir) => `${dir}patchstack/rules.json`)];

/** The probe rules in the project's own rules file, not one of a package in it, and its read-only credential for more, where that ships. */
function projectRules(proc, dir) {
  for (const file of RULES_FILES) {
    try {
      const bundle = readObject(proc, dir, file);
      const top = file.split('/')[0];
      if (bundle === null || (top !== file && packageIn(proc, proc.getBuiltinModule('node:path').join(dir, top)) !== null)) continue;
      const { site, probes_off, enforcement } = bundle;
      const reader = bundledRulesReader(bundle);
      const probes = Array.isArray(bundle.probes) ? bundle.probes : [];
      if (probes.length === 0 && reader === undefined) continue;
      return { probes, ...(site ? { site } : {}), ...(probes_off ? { probes_off } : {}), ...(enforcement ? { enforcement } : {}), ...(reader ? { _patchstack: { rules_reader: reader } } : {}) };
    } catch {
      // Not this one.
    }
  }
  return undefined;
}

/**
 * What was recorded for `running`, the application this process runs (`runningApp`), else null: a hoisted or
 * copied node_modules must not lend one application another's site.
 *
 * A bundle's starter (`output`, its folder) is that application's where the running package holds it. One in
 * node_modules is where its folder is gone and the package has its name (a copied deployment), else where its
 * folder holds the package, the nearest first: a project's own `server/` or `dist/` may be a package too.
 */
export function recordedApp(config, running, proc) {
  const { apps, base, output } = config ?? {};
  if (!Array.isArray(apps) || apps.length === 0) return null;
  const path = proc.getBuiltinModule('node:path');
  if (typeof output === 'string') return running === null || inside(path, running.dir, real(proc, output)) ? apps[0] : null;
  const dirOf = (app) => real(proc, path.resolve(base, app.dir));
  const dir = running?.dir ?? real(proc, base);
  return apps.find((app) => app.name !== undefined && app.name === running?.name && !proc.getBuiltinModule('node:fs').existsSync(dirOf(app)))
    ?? apps.filter((app) => inside(path, dirOf(app), dir)).sort((a, b) => dirOf(b).length - dirOf(a).length)[0]
    ?? null;
}

/**
 * The folders whose `.patchstackrc.json` speaks for the running application: its own, and, where something
 * was recorded for it, those above it up to `base`, so a site the project changed since is seen.
 */
function configFolders(proc, running, recorded, base) {
  const path = proc.getBuiltinModule('node:path');
  const own = running?.dir ?? real(proc, proc.cwd());
  const folders = [own];
  if (recorded === null || typeof base !== 'string' || !inside(path, real(proc, base), own)) return folders;
  while (folders.at(-1) !== real(proc, base)) folders.push(path.dirname(folders.at(-1)));
  return folders;
}

/**
 * Say once, where nothing has started by the time a guard would have, that rules recorded here belong to
 * another package. It may well be right: an application that never had any.
 */
function noteOther(config, running) {
  const state = startState();
  const others = (config?.apps ?? []).filter((app) => app.siteUuid || app.rules).map((app) => `"${app.name ?? app.dir}"`);
  if (others.length === 0 || state.noted) return;
  state.noted = true;
  setTimeout(() => {
    if (Object.hasOwn(globalThis, STARTED) || Object.hasOwn(globalThis, ANNOUNCED) || state.loaded || state.ready || state.building > 0) return;
    console.info(`[patchstack] no probe rules started: this server runs as ${running === null ? 'no package that was found' : `package "${running.name ?? running.dir}"`}, and those set up here are for ${others.join(', ')}. To set them up for this one too, run \`npx @patchstack/connect protect\` in its folder.`);
  }, GUARD_WAIT_MS).unref?.();
}

/** The options a generated guard builds its protection with, and whether one is wired, or null where there is no source of probe rules. */
function protectionOptions(config, proc, asked) {
  const env = proc.env ?? {};
  const base = typeof config?.base === 'string' ? config.base : null;
  // A Next.js entry that asks is of the build the starter was written for, whatever launched the process.
  const running = asked && base !== null ? { dir: real(proc, base) } : runningApp(proc, base);
  const recorded = recordedApp(config, running, proc);
  const folders = configFolders(proc, running, recorded, base);
  const configs = folders.map((dir) => readObject(proc, dir, '.patchstackrc.json'));
  if (configs.some((found) => found?.probes?.enabled === false)) return null;
  const at = Math.max(configs.findIndex((found) => found?.siteUuid), 0);
  const project = configs[at] ?? {};
  const dir = folders[at];
  // The project's own site wins over one recorded before it changed, whose rules and credential go with it.
  const app = project.siteUuid && recorded?.siteUuid && project.siteUuid !== recorded.siteUuid ? null : recorded;
  const siteUuid = app?.siteUuid ?? project.siteUuid ?? env.PATCHSTACK_SITE_UUID;
  const known = app?.rules ?? projectRules(proc, dir);
  const rules = known ? { ...known, firewall: [] } : undefined;
  const source = siteUuid
    ? { siteUuid, rules: rules ?? { firewall: [] } }
    : env.PATCHSTACK_WAF_TOKEN
      ? { token: env.PATCHSTACK_WAF_TOKEN }
      : rules?.probes?.length > 0 ? { rules } : null;
  if (source === null) {
    if (recorded === null) noteOther(config, running);
    return null;
  }
  return {
    guardExpected: app?.guard === true,
    ...source,
    // As a guard keeps them, so a restart while the service is down has the last rules and switch. In the
    // application's own folder: the applications of a workspace may share a working directory. A folder that
    // cannot be written keeps none.
    cacheDir: proc.getBuiltinModule('node:path').join(folders[0], '.patchstack'),
    mode: env.PATCHSTACK_MODE === 'dry-run' ? 'dry-run' : 'block',
    refreshMs: env.PATCHSTACK_ENVIRONMENT === 'sandbox' ? 15_000 : 300_000,
    egress: false,
    egressRules: [],
    responseRules: [],
    reportManifest: false,
    [SELF_STARTED]: true,
  };
}

/**
 * The same without the site where there is no credential for it, neither in the environment nor, as for a
 * guard, the read-only one of the rules file: rules cannot be fetched then, and the recorded ones apply as
 * in a guard with no site. Null where that leaves none.
 */
async function reachable(options) {
  if (options.siteUuid === undefined || bundledRulesReader(options.rules) || await resolvePulseAuth(options)) return options;
  const { siteUuid: _, ...rest } = options;
  return rest.rules?.probes?.length > 0 ? rest : null;
}

function begin(options) {
  const state = startState();
  let protection = null;
  let stopped = false;
  let first = null;
  const end = () => {
    stopped = true;
    state.stop = null;
    holdRequests(null);
    releaseEntries();
    Promise.resolve(protection?.stop()).catch(() => {});
  };
  state.stop = end;
  // Requests run as probe requests from the one that is arriving, which waits for the first rules.
  installNodeServerSeam();
  const hold = (request, context) => (protection ? protection[REQUEST_REFRESH](request, context) : first);
  holdRequests(hold);
  // And in a function whose host calls a Next.js entry itself, where no server sees the request.
  const releaseEntries = holdEntryRequests(hold);
  const built = reachable(options).then((found) => (found === null ? null : createProtection(found))).then((made) => {
    if (made === null) {
      console.warn(`[patchstack] probe rules are not running: there is no guard here, and no rules or credential for site ${options.siteUuid} were recorded. Set PATCHSTACK_API_KEY where the server runs, or run \`npx @patchstack/connect protect\` in the project and build again.`);
      return end();
    }
    protection = made;
    // A guard came first after all.
    if (stopped || state.ready) return end();
    console.info('[patchstack] probe rules started without a guard of this version. Request rules apply only where a Patchstack guard runs: `npx @patchstack/connect protect` connects one.');
  }, () => {
    if (!stopped) end();
  });
  let timer;
  first = Promise.race([built, new Promise((resolve) => {
    timer = setTimeout(resolve, FIRST_RULES_MS);
  })]).finally(() => {
    clearTimeout(timer);
    first = null;
  });
}

/**
 * Start the probe rules, unless a guard runs them or this process serves nothing. `config` is what was
 * recorded when the code was instrumented: `{ base, output, apps: [{ dir, name, siteUuid, rules }] }`. Once per
 * process, whichever copy is loaded first. False where this copy knows no rules for this application, so
 * another may be asked; true where it is settled: started, or to stay off. Takes no HTTP server, so another
 * seam than the snippet's can call it. Never throws.
 */
export function start(config = null) {
  // A Next.js entry asks once a guard had its time, and is of this build whatever launched the process:
  // neither a wait for that guard nor a no that the snippet got before stands.
  if (entryRequests()?.starting) {
    startState().waiting?.();
    answer ||= null;
  }
  known ??= config;
  return (answer ??= startOnce(known));
}

function startOnce(config) {
  try {
    const proc = globalThis.process;
    if (typeof proc?.getBuiltinModule !== 'function' || Object.hasOwn(globalThis, STARTED) || Object.hasOwn(globalThis, ANNOUNCED)) return true;
    if (notServing(proc) || probesSwitchedOff() || readObject(proc, proc.cwd(), '.patchstackrc.json')?.probes?.enabled === false) return true;
    // Set by the entry of a build (`next-entry.ts`) as it loads this: it gave a guard its time already.
    const asked = Boolean(entryRequests()?.starting);
    const found = protectionOptions(config, proc, asked);
    if (found === null) return false;
    const { guardExpected, ...options } = found;
    Object.defineProperty(globalThis, STARTED, { value: true, configurable: true });
    const state = startState();
    let timer;
    const look = () => {
      clearTimeout(timer);
      state.waiting = null;
      if (state.ready) return;
      if (state.building > 0) wait();
      else begin(options);
    };
    const wait = () => {
      state.waiting = look;
      timer = setTimeout(look, GUARD_WAIT_MS);
      timer.unref?.();
    };
    // Next.js loads its guard once it already listens: one that is wired gets the time to come.
    if (state.loaded || (guardExpected && !asked)) wait();
    else look();
    return true;
  } catch {
    return false;
  }
}
