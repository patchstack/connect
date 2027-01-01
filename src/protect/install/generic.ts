// Generic fallback for stacks no built-in adapter matches. Rather than silently skip, we scaffold
// a framework-agnostic guard, print a wiring plan (with best-effort entry-point detection), and
// provide a `--check` verifier — so the builder's own agent can finish the wiring and confirm it,
// entirely through the CLI (no server, no hosted infra).

import { readFileSync, existsSync, readdirSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { bakeSiteUuid, hasDependency, read, templatesDir } from './util.js';
import type { WireOptions, VerifyResult } from './types.js';
import type { GuardModuleQuery } from './source-scope.js';
import { copyProjectFileSync, ensureProjectDirectorySync } from '../../safe-file.js';
import { matchesGuardTemplate, usesConnect } from './template-match.js';
import { reachesGuard, type Reach } from './guard-reach.js';
import { sourceCompiler } from './syntax.js';
import { WORKER_WRAPPER, workerEntries, workerEntry } from './worker-entry.js';
import { CF_CONFIG } from './wrangler-build.js';
import { installTemplate } from './template-upgrade.js';
import { allowJsonImports, allowTsImports, jsonImportStyle, nodeLoadsRules, tsProject } from './json-imports.js';
import { nodeRunsTypeScript } from './node-typescript.js';
import { outputDirs, recordTsconfigEdit, recordTsImportsEdit } from './remove.js';
import { recordRulesFile } from './rules-record.js';
import { noRequestEntry } from '../../architecture.js';
import {
  stripComments,
  maskStringContents,
  moduleKindOf,
  resolvesToGuardModule,
  GUARD_FILENAMES,
} from './source-scope.js';

/** Does this package's `type` make an extensionless `.js` file an ES module? */
function packageIsEsm(cwd: string): boolean {
  try {
    return (JSON.parse(read(join(cwd, 'package.json'))) as { type?: unknown }).type === 'module';
  } catch {
    return false;
  }
}

export function genericDir(cwd: string): string {
  // Where an earlier run put it, it stays.
  if (existsSync(join(cwd, 'src', 'patchstack'))) return 'src/patchstack';
  if (existsSync(join(cwd, 'patchstack'))) return 'patchstack';
  // A Vite app with its server beside it: src/ is the browser's source, so the guard goes with the server.
  if (existsSync(join(cwd, 'server')) && ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].some((ext) => existsSync(join(cwd, `vite.config.${ext}`)))) {
    return 'server/patchstack';
  }
  return existsSync(join(cwd, 'src')) ? 'src/patchstack' : 'patchstack';
}

/**
 * Which guard file this project can actually load, and how to name it.
 *
 * The scaffold used to be `guard.ts` for everybody. A plain CommonJS project got a TypeScript file it
 * cannot require and a printed plan telling it to import from `<dir>/guard` — two specifiers that both
 * fail, and a check that called the second one wired. So the format follows the project:
 *
 * - a `tsconfig.json` means a compiler or bundler is in the picture, so the TypeScript guard is loadable and
 *   the bare specifier is the right thing to write;
 * - `"type": "module"` means Node ESM, which resolves no extensions, so the guard is `.js` and the specifier
 *   has to say so;
 * - anything else is CommonJS, where `require()` never guesses `.cjs`, so the guard is `.cjs` and the
 *   specifier has to say so.
 */
/**
 * Does a compiler or bundler read this project's sources?
 *
 * A `tsconfig.json` says so outright. So does a `.ts` entry without one — plenty of projects rely on a
 * framework's own config — and either way nothing but a compiler can load the TypeScript guard.
 */
function hasTypeScript(cwd: string): boolean {
  return existsSync(join(cwd, 'tsconfig.json')) || candidateEntries(cwd).some((entry) => /\.tsx?$/.test(entry));
}

export interface GenericGuardTarget {
  template: string;
  file: string;
  /** What to write in an import, relative to the guard's directory. */
  specifier: string;
}

/**
 * A Deno project (a `deno.json` or `deno.jsonc`). Deno runs TypeScript, but imports a JSON file only with an
 * import attribute, which the TypeScript guard's `import ... from "./rules.json"` lacks; it loads the ES
 * module guard, which reads its rules through `node:fs`, and resolves only a specifier with its extension.
 */
export function denoProject(cwd: string): boolean {
  return existsSync(join(cwd, 'deno.json')) || existsSync(join(cwd, 'deno.jsonc'));
}

export function genericGuardTarget(cwd: string): GenericGuardTarget {
  if (denoProject(cwd)) {
    return { template: 'generic-guard.js', file: 'guard.js', specifier: 'guard.js' };
  }
  if (hasTypeScript(cwd)) {
    // Node resolves an ES module import only with its extension; `.js` is the one TypeScript maps to `.ts`,
    // and `.ts` the one Node loads where it runs the TypeScript itself.
    const specifier = nodeRunsTypeScript(cwd) ? 'guard.ts' : packageIsEsm(cwd) ? 'guard.js' : 'guard';
    return { template: 'generic-guard.ts', file: 'guard.ts', specifier };
  }
  if (packageIsEsm(cwd)) {
    return { template: 'generic-guard.js', file: 'guard.js', specifier: 'guard.js' };
  }

  return { template: 'generic-guard.cjs', file: 'guard.cjs', specifier: 'guard.cjs' };
}

/**
 * Generic-scaffold files present in a project, project-relative.
 *
 * Only ever asked of a project that turns out to have no request path, where these are the residue of an
 * earlier run made before that was established. Naming them is the whole job — nothing here deletes: a
 * file the user may since have edited, imported or committed is theirs, and a setup step that quietly
 * removed one would be the same overreach as scaffolding it was.
 */
export function genericScaffoldFiles(cwd: string): string[] {
  const dir = genericDir(cwd);
  const candidates = ['guard.ts', 'guard.js', 'guard.cjs', 'rules.json'];

  return candidates
    .map((file) => `${dir}/${file}`)
    .filter((relative) => existsSync(join(cwd, relative)));
}

export function scaffoldGeneric(
  cwd: string,
  opts: WireOptions,
  guardTemplate?: string,
  guardFile?: string,
  /** The server entry the guard is wired into, where there is one. */
  entryRel?: string,
): { changed: string[]; dir: string } {
  // The register-based adapters name the file themselves, from the entry they are patching. With no entry
  // to read — which is why the generic scaffold exists — the project's own configuration decides.
  const target = genericGuardTarget(cwd);
  guardTemplate ??= target.template;
  guardFile ??= target.file;
  const templates = templatesDir();
  const dir = genericDir(cwd);
  const dst = join(cwd, dir);
  ensureProjectDirectorySync(cwd, dst);
  const guardRel = `${dir}/${guardFile}`;
  const changed: string[] = [];
  const project = guardFile.endsWith('.ts') ? tsProject(cwd) : null;
  if (installTemplate(cwd, guardRel, guardTemplate, jsonImportStyle(cwd, project, entryRel))) changed.push(guardRel);
  if (!opts.demo && matchesGuardTemplate(cwd, guardRel, guardTemplate)) bakeSiteUuid(cwd, guardRel);
  const rulesDst = join(dst, 'rules.json');
  if (opts.demo || !existsSync(rulesDst)) {
    copyProjectFileSync(cwd, join(templates, opts.demo ? 'demo-rules.json' : 'rules.json'), rulesDst);
    recordRulesFile(cwd, rulesDst);
    changed.push(`${dir}/rules.json`);
  }
  if (guardFile.endsWith('.ts')) {
    const tsconfig = join(cwd, 'tsconfig.json');
    const current = () => (existsSync(tsconfig) ? read(tsconfig) : null);
    // Each option recorded on its own, so --remove can take out the one an app no longer needs.
    const beforeJson = current();
    const json = allowJsonImports(cwd, project);
    const afterJson = current();
    if (json.length > 0 && beforeJson !== null && afterJson !== null) recordTsconfigEdit(cwd, dir, beforeJson, afterJson);
    changed.push(...json);
    if (nodeRunsTypeScript(cwd, entryRel)) {
      const tsImports = allowTsImports(cwd, project);
      const afterTs = current();
      const option = afterTs?.includes('"rewriteRelativeImportExtensions"') && !afterJson?.includes('"rewriteRelativeImportExtensions"') ? 'rewriteRelativeImportExtensions' : 'allowImportingTsExtensions';
      if (tsImports.length > 0 && afterJson !== null && afterTs !== null) recordTsImportsEdit(cwd, dir, afterJson, afterTs, option);
      for (const file of tsImports) if (!changed.includes(file)) changed.push(file);
    }
  }
  return { changed, dir };
}

// Best-effort: likely server entry files + whether Express is a dependency.
function candidateEntries(cwd: string): string[] {
  const names = [
    'src/server.ts', 'src/server.js', 'src/index.ts', 'src/index.js', 'src/app.ts', 'src/app.js',
    'src/main.ts', 'server.ts', 'server.js', 'index.ts', 'index.js', 'app.ts', 'app.js', 'main.ts', 'main.js',
  ];
  const hits = names.filter((n) => existsSync(join(cwd, n)));
  try {
    const pkg = JSON.parse(read(join(cwd, 'package.json')));
    if (typeof pkg.main === 'string' && existsSync(join(cwd, pkg.main))) hits.push(pkg.main);
  } catch {
    /* ignore */
  }
  return [...new Set(hits)];
}

/** Said where nothing in the project takes HTTP requests (a queue worker, a script). */
const NO_REQUEST_ENTRY =
  'Could not locate a server entry, and no HTTP server was found: nothing here listens, serves or exports a request handler (a queue worker or a script, say). ' +
  'The request guard has no request to screen, so `protect --check` does not ask for it to be wired. ' +
  'Dormant probes still go into the dependencies; outside a request a probe rule reports and cannot block. ' +
  'If requests do reach this app, wire the guard where they enter, as above.';

export function wiringPlan(cwd: string, dir: string): string {
  const entries = candidateEntries(cwd);
  const express = hasDependency(cwd, 'express');
  const target = genericGuardTarget(cwd);
  const lines = [
    `no built-in adapter matched this stack — scaffolded a generic guard at ${dir}/${target.file} + ${dir}/rules.json.`,
    'Finish by wiring it into your server (pick the one that fits):',
    // The specifier is the one this project's loader resolves — a bare path is right for a compiler and
    // wrong for `require()`, which never guesses `.cjs`.
    `  • Web-Fetch entry:  export default { fetch: protectFetch(yourHandler) }   // import from "./${dir}/${target.specifier}"`,
    ...(denoProject(cwd)
      ? [
        `  • Deno.serve:       Deno.serve(protectFetch(yourHandler))                  // import from "./${dir}/${target.specifier}"`,
        '    Deno resolves the guard\'s "@patchstack/connect/protect" from deno.json or package.json: `deno add npm:@patchstack/connect` if neither lists it',
      ]
      : []),
    `  • Node / Connect:   app.use(patchstackMiddleware)                          // before any body parser`,
    `  • Koa:              app.use(bodyParser()); app.use(patchstackKoa);   // after the body parser, before the routes`,
    `  • Node http:        http.createServer((req, res) => patchstackHeadersMiddleware(req, res, () => handler(req, res)))`,
    '    (patchstackHeadersMiddleware leaves the body to the app: rule conditions on the request body do not apply there;',
    '    patchstackKoa screens the body the parser kept or parsed, not uploaded files, and not the response)',
    ...workerSteps(cwd, dir),
    '  Import the guard first in that file, above its other imports (only a line that loads .env stays above it).',
    ...nitroSteps(cwd, dir, target.specifier),
    ...directusSteps(cwd, dir, target.specifier),
    entries.length
      ? `Likely server ${entries.length === 1 ? 'entry' : 'entries'}: ${entries.join(', ')}${express ? '  (Express detected)' : ''}.`
      : noRequestEntry(cwd)
        ? NO_REQUEST_ENTRY
        : 'Could not locate a server entry — wire it wherever requests enter your app.',
    'Then confirm it is hooked up:  npx @patchstack/connect protect --check',
    ...workerEnvNote(cwd),
  ];
  return lines.join('\n');
}

/** A Cloudflare Worker whose entry `protect` leaves to a person, and what to write in it. */
function workerSteps(cwd: string, dir: string): string[] {
  const entry = workerEntry(cwd);
  return entry?.problem ? [`  • Cloudflare Worker: ${entry.problem}`, `                      (protectFetch is exported by ${dir}/guard)`] : [];
}

/**
 * A standalone Nitro server: none of the entries above exists in its source (Nitro builds the server), so
 * the guard goes in a server middleware, and dormant probes reach the bundled server through the Nitro
 * module. Nitro 3 (`nitro`) only: the middleware is written against its h3, where `event.req` is a Request.
 */
function nitroSteps(cwd: string, dir: string, specifier: string): string[] {
  if (hasDependency(cwd, 'nuxt')) return [];
  if (hasDependency(cwd, 'nitro')) {
    // The guard is in server/patchstack where the app has a server/ folder: the middleware sits beside it.
    const beside = dir.startsWith('server/');
    const from = beside ? `../${dir.slice('server/'.length)}/${specifier}` : `<the path from it to ${dir}/${specifier}>`;
    return [
      `  • Nitro:            ${beside ? 'server/middleware' : 'middleware/ in your Nitro serverDir'}/0.patchstack.ts, so it runs before the other middleware:`,
      `                      import { protectFetch } from "${from}";`,
      '                      import { defineMiddleware, toResponse } from "nitro/h3";',
      '                      export default defineMiddleware((event, next) => protectFetch(async () => toResponse(await next(), event))(event.req));',
      '                    and, for dormant probes in the server Nitro bundles, `modules: [patchstackProbesNitro()]` in nitro.config',
      '                    (import { patchstackProbesNitro } from "@patchstack/connect/probes"): the build script\'s `probes instrument` step does not reach it.',
    ];
  }
  if (hasDependency(cwd, 'nitropack')) {
    return ['  • Nitro 2 (nitropack): no step here is known to work for it; it is not covered by this guard yet.'];
  }
  return [];
}

/**
 * Directus: the server is the installed package, so the app has no entry to wire. A hook extension gets
 * Directus's Express app. On `middlewares.after` the guard runs after Directus's JSON parser and before its
 * routes, and screens the body that parser left; an earlier hook would read the stream itself, and the
 * parser behind it would then refuse every JSON body. The folder is not named `patchstack`, which `--check`
 * skips as the scaffold's own directory.
 */
function directusSteps(cwd: string, dir: string, specifier: string): string[] {
  if (!hasDependency(cwd, 'directus')) return [];
  return [
    '  • Directus:         a hook extension in extensions/ (or your EXTENSIONS_PATH), which runs after Directus parses the body and before its routes:',
    '                      extensions/patchstack-guard/package.json',
    '                        { "name": "directus-extension-patchstack-guard", "version": "1.0.0", "type": "module", "directus:extension": { "type": "hook", "path": "index.js", "source": "index.js", "host": "*" } }',
    '                      extensions/patchstack-guard/index.js',
    `                        import { patchstackMiddleware } from "../../${dir}/${specifier}";`,
    '                        export default ({ init }) => init("middlewares.after", ({ app }) => app.use(patchstackMiddleware));',
    '                    The `@patchstack/connect/register` preload alone screens no requests: it adds dormant probes, with PATCHSTACK_PROBES=1.',
  ];
}

/**
 * A Cloudflare Worker whose `process.env` stays empty, where the generic guard reads its settings: it would
 * fetch no rules and say nothing. A Worker fills `process.env` with `nodejs_compat` from the 2025-04-01
 * compatibility date on, or with the `nodejs_compat_populate_process_env` flag.
 */
export function workerEnvNote(cwd: string): string[] {
  const file = [CF_CONFIG, 'wrangler.toml', 'wrangler.json', 'wrangler.jsonc'].find((name) => existsSync(join(cwd, name)));
  if (!file) return [];
  let text: string;
  try {
    text = read(join(cwd, file));
  } catch {
    return [];
  }
  const flag = (name: string) => new RegExp(`["']${name}["']`).test(text);
  const date = /compatibility_?date["']?\s*[=:]\s*["'](\d{4}-\d{2}-\d{2})["']/i.exec(text)?.[1];
  const filled = !flag('nodejs_compat_do_not_populate_process_env')
    && (flag('nodejs_compat_populate_process_env') || ((flag('nodejs_compat') || flag('nodejs_compat_v2')) && date !== undefined && date >= '2025-04-01'));
  if (filled) return [];
  return [
    `Warning: this Worker's process.env stays empty under ${file} (it needs the nodejs_compat flag and a compatibility_date`,
    '  of 2025-04-01 or later, or the nodejs_compat_populate_process_env flag), and the guard reads its settings there:',
    '  without them it fetches no rules.',
  ];
}

/**
 * The exports of THIS scaffold that put the guard in the request path. One has to be imported, and used.
 *
 * Taken from `generic-guard.*`, which is the template this check verifies. Its third export is
 * `getProtection`, which builds the policy and screens nothing on its own — accepting any exported name
 * meant a file that imported and called that one verified as wired, with a policy built and no request
 * going through it.
 *
 * `screenResponse` is deliberately absent. The other guard templates export it; this one calls it on the
 * protection object inside `protectFetch`, so an app importing it from the scaffolded module fails at load
 * — which is worse than unwired, and it verified green.
 */
const GUARD_EXPORTS = ['protectFetch', 'patchstackMiddleware', 'patchstackHeadersMiddleware', 'patchstackKoa'] as const;

/**
 * Whether this file imports the guard module and uses what it imported.
 *
 * Three ways a file can carry the guard's name without running it, and all three had to be closed:
 * a comment, an import clause (where a name is followed by a comma, which a use test read as use), and a
 * string literal (which is just a place to put code-shaped text). So the question is asked about code:
 * comments removed, string CONTENTS blanked, and the declarations themselves excluded from the search for
 * a use. What is left is what executes.
 */
function importsAndUsesGuard(source: string, sourcePath: string, guardDir: string, packageIsModule: boolean, nodeTs = false, exports: readonly string[] = GUARD_EXPORTS): boolean {
  const code = stripComments(source);
  // Same length as `code`, so a match found here can be read back out of `code` — which is how the module
  // specifier is recovered after being blanked.
  const masked = maskStringContents(code);

  const declarations = guardImportDeclarations(code, masked, {
    fromFile: sourcePath,
    guardDir,
    // Node running the TypeScript itself resolves as it does for JavaScript: the file named, nothing guessed.
    kind: nodeTs && moduleKindOf(sourcePath, packageIsModule) === 'ts' ? 'esm' : moduleKindOf(sourcePath, packageIsModule),
    // The scaffold now matches the project's module format and the printed plan names the specifier that
    // format resolves, so there is nothing left to excuse: a specifier this file's loader would not find is
    // not a wired guard here either.
    strictExtensions: true,
  });
  if (declarations.length === 0) return false;

  const direct = new Set<string>();
  const namespaces = new Set<string>();
  for (const declaration of declarations) {
    const bound = boundNames(declaration.text, exports);
    for (const name of bound.direct) direct.add(name);
    for (const name of bound.namespaces) namespaces.add(name);
  }
  if (direct.size === 0 && namespaces.size === 0) return false;

  // The declarations are blanked before looking for a use, so the import clause cannot supply it.
  let body = masked;
  for (const declaration of declarations) {
    body = body.slice(0, declaration.start) + ' '.repeat(declaration.text.length) + body.slice(declaration.start + declaration.text.length);
  }

  // A use is a call or being passed somewhere — both put the guard in the request path, and neither is the
  // import line. A namespace binding has to reach one of the screening exports THROUGH it, because the
  // object itself says nothing about which member the app went on to use.
  const members = exports.map(escapeForRegExp).join('|');

  return (
    [...direct].some((name) => new RegExp(`\\b${escapeForRegExp(name)}\\s*[(),]`).test(body)) ||
    [...namespaces].some((name) =>
      new RegExp(`\\b${escapeForRegExp(name)}\\s*\\.\\s*(?:${members})\\s*[(),]`).test(body),
    )
  );
}

/** An import or require declaration of the guard module: its source text and where it starts. */
interface GuardDeclaration {
  text: string;
  start: number;
}

/**
 * The import or require statements that bring in the guard module.
 *
 * Found on the MASKED text, so a string holding an import statement is one opaque token rather than a
 * declaration. The specifier is then read out of the unmasked text at the same offsets and RESOLVED — a
 * substring test passed `./patchstack/guard-helper`, a sibling that can export a no-op `protectFetch` and
 * produce a green check with no guard involved.
 */
function guardImportDeclarations(code: string, masked: string, query: GuardModuleQuery): GuardDeclaration[] {
  const pattern = /import\s+[^;]*?from\s*(['"`])[^'"`]*\1|(?:const|let|var)\s+[^;=]+=\s*require\(\s*(['"`])[^'"`]*\2\s*\)/g;
  const found: GuardDeclaration[] = [];

  for (const match of masked.matchAll(pattern)) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const text = code.slice(start, start + match[0].length);
    const specifier = specifierOf(text);
    if (specifier !== null && resolvesToGuardModule(specifier, query)) found.push({ text, start });
  }

  return found;
}

/** The module string of a declaration, read from the unmasked text. */
function specifierOf(declaration: string): string | null {
  return /(['"`])([^'"`]*)\1/.exec(declaration)?.[2] ?? null;
}

/**
 * The LOCAL names a guard import declaration binds, split by how they can be used.
 *
 * `direct` are locals bound to one of the screening exports. Local, because that is the name the code below
 * has to call: an alias (`protectFetch as shield`) binds `shield`, and looking for the exported name would
 * refuse a correctly wired app. The EXPORTED name is what has to be a screening one — importing
 * `getProtection` under any local name still screens nothing.
 *
 * `namespaces` are whole-module bindings: `import * as g`, `import g from`, `const g = require(...)`. What
 * they bind says nothing about which member the app used, so the caller asks for a member call instead.
 */
function boundNames(declaration: string, exports: readonly string[]): { direct: string[]; namespaces: string[] } {
  const direct: string[] = [];
  const namespaces: string[] = [];
  const clause =
    /^import\s+([^]*?)\s+from\b/.exec(declaration)?.[1] ??
    /^(?:const|let|var)\s+([^]*?)=\s*require\b/.exec(declaration)?.[1] ??
    '';

  const braced = /\{([^}]*)\}/.exec(clause)?.[1];
  if (braced !== undefined) {
    for (const part of braced.split(',')) {
      const [exported, local] = splitBinding(part);
      if (!exports.includes(exported)) continue;
      if (/^[A-Za-z_$][\w$]*$/.test(local)) direct.push(local);
    }
  }

  const bare = clause.replace(/\{[^}]*\}/g, '').replace(/^\*\s*as\s*/, '').replace(/,/g, ' ').trim();
  for (const token of bare.split(/\s+/)) {
    if (/^[A-Za-z_$][\w$]*$/.test(token) && token !== 'as') namespaces.push(token);
  }

  return { direct, namespaces };
}

/** `name`, `name as local`, `name: local` — the exported name and the local one it binds. */
function splitBinding(part: string): [string, string] {
  const separator = part.includes(' as ') ? ' as ' : part.includes(':') ? ':' : null;
  if (separator === null) {
    const name = part.trim();

    return [name, name];
  }

  const [exported, ...rest] = part.split(separator);

  return [(exported ?? '').trim(), (rest.join(separator) ?? '').trim()];
}

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** The entry `protect` wrapped guards its default export alone. */
const managedWorker = (source: string): boolean => source.includes(`function ${WORKER_WRAPPER}`);

/** Whether the module at `entries`, or one of the app's it imports, uses the guard in `dir`. `visit` is given the code read. */
function entryReach(cwd: string, entries: string[], dir: string, visit?: (code: string) => void): Reach {
  const ts = sourceCompiler(cwd);
  if (!ts) return 'unknown';
  const packageIsModule = packageIsEsm(cwd);
  const nodeTs = nodeRunsTypeScript(cwd);
  try {
    return reachesGuard(cwd, ts, entries, (path, source, asDefault) => (asDefault || !managedWorker(source))
      && importsAndUsesGuard(source, path, join(cwd, dir), packageIsModule, nodeTs), visit);
  } catch {
    return 'unknown'; // an older compiler of the app's own, or a folder this cannot read
  }
}

/**
 * Whether the Worker entry `file` is guarded. Where an import could not be followed, a guard wired by hand
 * anywhere in the app counts; the wrapper of an entry the config no longer names does not.
 */
export function workerEntryGuarded(cwd: string, file: string): boolean {
  const dir = genericDir(cwd);
  const reach = entryReach(cwd, [file], dir);
  return reach === 'guarded' || (reach === 'unknown' && guardIsImported(cwd, join(cwd, dir, 'guard.ts'), undefined, (_path, source) => managedWorker(source)));
}

/**
 * The server file the app's start command names, where that serves requests and does not reach the guard.
 * A command that names no file or a build's output, a file that starts another, or an import that could not be
 * followed says nothing.
 */
function unguardedStart(cwd: string, dir: string): string[] {
  const text = (file: string): string => { try { return read(join(cwd, file)); } catch { return ''; } };
  let scripts: Record<string, unknown> = {};
  try { scripts = (JSON.parse(text('package.json')) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { /* no readable manifest */ }
  const { start } = scripts;
  if (typeof start !== 'string') return [];
  const commands = Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  // What a build writes holds the guard compiled or bundled, not as an import of the guard file.
  const outputs = [...outputDirs(cwd), ...commands.flatMap(([, command]) =>
    [...command.matchAll(/(?:^|\s)(?:--out-?(?:file|dir)|-o|-d)[=\s]+["']?(?:\.\/)?([\w./@-]+)/gi)].map((match) => match[1]!.replace(/\/$/, '')))];
  const built = (file: string): boolean => /(?:^|\/)(?:node_modules|dist|build|out|\.\w+)\//.test(file)
    || outputs.some((output) => file === output || file.startsWith(`${output}/`));
  const filesIn = (command: string): string[] => (command.match(/[\w./@-]+\.(?:[cm]?[jt]s|[jt]sx)\b/g) ?? [])
    .map((file) => file.replace(/^\.\//, ''))
    .filter((file) => !/^(?:\/|\.\.\/)/.test(file) && !built(file) && existsSync(join(cwd, file)));
  const files = [...new Set(filesIn(start))];
  if (files.length === 0) return [];
  // An image, a process file or a script such as `start:prod` may start another server than `start` does.
  const others = commands.filter(([name]) => /^(?:start[:-]|serve$)/.test(name)).map(([, command]) => command);
  const deployed = filesIn([text('Dockerfile'), text('Procfile'), ...others].join('\n'));
  let serves = false;
  const reach = entryReach(cwd, [...files, ...deployed], dir, (code) => { serves ||= /\.\s*listen\s*\(|\bserve\s*\(|\bcreateServer\s*\(/.test(maskStringContents(code)); });
  return reach === 'unguarded' && serves ? files : [];
}

export function genericVerify(cwd: string): VerifyResult {
  const dir = genericDir(cwd);
  const target = genericGuardTarget(cwd);
  // Whichever guard file is on disk, not the one this project would be given today: a project that gained a
  // `tsconfig.json` after setup ran still has the guard it was scaffolded.
  const present = GUARD_FILENAMES.find((name) => existsSync(join(cwd, dir, name)));
  const scaffolded = present !== undefined;
  const template = present?.endsWith('.ts') ? 'generic-guard.ts' : present?.endsWith('.cjs') ? 'generic-guard.cjs' : 'generic-guard.js';
  const helperVerified = !!present && matchesGuardTemplate(cwd, `${dir}/${present}`, template);
  // The files the deploy starts are what has to use the guard, where they are known.
  const entries = scaffolded ? workerEntries(cwd) : [];
  const somewhere = scaffolded && (entries.length > 0 || guardIsImported(cwd, join(cwd, dir, present)));
  const unguarded = entries.length > 0 ? entries.filter((file) => !workerEntryGuarded(cwd, file)) : somewhere ? unguardedStart(cwd, dir) : [];
  const imported = somewhere && unguarded.length === 0;
  const rulesLoad = present === 'guard.ts' ? nodeLoadsRules(cwd, `${dir}/${present}`) : null;
  const workerEnv = workerEnvNote(cwd);
  const workerProblem = imported ? null : workerEntry(cwd)?.problem;
  // Nothing takes HTTP requests (a queue worker): there is no request path to put the guard in.
  if (scaffolded && helperVerified && !imported && noRequestEntry(cwd)) {
    return {
      wired: true,
      verdict: 'no HTTP server to guard — nothing to wire',
      checks: [
        { label: 'generic guard scaffolded', ok: true },
        { label: 'guard helper implementation verified', ok: true },
        { label: 'no HTTP server found', ok: true, info: true, hint: 'nothing here listens, serves or exports a request handler, so the request guard has no request to screen; if requests do reach this app, wire the guard where they enter. Dormant probes still apply (see below); outside a request a probe rule reports and cannot block' },
      ],
    };
  }
  return {
    wired: scaffolded && helperVerified && imported && rulesLoad?.ok !== false,
    checks: [
      { label: 'generic guard scaffolded', ok: scaffolded, hint: 'run `patchstack-connect protect`' },
      { label: 'guard helper implementation verified', ok: helperVerified, ...(present && usesConnect(join(cwd, dir, present)) ? { repair: 'leave' as const } : {}), hint: 'preserved custom helpers require manual review of their exports and request/response screening' },
      ...(rulesLoad ? [rulesLoad] : []),
      {
        label: `guard imported and called in a server entry${unguarded.length > 0 ? ` (not in ${unguarded.join(', ')})` : ''}`,
        ok: imported,
        hint: workerProblem ? `${workerProblem} (protectFetch is exported by ${dir}/guard)` : `import { protectFetch } (or patchstackMiddleware, patchstackKoa for Koa, or patchstackHeadersMiddleware for plain node:http) from "./${dir}/${present ?? target.specifier}" and wire it into your request path — an import that is never called screens nothing`,
      },
      ...(workerEnv.length > 0
        ? [{ label: "the Worker's process.env carries the guard's settings", ok: false, optional: true, hint: workerEnv.map((line) => line.trim()).join(' ').replace(/^Warning: /, '') }]
        : []),
    ],
  };
}

/**
 * Directories whose contents are not the running application.
 *
 * A guard imported in a test or present in build output protects nothing at runtime, and finding it there
 * turned the check green. Mirrors the same skip list the app-instance search uses, for the same reason.
 */
const NON_RUNTIME_DIRS = new Set([
  'node_modules', 'patchstack', 'dist', 'build', 'out', 'coverage', '.next', '.output', '.svelte-kit',
  'test', 'tests', '__tests__', 'e2e', 'examples', 'fixtures', '__fixtures__', 'stories', '__mocks__',
]);

/**
 * Is one of the guard's exports actually imported and used somewhere in the app's own source?
 *
 * Three things a substring search could not tell apart, all of which reported the guard wired:
 *
 * - a commented-out line, or a note mentioning the path;
 * - the import present with the helper never called, so nothing wraps a request;
 * - the file living in test or build output rather than in the application.
 *
 * So this looks for an import of the guard module AND a use of what it imported, in a file that is part of
 * the running app. Still not a parser — it cannot prove the wrapped handler is the one the platform serves
 * — and the printed plan says which edit remains, rather than the check claiming more than it established.
 */
export function guardIsImported(cwd: string, guardPath: string, exported?: string, skip?: (file: string, source: string) => boolean): boolean {
  const guardDir = dirname(guardPath);
  const packageIsModule = packageIsEsm(cwd);
  const nodeTs = nodeRunsTypeScript(cwd);
  // From the project root: a server outside src/ (server/, api/) is the app's too.
  const root = cwd;
  let found = false;
  const walk = (d: string, depth: number): void => {
    if (found || depth > 8) return;
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries) {
      if (found) return;
      if (NON_RUNTIME_DIRS.has(name) || name.startsWith('.')) continue;
      const p = join(d, name);
      let st;
      try {
        st = lstatSync(p); // don't follow symlinks (avoids symlink-cycle recursion)
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p, depth + 1);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(name) && p !== guardPath) {
        try {
          const source = readFileSync(p, 'utf8');
          if (!skip?.(p, source) && importsAndUsesGuard(source, p, guardDir, packageIsModule, nodeTs, exported === undefined ? GUARD_EXPORTS : [exported])) found = true;
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(root, 0);
  return found;
}
