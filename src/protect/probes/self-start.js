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
import { holdRequests, installNodeServerSeam } from './server-seam.js';
import { SELF_STARTED, startState } from './start-state.js';

/** How long after a guard's module loaded, or a guard began to build, this looks whether one is in charge. */
const GUARD_WAIT_MS = 2_000;
/** The most a request waits for the first rules: what a guard's own start is bound to, and a little. */
const FIRST_RULES_MS = 6_000;

const STARTED = Symbol.for('@patchstack/connect.probesStarted');

/** Set once this copy was asked: a recorded copy starts itself as it loads, and the snippet asks again. */
let asked = false;

/** A build or a test run, which may well start a server: nothing starts there. */
function notServing(proc) {
  const env = proc.env ?? {};
  return env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT || env.VITEST || env.JEST_WORKER_ID)
    || env.NEXT_PHASE === 'phase-production-build'
    || /^(?:(?:pre|post)?(?:build|test)|test:.*)$/.test(env.npm_lifecycle_event ?? '')
    || proc.argv?.[2] === 'build';
}

/** `.patchstackrc.json` in the working directory, where it ships. */
function projectConfig(proc) {
  try {
    const read = JSON.parse(proc.getBuiltinModule('node:fs').readFileSync(proc.getBuiltinModule('node:path').join(proc.cwd(), '.patchstackrc.json'), 'utf8'));
    return read && typeof read === 'object' ? read : {};
  } catch {
    return {};
  }
}

/** The guard's rules files a generated guard keeps, where nothing was recorded: Connect's own starter, or a preload. */
const RULES_FILES = ['patchstack.rules.json', 'src/patchstack.rules.json', 'server/middleware/patchstack.rules.json', ...['', 'src/', 'server/', 'src/integrations/'].map((dir) => `${dir}patchstack/rules.json`)];

/** The probe rules in the project's own rules file, and its read-only credential for more, where that ships. */
function projectRules(proc) {
  for (const file of RULES_FILES) {
    try {
      const bundle = JSON.parse(proc.getBuiltinModule('node:fs').readFileSync(proc.getBuiltinModule('node:path').join(proc.cwd(), file), 'utf8'));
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
 * What was recorded for the application this process runs: the only one, else the one whose folder holds the
 * main script or the working directory, else none (a shared node_modules must not lend one app another's site).
 */
export function recordedApp(apps, base, proc) {
  if (!Array.isArray(apps) || apps.length === 0) return null;
  if (apps.length === 1) return apps[0];
  const path = proc.getBuiltinModule('node:path');
  const places = [proc.argv?.[1], proc.cwd()].filter((place) => typeof place === 'string');
  for (const place of places) {
    const inside = apps.filter((app) => {
      const rel = path.relative(path.resolve(base, app.dir), place);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });
    if (inside.length > 0) return inside.sort((a, b) => b.dir.length - a.dir.length)[0];
  }
  return null;
}

/** The options a generated guard builds its protection with, and whether one is wired, or null where there is no source of probe rules. */
function protectionOptions(config, proc) {
  const env = proc.env ?? {};
  const project = projectConfig(proc);
  if (project.probes?.enabled === false) return null;
  const app = recordedApp(config?.apps, config?.base ?? proc.cwd(), proc);
  const siteUuid = app?.siteUuid ?? project.siteUuid ?? env.PATCHSTACK_SITE_UUID;
  const recorded = app?.rules ?? projectRules(proc);
  const rules = recorded ? { ...recorded, firewall: [] } : undefined;
  const source = siteUuid
    ? { siteUuid, rules: rules ?? { firewall: [] } }
    : env.PATCHSTACK_WAF_TOKEN
      ? { token: env.PATCHSTACK_WAF_TOKEN }
      : rules?.probes?.length > 0 ? { rules } : null;
  if (source === null) return null;
  const path = proc.getBuiltinModule('node:path');
  // The rules a guard here kept, read and kept up to date; without that folder none is made.
  const cacheDir = path.join(proc.cwd(), '.patchstack');
  return {
    guardExpected: app?.guard === true,
    ...source,
    ...(proc.getBuiltinModule('node:fs').existsSync(cacheDir) ? { cacheDir } : {}),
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
    Promise.resolve(protection?.stop()).catch(() => {});
  };
  state.stop = end;
  // Requests run as probe requests from the one that is arriving, which waits for the first rules.
  installNodeServerSeam();
  holdRequests((sync) => (protection ? protection[REQUEST_REFRESH](sync) : first));
  const built = reachable(options).then((found) => (found === null ? null : createProtection(found))).then((made) => {
    if (made === null) return end();
    protection = made;
    // A guard came first after all.
    if (stopped || state.ready) return end();
    console.info('[patchstack] probe rules started without a guard: no Patchstack guard runs in this app, so request rules do not apply. `npx @patchstack/connect protect` connects one.');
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
 * recorded when the code was instrumented: `{ base, apps: [{ dir, siteUuid, rules }] }`. Once per process,
 * whichever copy is loaded first. Takes no HTTP server, so another seam than the snippet's can call it.
 * Never throws.
 */
export function start(config = null) {
  if (asked) return false;
  asked = true;
  try {
    const proc = globalThis.process;
    if (typeof proc?.getBuiltinModule !== 'function' || Object.hasOwn(globalThis, STARTED)) return false;
    if (notServing(proc) || probesSwitchedOff()) return false;
    const found = protectionOptions(config, proc);
    if (found === null) return false;
    const { guardExpected, ...options } = found;
    Object.defineProperty(globalThis, STARTED, { value: true, configurable: true });
    const state = startState();
    const look = () => {
      if (state.ready) return;
      if (state.building > 0) wait();
      else begin(options);
    };
    const wait = () => {
      setTimeout(look, GUARD_WAIT_MS).unref?.();
    };
    // Next.js loads its guard once it already listens: one that is wired gets the time to come.
    if (state.loaded || guardExpected) wait();
    else look();
    return true;
  } catch {
    return false;
  }
}
