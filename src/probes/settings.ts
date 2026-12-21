// Settings for the preload entry points, which take no arguments: environment variables first, then the
// `probes` object of `.patchstackrc.json` in the working directory.
//
//   PATCHSTACK_PROBES_INCLUDE=profile:nextjs,qs     what to instrument (see include.ts)
//   PATCHSTACK_PROBES_EXCLUDE=some-package          what never to instrument
//   PATCHSTACK_PROBES_RETURN=1                      also compile return-value probes in
//
//   .patchstackrc.json: { "probes": { "include": ["profile:nextjs"], "exclude": [], "returnProbes": false } }
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { entriesFromEnvironment, fileFilter, includeEntryProblem } from './include.js';

export interface ProbeSettings {
  include?: string[];
  exclude?: string[];
  returnProbes: boolean;
  /** Entries that were left out, and why. */
  problems: string[];
}

function fromConfigFile(dir: string): { include?: unknown; exclude?: unknown; returnProbes?: unknown } {
  try {
    const data = JSON.parse(readFileSync(join(dir, '.patchstackrc.json'), 'utf8')) as { probes?: unknown };
    return data && typeof data.probes === 'object' && data.probes !== null ? (data.probes as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function entries(value: unknown, label: 'include' | 'exclude', problems: string[]): string[] | undefined {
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

/** The preload's settings, for `env` and the config file in `dir`. */
export function probeSettings(env: Record<string, string | undefined> = process.env, dir: string = process.cwd()): ProbeSettings {
  const file = fromConfigFile(dir);
  const problems: string[] = [];
  const include = entries(entriesFromEnvironment(env.PATCHSTACK_PROBES_INCLUDE) ?? file.include, 'include', problems);
  const exclude = entries(entriesFromEnvironment(env.PATCHSTACK_PROBES_EXCLUDE) ?? file.exclude, 'exclude', problems);
  const returnProbes = env.PATCHSTACK_PROBES_RETURN !== undefined ? env.PATCHSTACK_PROBES_RETURN === '1' : file.returnProbes === true;
  return { ...(include ? { include } : {}), ...(exclude ? { exclude } : {}), returnProbes, problems };
}

/** Whether these settings instrument the Next.js server, so its request seam is wanted. */
export function instrumentsNextServer(settings: Pick<ProbeSettings, 'include' | 'exclude'>): boolean {
  return fileFilter(settings.include, settings.exclude)('next', 'dist/server/next-server.js');
}
