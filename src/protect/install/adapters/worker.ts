// Adapter: a Cloudflare Worker without a framework (`export default { fetch }`, or an app such as Hono's).
// The guard wraps the default export of the module wrangler's `main`, or `entrypoint` in cloudflare.config.ts, names. What cannot be wrapped from the
// source alone is not matched here: the generic scaffold's plan says what to write (see worker-entry.ts).

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ensureProjectDirectorySync, removeFileSync, writeProjectFileSync } from '../../../safe-file.js';
import { genericDir, genericVerify, guardIsImported, scaffoldGeneric, workerEnvNote } from '../generic.js';
import { sourceCompiler } from '../syntax.js';
import { missingRules } from '../seam.js';
import { matchesGuardTemplate } from '../template-match.js';
import type { Adapter, VerifyResult, WireOptions, WireResult } from '../types.js';
import { log, read } from '../util.js';
import { unwrapWorker, WORKER_WRAPPER, workerEntry, workerGuardSpecifier, workerWrapped, wrapWorker } from '../worker-entry.js';

const TEMPLATE = 'generic-guard.ts';

/** The entry this wraps, or has wrapped. One that reaches the guard some other way is wired by hand. */
function entryFile(cwd: string): string | null {
  const entry = workerEntry(cwd);
  if (entry === null || entry.file === null || entry.problem !== null) return null;
  const source = read(join(cwd, entry.file));
  if (source.includes(WORKER_WRAPPER)) return entry.file;
  // Only the import is left: nothing uses it, so there is no wiring of the app's own.
  const ts = sourceCompiler(cwd);
  const plain = ts ? unwrapWorker(ts, entry.file, source) : null;
  if (plain !== null && plain !== source) return entry.file;
  const dir = genericDir(cwd);
  // Asked also where the guard file is gone: the import is still the app's own wiring.
  return /\bprotectFetch\b/.test(source) || ['ts', 'js', 'cjs'].some((ext) => guardIsImported(cwd, join(cwd, dir, `guard.${ext}`))) ? null : entry.file;
}

function wire(cwd: string, opts: WireOptions): WireResult {
  const ts = sourceCompiler(cwd);
  const file = entryFile(cwd);
  if (!ts || !file) return { ok: false, changed: [] };
  const source = read(join(cwd, file));
  // Outside src/, the entry is beside a front end that has src/ to itself.
  if (!file.startsWith('src/') && !existsSync(join(cwd, 'src/patchstack')) && !existsSync(join(cwd, 'server/patchstack'))) ensureProjectDirectorySync(cwd, join(cwd, 'patchstack'));
  const dir = genericDir(cwd);
  const plain = workerWrapped(ts, file, source, dir) ? null : unwrapWorker(ts, file, source);
  const next = plain === null ? source : wrapWorker(ts, file, plain, workerGuardSpecifier(cwd, file, dir));
  if (next === null || (next === source && !workerWrapped(ts, file, source, dir))) {
    log(`Cloudflare Worker: ${file} was left as it is; pass its default export through \`protectFetch\` from ${dir}/guard.ts by hand.`);
    return { ok: false, changed: [] };
  }
  const changed: string[] = [];
  // The bundler reads the TypeScript guard, which carries its rules; the JavaScript ones read them from a disk a Worker has not.
  for (const ext of ['js', 'cjs']) {
    if (matchesGuardTemplate(cwd, `${dir}/guard.${ext}`, `generic-guard.${ext}`)) {
      removeFileSync(join(cwd, dir, `guard.${ext}`));
      changed.push(`${dir}/guard.${ext}`);
    }
  }
  changed.push(...scaffoldGeneric(cwd, opts, TEMPLATE, 'guard.ts', file).changed);
  if (!matchesGuardTemplate(cwd, `${dir}/guard.ts`, TEMPLATE)) {
    log(`Custom guard helper needs manual review; ${file} was left untouched.`);
    return { ok: false, changed };
  }
  if (next !== source) {
    writeProjectFileSync(cwd, file, next);
    changed.push(file);
  }
  log(`Cloudflare Worker: ${file} (the entry in ${workerEntry(cwd)!.config}) screens every request and response; its other handlers and exports are as they were.`);
  const env = workerEnvNote(cwd);
  if (env.length > 0) log(env.join('\n'));
  return { ok: true, changed };
}

function verify(cwd: string): VerifyResult {
  const ts = sourceCompiler(cwd);
  const file = entryFile(cwd);
  const dir = genericDir(cwd);
  const wrapped = !!ts && file !== null && workerWrapped(ts, file, read(join(cwd, file)), dir);
  // The guard's own checks; whether the entry uses it is asked of the default export here.
  const helper = genericVerify(cwd).checks.filter((check) => !check.label.startsWith('guard imported'));
  const checks = [
    ...helper,
    ...missingRules(cwd, `${dir}/rules.json`),
    { label: `the Worker's default export passes requests through the guard (${file ?? 'its entry'})`, ok: wrapped, hint: `run \`patchstack-connect protect\`, or pass it through \`protectFetch\` from ${dir}/guard.ts by hand` },
  ];
  return { wired: checks.every((check) => check.ok || check.optional), checks };
}

/** On removal: the entry without the wrapper, or what is left to the hand. */
export function unwireWorker(cwd: string): { changed: string[]; manual: string[] } {
  const ts = sourceCompiler(cwd);
  const file = ts ? workerEntry(cwd)?.file : null;
  if (!ts || !file || !existsSync(join(cwd, file))) return { changed: [], manual: [] };
  const source = read(join(cwd, file));
  if (!source.includes(`function ${WORKER_WRAPPER}`) || source.includes('worker.fetch.bind(worker)')) return { changed: [], manual: [] };
  const plain = unwrapWorker(ts, file, source);
  if (plain === null) return { changed: [], manual: [`${file}: take out \`${WORKER_WRAPPER}\`, its use around the default export and the guard's import by hand`] };
  writeProjectFileSync(cwd, file, plain);
  return { changed: [file], manual: [] };
}

export const workerAdapter: Adapter = {
  name: 'cloudflare-worker',
  label: 'Cloudflare Worker',
  detect: (cwd) => entryFile(cwd) !== null,
  wire,
  verify,
};
