// `protect --remove`: takes out what `protect` put in the project, and the steps `setup` added to
// package.json's scripts, and only that.
//
// Files `protect` wrote are deleted where they still match what it wrote (a helper someone edited is named,
// not deleted). Its edits to the app's own files are taken back exactly: the managed `#region patchstack`
// blocks and the guard imports, the Next.js handler wiring, and the `resolveJsonModule` option where
// `protect` recorded that it turned it on. What cannot be taken back exactly is listed for a person.

import { existsSync, lstatSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type tsType from 'typescript';
import { writeProjectFileSync } from '../../safe-file.js';
import { read, templatesDir } from './util.js';
import { sourceCompiler } from './syntax.js';
import { EDITS_FILE, guardFilesIn, readEdits, readRulesRecord, recordGuard, RULES_RECORD, rulesDigest, updateEdits, writeRulesRecord } from './rules-record.js';
import { stripComments } from './source-scope.js';
import { DEV_WRAPPER, MAP_COMMAND, MARK_BUILD_COMMAND, PACKAGE_CHANGE_SCRIPT, SCAN_COMMAND } from '../../own-scripts.js';
import { CLIENT_TUNNEL } from './adapters/tanstack-supabase.js';
import { unwireTanstackEntry, unwireWorkerMain } from './adapters/tanstack.js';
import { unwireVinext } from './adapters/vinext.js';
import { unwireWorker } from './adapters/worker.js';
import { matchesGuardTemplate } from './template-match.js';
import { workspacePackageDirs } from './workspaces.js';
import { NEXT_PROXY_STUB, unwireNextSource } from './adapters/next-source.js';
import { nextRouteFiles } from './adapters/next.js';

export interface RemovalResult {
  /** Files edited back to what they were. */
  changed: string[];
  /** Files and directories deleted. */
  removed: string[];
  /** What a person has to do, one line each. */
  manual: string[];
}

/** The one stretch of text `after` adds to `before`, and where, or null where the change is not one insertion. */
function insertion(before: string, after: string): { inserted: string; at: number } | null {
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  const inserted = after.slice(at, at + after.length - before.length);
  return after.slice(0, at) + after.slice(at + inserted.length) === before ? { inserted, at } : null;
}

/** Record the `resolveJsonModule` option `protect` inserted into tsconfig.json, beside the guard. */
export function recordTsconfigEdit(cwd: string, guardDir: string, before: string, after: string): void {
  const edit = insertion(before, after);
  if (edit) updateEdits(cwd, join(cwd, guardDir), (edits) => ({ ...edits, tsconfig: edit }));
}

/** Record the option `protect` inserted into tsconfig.json so Node can import the guard as guard.ts. */
export function recordTsImportsEdit(cwd: string, guardDir: string, before: string, after: string, option: string): void {
  const edit = insertion(before, after);
  if (edit) updateEdits(cwd, join(cwd, guardDir), (edits) => ({ ...edits, tsconfigTsImports: { ...edit, option } }));
}

/** Record the text `protect` inserted into the config file `file`, beside the guard. */
export function recordConfigEdit(cwd: string, guardDir: string, file: string, before: string, after: string): void {
  const edit = insertion(before, after);
  if (edit) updateEdits(cwd, join(cwd, guardDir), (edits) => ({ ...edits, config: { file, ...edit } }));
}

/** Take back an insertion recorded in `file`, where it is still there once; false where it is not. */
function takeBack(cwd: string, file: string, edit: { inserted: string; at: number }, result: RemovalResult): boolean {
  const full = join(cwd, file);
  if (!existsSync(full)) return false;
  const text = read(full);
  const at = text.slice(edit.at, edit.at + edit.inserted.length) === edit.inserted ? edit.at : text.indexOf(edit.inserted);
  if (at === -1 || text.indexOf(edit.inserted, at + 1) !== -1) return false;
  writeProjectFileSync(cwd, full, text.slice(0, at) + text.slice(at + edit.inserted.length), { encoding: 'utf8' });
  result.changed.push(file);
  return true;
}

const SKIP = new Set(['node_modules', '.git', '.next', '.nuxt', '.output', '.svelte-kit', '.vercel', '.netlify', '.turbo', '.cache', 'coverage', 'dist', 'build', 'out']);
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

function walk(cwd: string): { dirs: string[]; files: string[] } {
  const dirs: string[] = [];
  const files: string[] = [];
  let seen = 0;
  const visit = (rel: string, depth: number): void => {
    let entries;
    try { entries = readdirSync(join(cwd, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++seen > 20000) return;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP.has(entry.name)) continue;
        if (entry.name === 'patchstack') dirs.push(child);
        if (depth < 6) visit(child, depth + 1);
      } else if (entry.isFile()) files.push(child);
    }
  };
  visit('', 0);
  return { dirs, files };
}

const GUARD_TEMPLATES: Record<string, string[]> = {
  'guard.ts': ['express-guard.ts', 'fastify-plugin.ts', 'generic-guard.ts', 'fetch-guard.ts', 'guard.ts'],
  'guard.js': ['express-guard.js', 'fastify-plugin.js', 'generic-guard.js'],
  'guard.mjs': ['express-guard.js', 'fastify-plugin.js', 'generic-guard.js'],
  'guard.cjs': ['express-guard.cjs', 'fastify-plugin.cjs', 'generic-guard.cjs'],
  'guard.server.ts': ['react-router-guard.server.ts'],
};

/** Framework seam files `protect` writes whole, with the template each comes from. */
const SEAMS: Array<{ files: string[]; template: string; marker: string }> = [
  { files: ['src/hooks.server.ts', 'src/hooks.server.js'], template: 'sveltekit-hooks.ts', marker: '#region patchstack-sveltekit' },
  { files: ['src/middleware.ts', 'src/middleware.js', 'src/middleware/index.ts', 'src/middleware/index.js'], template: 'astro-middleware.ts', marker: '#region patchstack-astro' },
  { files: ['server/middleware/patchstack.ts', 'server/middleware/patchstack.js'], template: 'nuxt-middleware.ts', marker: '#region patchstack-nuxt' },
  { files: ['middleware.ts', 'middleware.js', 'src/middleware.ts', 'src/middleware.js'], template: 'next-middleware.ts', marker: '#region patchstack-next (' },
];

/** A file the guard's own name in it shows was written by `protect` from a template, unchanged since. */
function unchangedTemplate(cwd: string, file: string, templates: string[]): boolean {
  return templates.some((template) => existsSync(join(templatesDir(), template)) && matchesGuardTemplate(cwd, file, template));
}

/** The Next.js helper as `protect` wrote it: the template, or for a JavaScript app the template compiled. */
function unchangedNextGuard(cwd: string, file: string, ts: typeof tsType | null): boolean {
  if (file.endsWith('.ts')) return unchangedTemplate(cwd, file, ['next-guard.ts']);
  if (!ts) return false;
  const uuid = (text: string) => text.replace(/const PS_SITE_UUID = "[^"]*";/, 'const PS_SITE_UUID = "";');
  const compiled = ts.transpileModule(read(join(templatesDir(), 'next-guard.ts')), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return uuid(read(join(cwd, file))) === uuid(compiled);
}

// The registration block `protect` puts after the app's body parser ends in a line break of its own.
const REGISTRATION = /\n\/\/ #region patchstack \(managed by patchstack-connect protect[^\n]*\n[^\n]*\n\/\/ #endregion patchstack\n(?=\n)/g;
const REGION = /\n[ \t]*\/\/ #region (patchstack(?:-guard|-function-guard)?) \(managed by patchstack-connect protect[^\n]*\n[\s\S]*?\n[ \t]*\/\/ #endregion \1(?=\n|$)/g;
const IMPORT_LINE = /^(?:import\s*\{\s*([\w$,\s]+?)\s*\}\s*from\s*|const\s*\{\s*([\w$,\s]+?)\s*\}\s*=\s*require\(\s*)["']([^"']+)["']\s*\)?;?[ \t]*$/;
// Any module specifier on a line: an import, an export from, a require or a dynamic import.
const SPECIFIER = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|^\s*import\s*)["']([^"']+)["']/g;

/** The source without the managed blocks and the guard imports nothing else in it uses any more. */
function unwireRegions(source: string, isGuard: (specifier: string) => boolean): string {
  // TanStack Start's middleware blocks, each with the blank line `protect` put after it.
  let out = source.replace(/^\/\/ #region (patchstack-(?:function-)?guard) \(managed by patchstack-connect protect[^\n]*\n[\s\S]*?\n\/\/ #endregion \1\n\n/gm, '');
  out = out.replace(REGISTRATION, '').replace(REGION, '');
  // TanStack Start with Supabase: the middleware registered in src/start.ts, and the getRequest import
  // `protect` added for it, and the browser tunnel in the Supabase client.
  if (source.includes('#region patchstack-guard') || source.includes('#region patchstack-function-guard')) {
    out = out.replace('functionMiddleware: [patchstackFunctionGuard],\n    ', '').replace(/\bpatchstackGuard, |\bpatchstackFunctionGuard, /g, '');
    const request = 'import { getRequest } from "@tanstack/react-start/server";\n';
    if (out.includes(request) && !/\bgetRequest\b/.test(out.replace(request, ''))) out = out.replace(request, '');
  }
  out = out.replace(`\n${CLIENT_TUNNEL}`, '');
  // React Router's root module: the export protect appends after the import it adds, which then goes too.
  out = out.replace(/\n\nexport const middleware = \[patchstackRootMiddleware\];\n$/, '');
  const lines = out.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = IMPORT_LINE.exec(lines[i]!);
    if (!match || !isGuard(match[3]!)) continue;
    const names = (match[1] ?? match[2]!).split(',').map((name) => name.trim()).filter(Boolean);
    const rest = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n');
    if (names.some((name) => new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(rest))) continue;
    lines.splice(i, 1);
  }
  return lines.join('\n');
}

/** Output directories a build of this project writes, where a compiled copy of the guard can be left behind. */
function outputDirs(cwd: string): string[] {
  const dirs = new Set(['dist', 'build', 'out']);
  try {
    const ts = createRequire(join(cwd, 'package.json'))('typescript') as typeof tsType;
    const config = ts.readConfigFile(join(cwd, 'tsconfig.json'), ts.sys.readFile);
    const outDir = (config.config as { compilerOptions?: { outDir?: unknown } } | undefined)?.compilerOptions?.outDir;
    if (typeof outDir === 'string') dirs.add(relative(cwd, resolve(cwd, outDir)).split(sep).join('/'));
  } catch {
    // No TypeScript or no tsconfig: the conventional names.
  }
  return [...dirs].filter((dir) => dir && !dir.startsWith('..'));
}

/** A build output folder that holds nothing but a compiled guard and its rules. */
function compiledGuardOnly(dir: string): boolean {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries.some((entry) => /^guard(?:\.server)?\.[cm]?js$/.test(entry.name))
      && entries.every((entry) => entry.isFile() && /^(?:guard(?:\.server)?\.(?:[cm]?js|d\.[cm]?ts)(?:\.map)?|rules\.json|protect-edits\.json)$/.test(entry.name));
  } catch {
    return false;
  }
}

/** The digest of the rules.json that releases up to 0.6.3 shipped: they wrote it without a record. */
const UNRECORDED_RULES = '3eab9d25fd1cf018d146b7b824fec409e018cffeb2bf81b657ffb0daabf840eb';

/** The digests of the rules files `protect` ships or shipped, for a file an earlier release wrote without a record. */
function shippedRulesDigests(): Set<string> {
  return new Set([UNRECORDED_RULES, ...['rules.json', 'demo-rules.json'].map((name) => rulesDigest(read(join(templatesDir(), name)))).filter((digest) => digest !== null)]);
}

/**
 * Whether the rules file at `rel` can go: deleted only where its digest is the one recorded when `protect`
 * or `setup` last wrote it, or, with no record (earlier releases kept none), the digest of a rules file
 * `protect` ships. Otherwise the line to do by hand.
 */
function removeRulesFile(cwd: string, rel: string, recorded: Record<string, string>, result: RemovalResult): void {
  const full = join(cwd, rel);
  const digest = rulesDigest(read(full));
  const known = recorded[rel];
  if (digest !== null && (known !== undefined ? digest === known : shippedRulesDigests().has(digest))) {
    rmSync(full);
    result.removed.push(rel);
  } else if (known !== undefined) {
    result.manual.push(`${rel}: edited since protect or setup wrote it, so it was left in place; delete it if nothing uses it`);
  } else {
    result.manual.push(`${rel}: not as protect wrote it, and there is no record of what setup wrote to it, so it was left in place; delete it if nothing uses it`);
  }
}

function removeEmptyDir(path: string): boolean {
  try {
    if (readdirSync(path).length > 0) return false;
    rmdirSync(path);
    return true;
  } catch {
    return false;
  }
}

const SETUP_STEPS = new Set([SCAN_COMMAND, MAP_COMMAND, MARK_BUILD_COMMAND, PACKAGE_CHANGE_SCRIPT]);
const SETUP_SCRIPTS = ['postinstall', 'dependencies', 'prebuild', 'build', 'postbuild', 'dev'];

/**
 * Take the steps `setup` added out of package.json's scripts: each `&&` step that is exactly as `setup`
 * writes it, and the wrapper before the dev command. A script left empty goes. A step that runs
 * `patchstack-connect` in any other form is listed: it is not as `setup` wrote it.
 */
function unwireSetupScripts(cwd: string, result: RemovalResult): void {
  const file = join(cwd, 'package.json');
  let raw: string;
  let pkg: { scripts?: Record<string, unknown> };
  try {
    raw = read(file);
    pkg = JSON.parse(raw) as typeof pkg;
  } catch {
    return;
  }
  const scripts = pkg.scripts;
  if (!scripts || typeof scripts !== 'object') return;
  let changed = false;
  for (const name of SETUP_SCRIPTS) {
    const value = scripts[name];
    if (typeof value !== 'string') continue;
    let next = value;
    if (name === 'dev' && next.startsWith(DEV_WRAPPER)) next = next.slice(DEV_WRAPPER.length);
    const parts = next.split(' && ');
    const kept = parts.filter((part) => !SETUP_STEPS.has(part.trim()));
    next = kept.join(' && ');
    if (next !== value) {
      if (kept.length === 0) delete scripts[name];
      else scripts[name] = next;
      changed = true;
    }
    if (/\bpatchstack-connect\b/.test(next)) {
      result.manual.push(`package.json: the "${name}" script still runs patchstack-connect, not as setup wrote it: take it out of "${next}"`);
    }
  }
  if (!changed) return;
  if (Object.keys(scripts).length === 0) delete pkg.scripts;
  const indent = raw.match(/^[\t ]+(?=")/m)?.[0] ?? '  ';
  writeProjectFileSync(cwd, file, `${JSON.stringify(pkg, null, indent)}${raw.endsWith('\n') ? '\n' : ''}`, { encoding: 'utf8' });
  result.changed.push('package.json');
}

/** Take out of the project at `cwd` what `protect` put in, and setup's script steps. The dormant-probe wiring is `unwireProbes`'s. */
export function removeProtection(cwd: string): RemovalResult {
  const result: RemovalResult = { changed: [], removed: [], manual: [] };
  unwireSetupScripts(cwd, result);
  // A vinext Worker entry: the one protect wrote goes, with `main` set back; the app's own is unwrapped.
  const vinext = unwireVinext(cwd);
  result.changed.push(...vinext.changed);
  result.removed.push(...vinext.removed);
  result.manual.push(...vinext.manual);
  if (vinext.removed.length > 0) removeEmptyDir(join(cwd, 'worker'));
  for (const dir of [cwd, ...workspacePackageDirs(cwd)]) {
    const worker = unwireWorker(dir);
    const at = (text: string) => join(relative(cwd, dir), text).split(sep).join('/');
    result.changed.push(...worker.changed.map(at));
    result.manual.push(...worker.manual.map(at));
  }
  const ts = sourceCompiler(cwd);
  const walked = walk(cwd);
  const dirs = walked.dirs;
  // An entry the config no longer names, or names for one environment, is wrapped still.
  for (const file of walked.files.filter((name) => SOURCE.test(name))) {
    const worker = unwireWorker(cwd, file);
    result.changed.push(...worker.changed);
    result.manual.push(...worker.manual.filter((step) => !result.manual.includes(step)));
  }
  // The Next.js route handlers protect wired, found as protect finds them: at any depth, in any folder.
  const files = [...new Set([...walked.files, ...nextRouteFiles(cwd)])];
  const guardFiles = new Set<string>();
  for (const dir of dirs) for (const name of Object.keys(GUARD_TEMPLATES)) {
    if (existsSync(join(cwd, dir, name))) guardFiles.add(`${dir}/${name}`);
  }
  const bare = (path: string): string => path.replace(/\.(?:[cm]?[jt]s)$/, '');
  // The guards a specifier in `file` names. One through a path alias (`@/integrations/patchstack/guard`)
  // is matched by its end, as no alias is resolved here.
  const guardsIn = (file: string, specifier: string): string[] => {
    if (specifier.startsWith('.')) {
      const target = bare(relative(cwd, resolve(cwd, dirname(file), specifier)).split(sep).join('/'));
      const named = [...guardFiles].filter((guard) => bare(guard) === target);
      return named.length > 0 || !/(^|\/)patchstack\/guard(?:\.server)?$/.test(target) ? named : [target];
    }
    const tail = /(?:^|\/)(patchstack\/guard(?:\.server)?)(?:\.[cm]?[jt]s)?$/.exec(specifier);
    if (!tail) return [];
    const rest = bare(specifier).split('/').slice(1).join('/');
    const named = [...guardFiles].filter((guard) => `/${bare(guard)}`.endsWith(`/${rest}`));
    if (named.length > 0) return named;
    const any = [...guardFiles].filter((guard) => bare(guard).endsWith(tail[1]!));
    return any.length > 0 ? any : [tail[1]!];
  };
  const isGuardIn = (file: string) => (specifier: string): boolean => guardsIn(file, specifier).length > 0;

  // The app's own files: the wiring comes out first, so the files it pointed at can go after.
  // The guards a file still imports after its wiring came out, and the files that do.
  const referenced = new Map<string, string[]>();
  let ownTanstackEntry = false;
  for (const file of files) {
    if (!SOURCE.test(file) || [...guardFiles].includes(file) || /(^|\/)patchstack\.next\.[jt]s$/.test(file)) continue;
    const full = join(cwd, file);
    let source: string;
    try { source = read(full); } catch { continue; }
    if (!source.includes('patchstack') && !source.includes('Patchstack')) continue;
    const name = basename(file);
    let next = source;
    if (ts && (source.includes('#region patchstack-next-route') || source.includes('#region patchstack-next-composed'))) {
      const route = /^route\.[jt]sx?$/.test(name);
      const unwired = unwireNextSource(ts, file, source, route);
      if (unwired === null) {
        result.manual.push(`${file}: take out the Patchstack wiring by hand (the \`#region patchstack-next\` block, \`psHandle\`, and the \`screenPatchstackResponse(…)\`/\`forwardPatchstackScreened(…)\` around each return), or restore the file from version control`);
        continue;
      }
      if (!route && unwired === NEXT_PROXY_STUB) {
        rmSync(full);
        result.removed.push(file);
        continue;
      }
      next = unwired;
    }
    // TanStack Start's server entry: deleted where protect created it, else unwrapped.
    if (ts && file === 'src/server.ts' && source.includes('protectFetch')) {
      const entry = unwireTanstackEntry(ts, next);
      if (entry?.created) {
        rmSync(full);
        result.removed.push(file);
        continue;
      }
      if (entry) {
        next = entry.source;
        ownTanstackEntry = true;
      }
    }
    const seam = SEAMS.find((s) => s.files.includes(file) && source.includes(s.marker));
    if (seam) {
      if (unchangedTemplate(cwd, file, [seam.template])) {
        rmSync(full);
        result.removed.push(file);
      } else result.manual.push(`${file}: written by protect and edited since; take out the Patchstack parts by hand`);
      continue;
    }
    next = unwireRegions(next, isGuardIn(file));
    if (next !== source) {
      writeProjectFileSync(cwd, full, next, { encoding: 'utf8' });
      result.changed.push(file);
    }
    // A path in a comment imports nothing.
    const code = stripComments(next).split('\n');
    const left = next.split('\n').filter((_line, index) => {
      const line = code[index] ?? '';
      const guards = [...line.matchAll(SPECIFIER)].flatMap((match) => guardsIn(file, match[1]!));
      for (const guard of guards) referenced.set(guard, [...(referenced.get(guard) ?? []), file]);
      return guards.length > 0 || /#region patchstack|from ["'][^"']*patchstack\.next["']/.test(line);
    });
    if (left.length > 0) result.manual.push(`${file}: still uses the guard; remove these lines and the calls they import: ${left.map((line) => line.trim()).join(' | ')}`);
    // A tunnel to the guard in another layout than the one `protect` writes now (an earlier release's, or
    // reformatted) sends browser requests to a route that is gone.
    if (/x-ps-target|\/_patchstack\/guard/.test(code.join('\n'))) {
      result.manual.push(`${file}: still sends requests through the guard's \`/_patchstack/guard\` route, which is removed; take that tunnel out by hand`);
    }
  }

  // What the app's own TypeScript files import, comments aside, once the wiring is out.
  const specifiersOf = (file: string): string[] => {
    try {
      return stripComments(read(join(cwd, file))).split('\n').flatMap((line) => [...line.matchAll(SPECIFIER)].map((match) => match[1]!));
    } catch {
      return [];
    }
  };
  const ownFiles = (): string[] => files.filter((file) => SOURCE.test(file) && existsSync(join(cwd, file))
    && !/(^|\/)patchstack(?:\/|\.next\.)/.test(file) && ![...guardFiles].includes(file));
  // The files that still import the Next.js helper `helper`. One through a path alias is matched by its end.
  const nextImporters = (helper: string): string[] => ownFiles().filter((file) => specifiersOf(file).some((specifier) => {
    if (!/(?:^|\/)patchstack\.next(?:\.[cm]?[jt]s)?$/.test(specifier)) return false;
    if (!specifier.startsWith('.')) return true;
    return bare(relative(cwd, resolve(cwd, dirname(file), specifier)).split(sep).join('/')) === bare(helper);
  }));
  // The app's TypeScript files that import JSON, which needs `resolveJsonModule`.
  const jsonImporters = (): string[] => ownFiles().filter((file) => /\.[cm]?tsx?$/.test(file)
    && specifiersOf(file).some((specifier) => /\.json$/.test(specifier)));

  // The files protect wrote.
  const keptDirs = new Set<string>();
  const guardDirs = new Set<string>();
  for (const guard of guardFiles) {
    const templates = GUARD_TEMPLATES[basename(guard)]!;
    // A file the wiring did not come out of still imports the guard: it stays until that line goes.
    const importers = referenced.get(guard);
    if (importers) {
      keptDirs.add(dirname(guard));
      result.manual.push(`${guard}: left in place while ${[...new Set(importers)].join(', ')} still import${importers.length === 1 ? 's' : ''} it; delete it after them`);
    } else if (unchangedTemplate(cwd, guard, templates)) {
      rmSync(join(cwd, guard));
      result.removed.push(guard);
      guardDirs.add(dirname(guard));
    } else {
      keptDirs.add(dirname(guard));
      result.manual.push(`${guard}: edited since protect wrote it, so it was left in place; delete it once nothing imports it`);
    }
  }
  const tsconfig = join(cwd, 'tsconfig.json');
  // The rules files' digests as `protect` and `setup` last wrote them.
  let recorded: Record<string, string> = {};
  const rulesRecord = existsSync(join(cwd, RULES_RECORD));
  try {
    if (rulesRecord) recorded = readRulesRecord(cwd);
  } catch {
    result.manual.push(`${RULES_RECORD} could not be read, so the rules files it names were checked against the ones protect ships`);
  }
  for (const dir of dirs) {
    const record = join(cwd, dir, EDITS_FILE);
    // An edited guard kept here still imports its rules, which needs the option it turned on.
    if (existsSync(record) && !keptDirs.has(dir)) {
      try {
        const edits = readEdits(record);
        // Take an inserted option back out where tsconfig.json still holds it once; say so where it does not.
        const takeOut = (edit: { inserted: string; at: number }, option: string, why: string) => {
          const text = existsSync(tsconfig) ? read(tsconfig) : null;
          const at = text === null ? -1 : text.slice(edit.at, edit.at + edit.inserted.length) === edit.inserted ? edit.at : text.indexOf(edit.inserted);
          if (text !== null && at !== -1 && text.indexOf(edit.inserted, at + 1) === -1) {
            writeProjectFileSync(cwd, tsconfig, text.slice(0, at) + text.slice(at + edit.inserted.length), { encoding: 'utf8' });
            if (!result.changed.includes('tsconfig.json')) result.changed.push('tsconfig.json');
          } else if (text !== null) {
            result.manual.push(`tsconfig.json: protect turned on "${option}"; take it out if nothing else ${why}`);
          }
        };
        // The guard.ts import that needed it is gone with the guard.
        if (edits.tsconfigTsImports) takeOut(edits.tsconfigTsImports, edits.tsconfigTsImports.option, 'imports a .ts file by its extension');
        const edit = edits.tsconfig;
        const json = edit ? jsonImporters() : [];
        if (edit && json.length > 0) {
          result.manual.push(`tsconfig.json: protect turned on "resolveJsonModule", which ${json.join(', ')} now ${json.length === 1 ? 'uses' : 'use'} to import JSON, so it was left on; take it out if nothing needs it`);
        } else if (edit) {
          takeOut(edit, 'resolveJsonModule', 'imports JSON');
        }
        if (edits.config && !takeBack(cwd, edits.config.file, edits.config, result)) {
          result.manual.push(`${edits.config.file}: protect added \`${edits.config.inserted.trim()}\`; take it out if nothing else needs it`);
        }
      } catch {
        result.manual.push(`${dir}/${EDITS_FILE} could not be read; check tsconfig.json for the options protect turned on ("resolveJsonModule", and "allowImportingTsExtensions" or "rewriteRelativeImportExtensions")`);
      }
      rmSync(record);
      result.removed.push(`${dir}/${EDITS_FILE}`);
    }
    const rules = join(cwd, dir, 'rules.json');
    if (guardDirs.has(dir) && !keptDirs.has(dir) && existsSync(rules)) removeRulesFile(cwd, `${dir}/rules.json`, recorded, result);
    removeEmptyDir(join(cwd, dir));
  }
  for (const file of files) {
    const full = join(cwd, file);
    if (!existsSync(full)) continue;
    if (/(^|\/)patchstack\.next\.[jt]s$/.test(file)) {
      const importers = nextImporters(file);
      if (importers.length > 0) {
        result.manual.push(`${file}: left in place while ${importers.join(', ')} still import${importers.length === 1 ? 's' : ''} it; delete it after them`);
      } else if (unchangedNextGuard(cwd, file, ts)) {
        rmSync(full);
        result.removed.push(file);
      } else result.manual.push(`${file}: edited since protect wrote it, so it was left in place; delete it once nothing imports it`);
    }
  }
  for (const file of files) {
    const full = join(cwd, file);
    if (basename(file) !== 'patchstack.rules.json' || !existsSync(full)) continue;
    if (files.some((other) => SOURCE.test(other) && existsSync(join(cwd, other)) && read(join(cwd, other)).includes('patchstack.rules.json'))) continue;
    removeRulesFile(cwd, file, recorded, result);
    if (basename(dirname(file)) === 'patchstack') removeEmptyDir(join(cwd, dirname(file)));
  }
  // The record goes with the last rules file it names; the entries of the files kept stay. While guard files
  // are left for a person, it says the guard was removed, so no build puts it back.
  if (rulesRecord) {
    const kept = Object.fromEntries(Object.entries(recorded).filter(([rel]) => existsSync(join(cwd, rel))));
    if (Object.keys(kept).length === 0 && guardFilesIn(cwd).length === 0) {
      rmSync(join(cwd, RULES_RECORD), { force: true });
      result.removed.push(RULES_RECORD);
    } else writeRulesRecord(cwd, kept, 'removed');
  } else if (guardFilesIn(cwd).length > 0) recordGuard(cwd, 'removed');
  // A workspace package has a record of its own.
  for (const file of files) {
    if (basename(file) !== RULES_RECORD || file === RULES_RECORD) continue;
    const dir = join(cwd, dirname(file));
    let rules: string[] = [];
    try { rules = Object.keys(readRulesRecord(dir)); } catch { /* nothing it names is known */ }
    if (guardFilesIn(dir).length > 0 || rules.some((rel) => existsSync(join(dir, rel)))) recordGuard(dir, 'removed');
    else {
      rmSync(join(cwd, file), { force: true });
      result.removed.push(file);
    }
  }

  // A compiled copy of a guard that is gone, left in build output by a build that does not clean it.
  for (const out of outputDirs(cwd)) {
    for (const dir of new Set([...dirs, ...dirs.map((dir) => dir.replace(/^src\//, '')), 'patchstack'])) {
      if (keptDirs.has(dir) || existsSync(join(cwd, dir))) continue;
      const compiled = join(cwd, out, dir);
      if (!lstatSafe(compiled) || !compiledGuardOnly(compiled)) continue;
      rmSync(compiled, { recursive: true, force: true });
      result.removed.push(`${out}/${dir}`);
    }
  }
  // A Worker's wrangler `main`, which protect pointed at TanStack Start's server entry.
  const worker = unwireWorkerMain(cwd, ownTanstackEntry);
  if (worker.changed) result.changed.push(worker.changed);
  if (worker.manual) result.manual.push(worker.manual);
  const cache = join(cwd, 'node_modules', '.cache', 'patchstack-probes');
  if (lstatSafe(cache)) {
    rmSync(cache, { recursive: true, force: true });
    result.removed.push('node_modules/.cache/patchstack-probes');
  }
  return result;
}

function lstatSafe(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}
