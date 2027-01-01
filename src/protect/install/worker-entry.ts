// The entry of a Cloudflare Worker without a framework: the module wrangler's `main` names, and whether its
// default export can be passed through the guard. Read from source only; nothing of the app runs.

import { existsSync, statSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import type tsType from 'typescript';
import { readWorkerMain } from './adapters/tanstack.js';
import { guardInsertLine } from './guard-first.js';
import { soundSource } from './sound-source.js';
import { parsedSource, sourceCompiler, type Compiler } from './syntax.js';
import { sameCode } from './template-match.js';
import { read } from './util.js';
import { CF_CONFIG } from './wrangler-build.js';

/** In the order wrangler looks for them. */
const WRANGLER_CONFIGS = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml'];
const BUILD_OUTPUT = /(?:^|\/)(?:dist|build|out|\.[^/]+|_worker\.js)(?:\/|$)/;
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
export const WORKER_WRAPPER = 'patchstackWorker';

/** `file` is null where `problem` is about the config. `problem` null: the default export can be wrapped, or is. */
export interface WorkerEntry {
  config: string;
  file: string | null;
  problem: string | null;
}

const manualFetch = 'pass its fetch handler through the guard by hand: `export default { fetch: protectFetch((request, env, ctx) => worker.fetch(request, env, ctx)) }`, with its other handlers beside it';

/** The source files the Worker's config names that take requests, one or one per environment; none where it names only what a build writes. */
export function workerEntries(cwd: string): string[] {
  const named = configured(cwd);
  return named === null ? [] : named.files.filter((file) => {
    const entry = entryAt(cwd, named.ts, named.config, named.text, file);
    return entry !== null && !BUILD_OUTPUT.test(file) && existsSync(join(cwd, file));
  });
}

/** The Worker entry at `cwd`; null where wrangler's config names no `main`, or the entry takes no requests. */
export function workerEntry(cwd: string): WorkerEntry | null {
  const named = configured(cwd);
  if (named === null) return null;
  const { config, ts, text, files, problem } = named;
  if (problem !== null) return { config, file: null, problem };
  return files[0] === undefined ? null : entryAt(cwd, ts, config, text, files[0]);
}

/** Every entry the Worker's config names. `problem`: why `protect` does not wrap one of them itself. */
function configured(cwd: string): { config: string; ts: Compiler; text: string; files: string[]; problem: string | null } | null {
  const wrangler = WRANGLER_CONFIGS.find((name) => existsSync(join(cwd, name)));
  const cf = existsSync(join(cwd, CF_CONFIG));
  const config = cf ? CF_CONFIG : wrangler;
  const ts = config ? sourceCompiler(cwd) : null;
  if (!config || !ts) return null;
  const text = read(join(cwd, config));
  const found = (names: string[], problem: (files: string[]) => string | null) => {
    const files = [...new Set(names.map((file) => posix.normalize(file)))];
    return { config, ts, text, files, problem: problem(files) };
  };
  if (cf) {
    const { entries, plain } = cfEntries(cwd, ts, text);
    if (!plain) return found(entries, () => `the Worker's \`entrypoint\` in ${config} is not a plain string: in the file it names, ${manualFetch}`);
    if (entries.length === 0) return null;
    // `cf migrate` leaves the wrangler config, which `wrangler deploy` still reads.
    const old = wrangler ? read(join(cwd, wrangler)) : '';
    const top = wrangler ? readWorkerMain(cwd, wrangler, old)?.value : undefined;
    const before = [...(top !== undefined ? [top] : []), ...(wrangler ? environmentMains(ts, wrangler, old).map(({ value }) => value) : [])];
    return found([...entries, ...before], (files) => (files.length > 1 ? `${config}${before.length > 0 ? ` and ${wrangler}` : ''} name more than one entry (${files.join(', ')}): in each of those files, ${manualFetch}` : null));
  }
  const main = readWorkerMain(cwd, config, text)?.value ?? null;
  const others = environmentMains(ts, config, text).filter(({ value }) => main === null || posix.normalize(value) !== posix.normalize(main));
  return found([...(main === null ? [] : [main]), ...others.map(({ value }) => value)], () => (others.length > 0
    ? `${config} names more than one \`main\` (${[...(main === null ? [] : [main]), ...others.map(({ name, value }) => `${value} for ${name}`)].join(', ')}): in each of those files, ${manualFetch}`
    : null));
}

function entryAt(cwd: string, ts: Compiler, config: string, text: string, file: string): WorkerEntry | null {
  if (file.startsWith('../') || posix.isAbsolute(file) || !SOURCE.test(file)) return null;
  if (BUILD_OUTPUT.test(file) || !existsSync(join(cwd, file))) {
    return { config, file, problem: `the Worker entry in ${config} is ${file}, which a build writes: in the source that build reads, ${manualFetch}` };
  }
  if (/^[ \t]*(?:"no_bundle"|no_bundle)[ \t]*[:=][ \t]*true\b/m.test(text)) {
    return { config, file, problem: `${config} sets no_bundle, so ${file} runs as it is written and cannot import the guard: turn bundling on, then run protect again` };
  }
  const source = read(join(cwd, file));
  const tree = parsedSource(ts, file, source);
  if (!tree) return { config, file, problem: `${file} could not be parsed: fix it, then run protect again` };
  const exported = defaultExport(ts, tree);
  if (exported === null) {
    const reexport = tree.statements.find((node): node is tsType.ExportDeclaration => ts.isExportDeclaration(node) && (node.exportClause === undefined
      || (ts.isNamedExports(node.exportClause) && node.exportClause.elements.some((element) => element.name.text === 'default'))));
    if (reexport?.exportClause) {
      const from = reexport.moduleSpecifier && ts.isStringLiteral(reexport.moduleSpecifier) ? reexport.moduleSpecifier.text : null;
      return { config, file, problem: `${file} re-exports its default export: write ${from ? `\`import worker from "${from}"; export default worker;\`` : '`export default` with the value itself'} instead, then run protect again` };
    }
    if (tree.statements.some((node) => ts.isClassDeclaration(node) && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))) return { config, file, problem: classProblem(file) };
    if (/\baddEventListener\s*\(\s*["'`]fetch["'`]/.test(source)) {
      return { config, file, problem: `${file} uses the service-worker syntax: change its listener to \`event.respondWith(protectFetch(handler)(event.request))\`, or write the entry as \`export default { fetch }\` and run protect again` };
    }
    return null;
  }
  const kind = valueKind(cwd, ts, file, tree, inner(ts, tree, exported.expression), 0);
  if (kind === 'object') return { config, file, problem: null };
  if (kind === 'no-fetch') return null;
  return { config, file, problem: kind === 'class' ? classProblem(file) : `what the default export of ${file} is could not be read from the source: ${manualFetch}` };
}

const classProblem = (file: string): string =>
  `the default export of ${file} is a class, whose instances the platform makes: rename its \`fetch(request)\` to \`handle(request)\` and add \`fetch(request: Request) { return protectFetch((r: Request) => this.handle(r))(request); }\``;

/**
 * The `entrypoint` of each `worker` in Cloudflare's own config file: one, or one per mode. Not `plain` where one is
 * written as anything but a string (a module import, a variable); the file an import names is still listed.
 */
function cfEntries(cwd: string, ts: Compiler, text: string): { entries: string[]; plain: boolean } {
  const tree = parsedSource(ts, CF_CONFIG, text);
  if (!tree) return { entries: [], plain: false };
  const found: string[] = [];
  let plain = true;
  const named = (node: tsType.ObjectLiteralElementLike, name: string) => node.name !== undefined && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === name;
  const visit = (node: tsType.Node): void => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && named(node, 'worker')) {
      const value = ts.isPropertyAssignment(node) ? node.initializer : null;
      if (value === null || !ts.isObjectLiteralExpression(value) || value.properties.some(ts.isSpreadAssignment)) plain = false;
      else {
        const entry = value.properties.find((property) => named(property, 'entrypoint'));
        if (entry && ts.isPropertyAssignment(entry) && ts.isStringLiteralLike(entry.initializer)) found.push(entry.initializer.text);
        else if (entry) {
          plain = false;
          const value = ts.isPropertyAssignment(entry) ? entry.initializer : entry.name;
          const from = value && ts.isIdentifier(value) ? importOf(ts, tree, value.text)?.from : undefined;
          const file = from !== undefined && /^\.{1,2}\//.test(from) ? resolveSource(cwd, posix.normalize(from)) : null;
          if (file !== null) found.push(file);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { entries: found, plain };
}

/** Each environment's own `main`. */
function environmentMains(ts: Compiler, file: string, text: string): Array<{ name: string; value: string }> {
  if (!file.endsWith('.toml')) {
    const config = ts.parseConfigFileTextToJson(file, text).config as { env?: Record<string, { main?: unknown } | null> } | undefined;
    return Object.entries(config?.env ?? {}).flatMap(([name, env]) => (typeof env?.main === 'string' ? [{ name: `env.${name}`, value: env.main }] : []));
  }
  let table = '';
  const found: Array<{ name: string; value: string }> = [];
  for (const line of text.split('\n')) {
    table = /^\s*\[+\s*([^\]]+?)\s*\]/.exec(line)?.[1] ?? table;
    const value = /^\s*main\s*=\s*["']([^"']*)["']/.exec(line)?.[1];
    if (value !== undefined && /^env\.[^.]+$/.test(table)) found.push({ name: table, value });
  }
  return found;
}

function defaultExport(ts: Compiler, tree: tsType.SourceFile): tsType.ExportAssignment | null {
  const exports = tree.statements.filter(ts.isExportAssignment);
  return exports.length === 1 && !exports[0]!.isExportEquals ? exports[0]! : null;
}

/** What is passed to the wrapper, where the export is wrapped already. */
function inner(ts: Compiler, tree: tsType.SourceFile, expression: tsType.Expression): tsType.Expression {
  return ts.isCallExpression(expression) && expression.expression.getText(tree) === WORKER_WRAPPER && expression.arguments.length === 1 ? expression.arguments[0]! : expression;
}

/** Functions that return an app with a `fetch` of its own, by the package they come from. */
const APP_FACTORIES = new Set(['itty-router', 'hono/factory', 'hono/quick', 'hono/tiny']);

type ValueKind = 'object' | 'no-fetch' | 'class' | 'unknown';

/** What `expression` is: an object with a `fetch` (a literal or an instance), a class, or not known. */
function valueKind(cwd: string, ts: Compiler, file: string, tree: tsType.SourceFile, expression: tsType.Expression, depth: number): ValueKind {
  if (depth > 6) return 'unknown';
  const again = (next: tsType.Expression): ValueKind => valueKind(cwd, ts, file, tree, next, depth + 1);
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isNonNullExpression(expression)) return again(expression.expression);
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.some((property) => ts.isSpreadAssignment(property) || ((ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === 'fetch')) ? 'object' : 'no-fetch';
  }
  if (ts.isNewExpression(expression)) return 'object';
  if (ts.isClassExpression(expression)) return 'class';
  if (ts.isCallExpression(expression)) {
    // `new Hono().get(...)` and `app.route(...)`: what a chain on an app returns is the app.
    let root: tsType.Expression = expression.expression;
    const direct = ts.isIdentifier(root);
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = root.expression;
    if (ts.isIdentifier(root) && importOf(ts, tree, root.text)?.from !== undefined && APP_FACTORIES.has(importOf(ts, tree, root.text)!.from)) return 'object';
    if (!direct && again(root) === 'object') return 'object';
    // `withSentry(options, handler)`: a wrapper gives back the kind of thing it is given.
    const last = expression.arguments.at(-1);
    return last !== undefined && importOf(ts, tree, ts.isIdentifier(root) ? root.text : '') !== null ? handed(again(last)) : 'unknown';
  }
  return ts.isIdentifier(expression) ? named(cwd, ts, file, tree, expression.text, depth + 1) : 'unknown';
}

const handed = (kind: ValueKind): ValueKind => (kind === 'no-fetch' ? 'unknown' : kind);

function named(cwd: string, ts: Compiler, file: string, tree: tsType.SourceFile, name: string, depth: number): ValueKind {
  for (const node of tree.statements) {
    if (ts.isClassDeclaration(node) && node.name?.text === name) return 'class';
    if (!ts.isVariableStatement(node)) continue;
    const declared = node.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === name);
    if (declared) return declared.initializer ? valueKind(cwd, ts, file, tree, declared.initializer, depth) : 'unknown';
  }
  const found = importOf(ts, tree, name);
  if (found === null || !/^\.{1,2}\//.test(found.from)) return 'unknown';
  const target = resolveSource(cwd, posix.join(posix.dirname(file), found.from));
  const other = target === null ? null : parsedSource(ts, target, read(join(cwd, target)));
  if (target === null || other === null) return 'unknown';
  if (found.name === 'default') {
    const exported = defaultExport(ts, other);
    if (exported) return valueKind(cwd, ts, target, other, exported.expression, depth);
    return other.statements.some((node) => ts.isClassDeclaration(node) && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) ? 'class' : 'unknown';
  }
  for (const node of other.statements) {
    if (!ts.isExportDeclaration(node) || node.moduleSpecifier || !node.exportClause || !ts.isNamedExports(node.exportClause)) continue;
    const element = node.exportClause.elements.find((e) => e.name.text === found.name);
    if (element) return named(cwd, ts, target, other, (element.propertyName ?? element.name).text, depth);
  }
  return named(cwd, ts, target, other, found.name, depth);
}

/** The module an imported name comes from, and its name there. */
function importOf(ts: Compiler, tree: tsType.SourceFile, name: string): { from: string; name: string } | null {
  for (const node of tree.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !node.importClause || node.importClause.isTypeOnly) continue;
    const from = node.moduleSpecifier.text;
    if (node.importClause.name?.text === name) return { from, name: 'default' };
    const bindings = node.importClause.namedBindings;
    const element = bindings && ts.isNamedImports(bindings) ? bindings.elements.find((e) => e.name.text === name) : undefined;
    if (element) return { from, name: (element.propertyName ?? element.name).text };
  }
  return null;
}

function resolveSource(cwd: string, path: string): string | null {
  const stem = path.replace(/\.([cm]?)js$/, '.$1');
  const extensions = ['ts', 'tsx', 'js', 'jsx', 'mts', 'mjs'];
  return [path, ...(stem !== path ? [`${stem}ts`, `${stem}tsx`] : []), ...extensions.map((ext) => `${path}.${ext}`), ...extensions.map((ext) => `${path}/index.${ext}`)]
    .find((file) => SOURCE.test(file) && existsSync(join(cwd, file)) && statSync(join(cwd, file)).isFile()) ?? null;
}

const START = '// #region patchstack (managed by patchstack-connect protect — do not edit)';
const END = '// #endregion patchstack';

/**
 * The wrapper the default export is passed through: the same object, prototype and all, with `fetch` guarded.
 * Each handler runs with the app's own object as `this`, which a class instance with private fields needs.
 */
function wrapperSource(typed: boolean): string {
  return [
    `function ${WORKER_WRAPPER}${typed ? '<W extends object>(worker: W): W' : '(worker)'} {`,
    `  const own${typed ? ': PropertyDescriptorMap' : ''} = Object.getOwnPropertyDescriptors(worker);`,
    '  for (const name of ["fetch", "scheduled", "queue", "email", "tail", "tailStream", "trace", "connect", "test"]) {',
    `    const handler = name in worker ? ${typed ? '(worker as Record<string, unknown>)' : 'worker'}[name] : undefined;`,
    '    if (typeof handler !== "function") continue;',
    '    const bound = handler.bind(worker);',
    '    own[name] = { value: name === "fetch" ? protectFetch(bound) : bound, enumerable: true };',
    '  }',
    '  return Object.create(Object.getPrototypeOf(worker), own);',
    '}',
  ].join('\n');
}

const isTyped = (file: string): boolean => /\.[cm]?tsx?$/.test(file);

/** The entry with its default export passed through the guard at `guard` (no extension); null where it cannot be. */
export function wrapWorker(ts: Compiler, file: string, source: string, specifier: string): string | null {
  const tree = parsedSource(ts, file, source);
  const exported = tree ? defaultExport(ts, tree) : null;
  if (!tree || !exported || /\b(?:protectFetch|patchstackWorker)\b/.test(source)) return null;
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const { expression } = exported;
  const lineStart = (line: number): number => tree.getPositionOfLineAndCharacter(line, 0);
  const lineOf = (position: number): number => tree.getLineAndCharacterOfPosition(position).line;
  const first = guardInsertLine(ts, tree);
  const lastImport = tree.statements.filter((node) => ts.isImportDeclaration(node) && node.end <= exported.getStart(tree)).at(-1);
  const call = lineOf(exported.getStart(tree));
  const below = lastImport ? Math.max(first, lineOf(lastImport.end) + 1) : first;
  // An import on the export's own line: a function works as well above it.
  const after = below > call ? first : below;
  if (first > call) return null;
  const block = [START, wrapperSource(isTyped(file)), END, ''].join('\n').replace(/\n/g, eol);
  const out = source.slice(0, lineStart(first)) + `import { protectFetch } from "${specifier}";${eol}`
    + source.slice(lineStart(first), lineStart(after)) + block
    + source.slice(lineStart(after), expression.getStart(tree)) + `${WORKER_WRAPPER}(${expression.getText(tree)})` + source.slice(expression.end);
  return soundSource(ts, file, out, source) && unwrapWorker(ts, file, out) === source ? out : null;
}

/** The entry without what `wrapWorker` added, whatever of it is there; null where taking it out leaves some. */
export function unwrapWorker(ts: Compiler, file: string, source: string): string | null {
  const tree = parsedSource(ts, file, source);
  if (!tree) return null;
  const cuts: Array<{ start: number; end: number; text: string }> = [];
  const wholeLines = (start: number, end: number) => cuts.push({ start, end: end + (/^[ \t]*(?:\r?\n|$)/.exec(source.slice(end))?.[0].length ?? 0), text: '' });
  const exported = defaultExport(ts, tree);
  if (exported) {
    const value = inner(ts, tree, exported.expression);
    if (value !== exported.expression) cuts.push({ start: exported.expression.getStart(tree), end: exported.expression.end, text: value.getText(tree) });
  }
  for (const node of tree.statements) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === WORKER_WRAPPER) {
      const before = source.lastIndexOf(START, node.getStart(tree));
      const end = source.indexOf(END, node.end);
      const marked = before !== -1 && end !== -1 && source.slice(before + START.length, node.getStart(tree)).trim() === '' && source.slice(node.end, end).trim() === '';
      wholeLines(marked ? before : node.getStart(tree), marked ? end + END.length : node.end);
    }
    if (isGuardImport(ts, node)) wholeLines(node.getStart(tree), node.end);
  }
  let out = source;
  for (const cut of cuts.sort((a, b) => b.start - a.start)) out = out.slice(0, cut.start) + cut.text + out.slice(cut.end);
  return parsedSource(ts, file, out) && !/\b(?:protectFetch|patchstackWorker)\b/.test(out) ? out : null;
}

/** `import { protectFetch } from ".../patchstack/guard"`, and nothing else in it. */
function isGuardImport(ts: Compiler, node: tsType.Statement): boolean {
  if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !/(?:^|\/)patchstack\/guard(?:\.[cm]?[jt]s)?$/.test(node.moduleSpecifier.text)) return false;
  const names = node.importClause?.namedBindings;
  return !node.importClause?.name && !!names && ts.isNamedImports(names) && names.elements.length === 1 && names.elements[0]!.getText() === 'protectFetch';
}

/**
 * Whether the default export goes through the wrapper as `protect` writes it, however the file is formatted,
 * with the guard in `dir` behind it: an entry moved to another folder keeps an import that does not find it.
 */
export function workerWrapped(ts: Compiler, file: string, source: string, dir: string): boolean {
  const tree = soundSource(ts, file, source);
  const exported = tree ? defaultExport(ts, tree) : null;
  if (!tree || !exported || inner(ts, tree, exported.expression) === exported.expression) return false;
  const wrapper = tree.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === WORKER_WRAPPER);
  return !!wrapper && tree.statements.some((node) => isGuardImport(ts, node)
    && posix.join(posix.dirname(file), (node as tsType.ImportDeclaration & { moduleSpecifier: tsType.StringLiteral }).moduleSpecifier.text).replace(/\.[cm]?[jt]s$/, '') === `${dir}/guard`) && sameCode(ts, file, wrapper.getText(tree), wrapperSource(isTyped(file)));
}

/** What `file` imports the guard in `dir` as. Bundlers find it without an extension; TypeScript's Node resolution wants one. */
export function workerGuardSpecifier(cwd: string, file: string, dir: string): string {
  const path = relative(dirname(file), `${dir}/guard`).split('\\').join('/');
  const tsconfig = join(cwd, 'tsconfig.json');
  const node = isTyped(file) && existsSync(tsconfig) && /"module(?:Resolution)?"\s*:\s*"node(?:16|18|20|next)"/i.test(read(tsconfig));
  return `${path.startsWith('.') ? path : `./${path}`}${node ? '.js' : ''}`;
}
