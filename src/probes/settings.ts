// Settings for the preload entry points, which take no arguments: environment variables first, then the
// `probes` object of `.patchstackrc.json` in the working directory.
//
//   PATCHSTACK_PROBES_INCLUDE=profile:nextjs,qs     what to instrument (see include.ts)
//   PATCHSTACK_PROBES_EXCLUDE=some-package          what never to instrument
//   PATCHSTACK_PROBES_RETURN=1                      also compile return-value probes in
//   PATCHSTACK_PROBES_PATCH_SITES=qs,profile:nextjs which files get patch sites: `*` (or `1`) every
//                                                   instrumented file, `0` none; default DEFAULT_PATCH_SITES
//   PATCHSTACK_PROBES_ADVISORY_LOOKUP=0             the build integrations and `probes instrument` keep to
//                                                   the bundled advisory list (advisory-list.ts reads it,
//                                                   with `probes.advisoryLookup` of the config file)
//
//   .patchstackrc.json: { "probes": { "include": ["profile:nextjs"], "exclude": [], "returnProbes": false,
//                                     "patchSites": ["profile:advisories", "my-parser"] } }
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { entriesFromEnvironment, includeEntryProblem } from './include.js';
import { switchSetting } from '../protect/probes/switch.js';

export interface ProbeSettings {
  include?: string[];
  exclude?: string[];
  returnProbes: boolean;
  /** Which instrumented files get patch sites (see `patchSiteFilter`); unset for the default set. */
  patchSites?: boolean | string[];
  /** False where `protect --no-probes` or `--remove-probes` recorded the opt-out (`"probes": { "enabled": false }`). */
  enabled: boolean;
  /** True where `.patchstackrc.json` turns probes on (`"probes": { "enabled": true }`). */
  optedIn: boolean;
  /** Entries that were left out, and why. */
  problems: string[];
}

function fromConfigFile(dir: string): { include?: unknown; exclude?: unknown; returnProbes?: unknown; patchSites?: unknown; enabled?: unknown } {
  try {
    const data = JSON.parse(readFileSync(join(dir, '.patchstackrc.json'), 'utf8')) as { probes?: unknown };
    return data && typeof data.probes === 'object' && data.probes !== null ? (data.probes as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function entries(value: unknown, label: 'include' | 'exclude' | 'patchSites', problems: string[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    problems.push(`${label} must be a list`);
    return undefined;
  }
  const out: string[] = [];
  for (const entry of value) {
    const problem = includeEntryProblem(entry, { exclude: label === 'exclude' });
    if (problem) problems.push(`${label}: ${problem}`);
    else out.push(entry as string);
  }
  return out;
}

const SWITCH_ON = new Set(['*', '1', 'true', 'yes', 'on']);
const SWITCH_OFF = new Set(['0', 'false', 'no', 'off', 'none']);

/**
 * `patchSites` from the environment or `--patch-sites` (`*`, `1`, `true`; `0`, `false`, `none`; or a
 * list) or the config file (a boolean or a list). A list with no usable entry keeps the default set
 * rather than leaving every file without patch sites.
 */
export function patchSitesSetting(value: unknown, problems: string[]): boolean | string[] | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const word = value.trim().toLowerCase();
    if (SWITCH_ON.has(word)) return true;
    if (SWITCH_OFF.has(word)) return false;
  }
  const list = typeof value === 'string' ? entriesFromEnvironment(value) : value;
  const kept = entries(list, 'patchSites', problems);
  if (kept?.includes('*')) return true;
  if (kept !== undefined && kept.length === 0) {
    problems.push('patchSites: no usable entry, so the default set applies');
    return undefined;
  }
  return kept;
}

/** The preload's settings, for `env` and the config file in `dir`. */
export function probeSettings(env: Record<string, string | undefined> = process.env, dir: string = process.cwd()): ProbeSettings {
  const file = fromConfigFile(dir);
  const problems: string[] = [];
  const include = entries(entriesFromEnvironment(env.PATCHSTACK_PROBES_INCLUDE) ?? file.include, 'include', problems);
  const exclude = entries(entriesFromEnvironment(env.PATCHSTACK_PROBES_EXCLUDE) ?? file.exclude, 'exclude', problems);
  const returnProbes = switchSetting('PATCHSTACK_PROBES_RETURN', env.PATCHSTACK_PROBES_RETURN, file.returnProbes === true);
  const patchSites = patchSitesSetting(env.PATCHSTACK_PROBES_PATCH_SITES?.trim() || file.patchSites, problems);
  return { ...(include ? { include } : {}), ...(exclude ? { exclude } : {}), returnProbes, ...(patchSites !== undefined ? { patchSites } : {}), enabled: file.enabled !== false, optedIn: file.enabled === true, problems };
}


