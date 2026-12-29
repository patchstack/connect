// `protect --remove`: takes out what `protect` put in the project, and only that.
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
import { EDITS_FILE, readEdits, rulesDigest, updateEdits } from './rules-record.js';
import { matchesGuardTemplate } from './template-match.js';
import { NEXT_PROXY_STUB, unwireNextSource } from './adapters/next-source.js';

export interface RemovalResult {
  /** Files edited back to what they were. */
  changed: string[];
  /** Files and directories deleted. */
  removed: string[];
  /** What a person has to do, one line each. */
  manual: string[];
}

/** Record the text `protect` inserted into tsconfig.json, beside the guard. */
export function recordTsconfigEdit(cwd: string, guardDir: string, before: string, after: string): void {
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  const inserted = after.slice(at, at + after.length - before.length);
  if (after.slice(0, at) + after.slice(at + inserted.length) !== before) return;
  updateEdits(cwd, join(cwd, guardDir), (edits) => ({ ...edits, tsconfig: { inserted, at } }));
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
  let out = source.replace(REGISTRATION, '').replace(REGION, '');
  const lines = out.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = IMPORT_LINE.exec(lines[i]!);
    if (!match || !isGuard(match[3]!)) continue;
    const names = (match[1] ?? match[2]!).split(',').map((name) => name.trim()).filter(Boolean);
    const rest = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n');
    if (names.some((name) => new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(rest))) continue;
    lines.splice(i, 1);
  }
  out = lines.join('\n');
  // React Router's root module: the export protect appends after the import it adds.
  out = out.replace(/\n\nexport const middleware = \[patchstackRootMiddleware\];\n$/, '');
  return out;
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

// How the comment of a rules file `protect` wrote or `setup` refreshed has begun, in this release and earlier ones.
const WRITTEN_RULES = /^(?:Bundled fallback rules\.|Starter fallback rules|Demo fallback rules|DEMO sample rules|DEMO SCAFFOLD|Patchstack rules for this site, refreshed from the project's workspace)/;

/** A rules file as `protect` wrote it or `setup` refreshed it: named by its comment, whatever rules it holds. */
function writtenRulesFile(path: string): boolean {
  try {
    const comment = (JSON.parse(read(path)) as { _comment?: unknown })._comment;
    return typeof comment === 'string' && WRITTEN_RULES.test(comment);
  } catch {
    return false;
  }
}

/**
 * Whether the rules file at `rel` can go: deleted only where its digest is the one recorded when `protect`
 * or `setup` last wrote it; otherwise the line to do by hand. A file in a `patchstack` directory without a
 * record (earlier releases kept none) could have been edited since, so it is kept. Elsewhere, where no
 * record is kept, the file's comment names it.
 */
function removeRulesFile(cwd: string, rel: string, recorded: Map<string, string>, result: RemovalResult): void {
  const full = join(cwd, rel);
  if (basename(dirname(rel)) !== 'patchstack') {
    if (writtenRulesFile(full)) {
      rmSync(full);
      result.removed.push(rel);
    } else result.manual.push(`${rel}: not as protect or setup wrote it, so it was left in place; delete it if nothing uses it`);
    return;
  }
  const digest = recorded.get(rel);
  if (digest !== undefined && rulesDigest(read(full)) === digest) {
    rmSync(full);
    result.removed.push(rel);
  } else if (digest !== undefined) {
    result.manual.push(`${rel}: edited since protect or setup wrote it, so it was left in place; delete it if nothing uses it`);
  } else {
    result.manual.push(`${rel}: there is no record of what protect or setup wrote to it (earlier releases kept none), so it was left in place; delete it if you have not edited it and nothing uses it`);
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

/** Take out of the project at `cwd` what `protect` put in. The dormant-probe wiring is `unwireProbes`'s. */
export function removeProtection(cwd: string): RemovalResult {
  const result: RemovalResult = { changed: [], removed: [], manual: [] };
  const ts = sourceCompiler(cwd);
  const { dirs, files } = walk(cwd);
  const guardFiles = new Set<string>();
  for (const dir of dirs) for (const name of Object.keys(GUARD_TEMPLATES)) {
    if (existsSync(join(cwd, dir, name))) guardFiles.add(`${dir}/${name}`);
  }
  const isGuardIn = (file: string) => (specifier: string): boolean => {
    if (!specifier.startsWith('.')) return false;
    const target = relative(cwd, resolve(cwd, dirname(file), specifier)).split(sep).join('/');
    const bare = target.replace(/\.(?:[cm]?[jt]s)$/, '');
    return [...guardFiles].some((guard) => guard.replace(/\.(?:[cm]?[jt]s)$/, '') === bare) || /(^|\/)patchstack\/guard(?:\.server)?$/.test(bare);
  };

  // The app's own files: the wiring comes out first, so the files it pointed at can go after.
  let referenced = false;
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
    const left = next.split('\n').filter((line) => {
      const guard = [...line.matchAll(SPECIFIER)].some((match) => isGuardIn(file)(match[1]!));
      if (guard) referenced = true;
      return guard || /#region patchstack|from ["'][^"']*patchstack\.next["']/.test(line);
    });
    if (left.length > 0) result.manual.push(`${file}: still uses the guard; remove these lines and the calls they import: ${left.map((line) => line.trim()).join(' | ')}`);
  }

  // The files protect wrote.
  const keptDirs = new Set<string>();
  const guardDirs = new Set<string>();
  for (const guard of guardFiles) {
    const templates = GUARD_TEMPLATES[basename(guard)]!;
    // A file the wiring did not come out of still imports the guard: it stays until that line goes.
    if (referenced) {
      keptDirs.add(dirname(guard));
      result.manual.push(`${guard}: left in place while the files above still import it; delete it after them`);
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
  // The rules files' digests, by path, read before their records go.
  const recorded = new Map<string, string>();
  for (const dir of dirs) {
    try {
      for (const [name, digest] of Object.entries(readEdits(join(cwd, dir, EDITS_FILE)).rules ?? {})) recorded.set(`${dir}/${name}`, digest);
    } catch {
      // An unreadable record names no file: the rules files there are kept.
    }
  }
  for (const dir of dirs) {
    const record = join(cwd, dir, EDITS_FILE);
    // An edited guard kept here still imports its rules, which needs the option it turned on.
    if (existsSync(record) && !keptDirs.has(dir)) {
      try {
        const edits = readEdits(record);
        const edit = edits.tsconfig;
        if (edit && existsSync(tsconfig)) {
          const text = read(tsconfig);
          const at = text.slice(edit.at, edit.at + edit.inserted.length) === edit.inserted ? edit.at : text.indexOf(edit.inserted);
          if (at !== -1 && text.indexOf(edit.inserted, at + 1) === -1) {
            writeProjectFileSync(cwd, tsconfig, text.slice(0, at) + text.slice(at + edit.inserted.length), { encoding: 'utf8' });
            result.changed.push('tsconfig.json');
          } else {
            result.manual.push('tsconfig.json: protect turned on "resolveJsonModule"; take it out if nothing else imports JSON');
          }
        }
      } catch {
        result.manual.push(`${dir}/${EDITS_FILE} could not be read; check tsconfig.json for the "resolveJsonModule" option protect turned on`);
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
      if (unchangedNextGuard(cwd, file, ts)) {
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
