// Supabase edge functions (`supabase/functions/<name>`) run on the Supabase Edge Runtime (Deno). The
// Supabase CLI deploys each one from its own source and imports (`npm:`, `jsr:`, URLs), never from this
// project's build output or its node_modules, so neither the request guard nor dormant probes added to the
// build reach them, and Connect has no guard for that runtime. A builder platform's backend
// functions (`PLATFORM_FUNCTIONS_DIR/<name>`) are deployed on Deno the same way. `protect` and `protect --check`
// name each one.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { VerifyCheck } from './types.js';
import { PLATFORM_FUNCTIONS_DIR } from '../../map/sources.js';

/** The function folders under `parent` (`supabase/functions`), project-relative; `_shared` and dot folders left out. */
function functionDirs(cwd: string, parent: string): string[] {
  try {
    return readdirSync(join(cwd, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
      .map((entry) => `${parent}/${entry.name}`)
      .sort();
  } catch {
    return [];
  }
}

/** The function folders under supabase/functions, project-relative; `_shared` and dot folders left out. */
export function supabaseFunctionDirs(cwd: string): string[] {
  return functionDirs(cwd, 'supabase/functions');
}

/** The function folders under the platform's functions folder, project-relative. */
export function platformFunctionDirs(cwd: string): string[] {
  return functionDirs(cwd, PLATFORM_FUNCTIONS_DIR);
}

const PLATFORM_FUNCTIONS_STEP =
  'Connect has no request guard or dormant probes for the Deno runtime these functions are deployed on, so ' +
  'requests to them are not screened: keep the packages they import on fixed, patched versions, or move request ' +
  "handling that needs screening into this project's own server";

export const SUPABASE_FUNCTIONS_STEP =
  'Connect has no request guard or dormant probes for the Supabase Edge Runtime, so requests to these ' +
  'functions are not screened: keep the packages they import on fixed, patched versions, or move request ' +
  "handling that needs screening into this project's own server";

/** What `protect` prints for each function folder. */
export function supabaseFunctionLines(cwd: string): string[] {
  const dirs = supabaseFunctionDirs(cwd);
  const platform = platformFunctionDirs(cwd);
  return [
    ...(dirs.length === 0 ? [] : [
      `Supabase functions in supabase/functions/* are not covered by dormant probes or the request guard: ${dirs.join(', ')}`,
      `to do by hand: ${SUPABASE_FUNCTIONS_STEP}.`,
    ]),
    ...(platform.length === 0 ? [] : [
      `Platform function folders are not covered by dormant probes or the request guard: ${platform.join(', ')}`,
      `to do by hand: ${PLATFORM_FUNCTIONS_STEP}.`,
    ]),
  ];
}

/** One `--check` line per function folder: shown as a gap, and never deciding the guard's verdict. */
export function supabaseFunctionChecks(cwd: string): VerifyCheck[] {
  const check = (runtime: string, hint: string) => (dir: string): VerifyCheck => ({
    label: `${dir}: not covered by dormant probes or the request guard (${runtime})`,
    ok: false,
    optional: true,
    group: 'probes',
    hint,
  });
  return [
    ...supabaseFunctionDirs(cwd).map(check('Supabase Edge Runtime', SUPABASE_FUNCTIONS_STEP)),
    ...platformFunctionDirs(cwd).map(check('platform function folder, deployed on Deno', PLATFORM_FUNCTIONS_STEP)),
  ];
}
