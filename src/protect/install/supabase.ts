// Supabase edge functions (`supabase/functions/<name>`) run on the Supabase Edge Runtime (Deno). The
// Supabase CLI deploys each one from its own source and imports (`npm:`, `jsr:`, URLs), never from this
// project's build output or its node_modules, so neither the request guard nor dormant probes added to the
// build reach them, and Connect has no guard for that runtime. `protect` and `protect --check` name each one.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { VerifyCheck } from './types.js';

/** The function folders under supabase/functions, project-relative; `_shared` and dot folders left out. */
export function supabaseFunctionDirs(cwd: string): string[] {
  try {
    return readdirSync(join(cwd, 'supabase', 'functions'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
      .map((entry) => `supabase/functions/${entry.name}`)
      .sort();
  } catch {
    return [];
  }
}

export const SUPABASE_FUNCTIONS_STEP =
  'Connect has no request guard or dormant probes for the Supabase Edge Runtime, so requests to these ' +
  'functions are not screened: keep the packages they import on fixed, patched versions, or move request ' +
  "handling that needs screening into this project's own server";

/** What `protect` prints for each function folder. */
export function supabaseFunctionLines(cwd: string): string[] {
  const dirs = supabaseFunctionDirs(cwd);
  if (dirs.length === 0) return [];
  return [
    `Supabase functions in supabase/functions/* are not covered by dormant probes or the request guard: ${dirs.join(', ')}`,
    `to do by hand: ${SUPABASE_FUNCTIONS_STEP}.`,
  ];
}

/** One `--check` line per function folder: shown as a gap, and never deciding the guard's verdict. */
export function supabaseFunctionChecks(cwd: string): VerifyCheck[] {
  return supabaseFunctionDirs(cwd).map((dir) => ({
    label: `${dir}: not covered by dormant probes or the request guard (Supabase Edge Runtime)`,
    ok: false,
    optional: true,
    group: 'probes' as const,
    hint: SUPABASE_FUNCTIONS_STEP,
  }));
}
