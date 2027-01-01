import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { bakeSiteUuid, hasDependency, log, read, templatesDir } from '../util.js';
import { constantValue, sourceCompiler, parsedSource, type Compiler } from '../syntax.js';
import { mendGuardImport, soundSource, usesName } from '../sound-source.js';
import { installTemplate } from '../template-upgrade.js';
import { copyProjectFileSync, ensureProjectDirectorySync, writeProjectFileSync } from '../../../safe-file.js';
import { recordRulesFile } from '../rules-record.js';
import type { Adapter } from '../types.js';
import { matchesGuardTemplate, usesConnect } from '../template-match.js';
import { stripComments } from '../source-scope.js';

const ENTRY = 'src/server.ts';
const GUARD = 'src/patchstack/guard.ts';
const IMPORT = 'import { protectFetch } from "./patchstack/guard";';
const DEFAULT = `import handler, { createServerEntry } from '@tanstack/react-start/server-entry';
export default createServerEntry({ fetch: handler.fetch.bind(handler) });
`;
const EXTENSIONS = ['ts', 'js', 'mts', 'mjs', 'tsx', 'jsx', 'cts', 'cjs'];
/** TanStack Start's own server entry, which a Cloudflare Worker runs when wrangler's `main` names it. */
const PACKAGE_ENTRY = '@tanstack/react-start/server-entry';
const WRANGLER_CONFIGS = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];

type WorkerMain = { value: string; start: number; end: number };

export function readWorkerMain(cwd: string, file: string, source: string): WorkerMain | null {
  if (file.endsWith('.toml')) {
    const [root] = source.split(/^\s*\[/m, 1);
    const matches = [...(root ?? '').matchAll(/^[ \t]*main[ \t]*=[ \t]*("[^"\r\n]*"|'[^'\r\n]*')[ \t]*(?:#.*)?$/gm)];
    const match = matches.length === 1 ? matches[0] : undefined;
    const quoted = match?.[1];
    if (!match || quoted === undefined) return null;
    const start = match.index + match[0].indexOf(quoted);
    return { value: quoted.slice(1, -1), start, end: start + quoted.length };
  }

  const ts = sourceCompiler(cwd);
  if (!ts) return null;
  const tree = ts.parseJsonText(file, source);
  if ((tree as typeof tree & { parseDiagnostics: unknown[] }).parseDiagnostics.length) return null;
  const statement = tree.statements.length === 1 ? tree.statements[0] : undefined;
  if (!statement || !ts.isExpressionStatement(statement) || !ts.isObjectLiteralExpression(statement.expression)) return null;
  const properties = statement.expression.properties.filter((property): property is import('typescript').PropertyAssignment =>
    ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name) && property.name.text === 'main');
  const value = properties.length === 1 ? properties[0]?.initializer : undefined;
  return value && ts.isStringLiteral(value)
    ? { value: value.text, start: value.getStart(tree), end: value.end }
    : null;
}

/** Read the entry explicitly configured for the Cloudflare Vite build. */
function workerEntry(cwd: string, configs: string[]): { file: string; main: WorkerMain | null } | null {
  if (!configs.some(file => read(join(cwd, file)).includes('@cloudflare/vite-plugin'))) return null;
  const file = WRANGLER_CONFIGS.find(name => existsSync(join(cwd, name)));
  return file ? { file, main: readWorkerMain(cwd, file, read(join(cwd, file))) } : null;
}

/** Whether a wrangler `main` names the managed server entry. */
function runsManagedEntry(main: string): boolean {
  return main.replace(/^\.\//, '') === ENTRY;
}

/** A Vite config wrapper that adds tanstackStart() itself, passing its `tanstackStart` option through. */
const START_CONFIG_WRAPPER = '@lovable.dev/vite-tanstack-config';

/** Prove the default entry from literal configuration without executing application code. */
function defaultEntryConfig(ts: Compiler, file: string, source: string): boolean {
  const tree = parsedSource(ts, file, source);
  if (!tree) return false;
  const binding = (module: string, name: string) => tree.statements.filter(ts.isImportDeclaration)
    .filter(n => ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === module && !n.importClause?.isTypeOnly)
    .flatMap(n => n.importClause?.namedBindings && ts.isNamedImports(n.importClause.namedBindings)
      ? n.importClause.namedBindings.elements.filter(e => !e.isTypeOnly && (e.propertyName ?? e.name).text === name).map(e => e.name.text) : []);
  const defineConfig = binding('vite', 'defineConfig');
  const wrapper = binding(START_CONFIG_WRAPPER, 'defineConfig');
  const start = binding('@tanstack/react-start/plugin/vite', 'tanstackStart');
  const unwrap = (expression: import('typescript').Expression): import('typescript').Expression => {
    while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression;
    return expression;
  };
  const exports = tree.statements.filter(ts.isExportAssignment);
  if (exports.length !== 1 || exports[0]!.isExportEquals) return false;
  const value = constantValue(ts, tree, unwrap(exports[0]!.expression));
  if (value === null) return false;
  let config = unwrap(value);
  let wrapped = false;
  if (ts.isCallExpression(config)) {
    if (!ts.isIdentifier(config.expression)) return false;
    wrapped = wrapper.includes(config.expression.text);
    // The wrapper's own tanstackStart() keeps the default entry; importing another one would compete with it.
    if (wrapped && start.length > 0) return false;
    if (wrapped && config.arguments.length === 0) return true;
    if (!(wrapped || defineConfig.includes(config.expression.text)) || config.arguments.length !== 1) return false;
    config = unwrap(config.arguments[0]!);
  }
  if (!ts.isObjectLiteralExpression(config)) return false;
  let unsafe = false;
  // `server: { entry: "server" }` names src/server.ts, which is the default entry anyway (Lovable's template
  // sets it to point TanStack at its own wrapper there). Any other value moves the entry.
  const namesDefaultEntry = (value: import('typescript').Expression): boolean => {
    const server = unwrap(value);
    if (!ts.isObjectLiteralExpression(server) || server.properties.length !== 1) return false;
    const entry = server.properties[0]!;
    return ts.isPropertyAssignment(entry) && (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name))
      && entry.name.text === 'entry' && ts.isStringLiteral(unwrap(entry.initializer))
      && ['server', './server'].includes((unwrap(entry.initializer) as import('typescript').StringLiteral).text);
  };
  const visit = (node: import('typescript').Node) => {
    if (ts.isSpreadAssignment(node) || ts.isSpreadElement(node) || ts.isComputedPropertyName(node)) unsafe = true;
    if (ts.isObjectLiteralExpression(node)) {
      const names = new Set<string>();
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property) || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))) { unsafe = true; continue; }
        const name = property.name.text;
        if (names.has(name)) unsafe = true;
        names.add(name);
        if (name === 'server' && namesDefaultEntry(property.initializer)) continue;
        if (['srcDirectory', 'serverEntry', 'entry', 'server', 'root'].includes(name)) unsafe = true;
        visit(property.initializer);
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(config);
  if (unsafe) return false;
  if (wrapped) {
    const options = config.properties.find(p => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'tanstackStart');
    return !options || (ts.isPropertyAssignment(options) && ts.isObjectLiteralExpression(unwrap(options.initializer)));
  }
  const plugins = config.properties.find(p => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'plugins');
  if (!plugins || !ts.isPropertyAssignment(plugins) || !ts.isArrayLiteralExpression(plugins.initializer)) return false;
  const calls = plugins.initializer.elements.map(unwrap).filter(n => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && start.includes(n.expression.text));
  if (calls.length !== 1) return false;
  const call = calls[0]!;
  return ts.isCallExpression(call) && (call.arguments.length === 0
    || (call.arguments.length === 1 && ts.isObjectLiteralExpression(unwrap(call.arguments[0]!))));
}

function viteConfigs(cwd: string): string[] {
  return ['vite', 'app', 'rsbuild'].flatMap(name => EXTENSIONS.map(ext => `${name}.config.${ext}`))
    .filter(file => existsSync(join(cwd, file)));
}

function entryProblem(cwd: string): string | null {
  try {
    const file = createRequire(join(cwd, 'package.json')).resolve('@tanstack/react-start/package.json');
    if (!JSON.parse(read(file)).exports?.['./server-entry']) return 'the installed TanStack Start version does not expose server-entry';
  }
  catch { return 'the installed TanStack Start version must expose its server-entry contract'; }
  const entries = ['src/server', 'server', ...EXTENSIONS.flatMap(ext => [`src/server.${ext}`, `server.${ext}`])];
  if (entries.some(file => file !== ENTRY && existsSync(join(cwd, file)))) {
    return 'non-default or competing server entries require manual integration';
  }
  const configs = viteConfigs(cwd);
  // A Cloudflare Worker runs the module its wrangler config names. TanStack's own entry can be pointed at
  // the managed one (`protect` does that); anything else is the app's own and is left to it.
  const worker = workerEntry(cwd, configs);
  if (worker) {
    if (!worker.main) return `cannot determine the Cloudflare Worker entry (\`main\` in ${worker.file})`;
    return runsManagedEntry(worker.main.value) || worker.main.value === PACKAGE_ENTRY
      ? null
      : `the Cloudflare Worker entry (\`main\` in ${worker.file}) is a custom module; wrap its Fetch handler manually`;
  }
  if (configs.length) {
    const ts = sourceCompiler(cwd);
    if (configs.length !== 1 || !configs[0]!.startsWith('vite.') || !ts
      || !defaultEntryConfig(ts, configs[0]!, read(join(cwd, configs[0]!)))) {
      return 'the default server entry cannot be established from this configuration; integrate it manually';
    }
  }
  return null;
}

/**
 * Compose only literal entry shapes; never evaluate app config. The entry is `createServerEntry({ fetch })`
 * or a plain `export default { fetch }` object, the shape of a server wrapper the app keeps at src/server.ts
 * (Lovable's template wraps TanStack's handler there for error pages).
 */
export function composeTanstackEntry(ts: Compiler, source: string): string | null {
  const tree = parsedSource(ts, ENTRY, source);
  if (!tree || /\bprotectFetch\b/.test(source) || ownProtection(source)) return null;
  const imported = tree.statements.some(node => ts.isImportDeclaration(node)
    && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === '@tanstack/react-start/server-entry'
    && !node.importClause?.isTypeOnly && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
    && node.importClause.namedBindings.elements.some(e => !e.propertyName && !e.isTypeOnly && e.name.text === 'createServerEntry'));
  const exports = tree.statements.filter(ts.isExportAssignment);
  if (exports.length !== 1 || exports[0]!.isExportEquals) return null;
  const exported = exports[0]!.expression;
  let object: import('typescript').Expression;
  if (ts.isObjectLiteralExpression(exported)) object = exported;
  else {
    if (!imported) return null;
    if (!ts.isCallExpression(exported) || exported.expression.getText(tree) !== 'createServerEntry' || exported.arguments.length !== 1) return null;
    object = exported.arguments[0]!;
  }
  if (!ts.isObjectLiteralExpression(object) || object.properties.some(p => ts.isSpreadAssignment(p) || !p.name || ts.isComputedPropertyName(p.name))) return null;
  const properties = object.properties.filter(p => p.name?.getText(tree) === 'fetch');
  if (properties.length !== 1) return null;
  const fetch = properties[0]!;
  let replacement: string;
  if (ts.isPropertyAssignment(fetch)) replacement = `fetch: protectFetch(${fetch.initializer.getText(tree)})`;
  else if (ts.isMethodDeclaration(fetch) && fetch.body && !fetch.asteriskToken) {
    const text = fetch.getText(tree);
    replacement = `fetch: protectFetch(${text.replace(/^(async\s+)?fetch\s*\(/, '$1function (')})`;
  } else if (ts.isShorthandPropertyAssignment(fetch)) replacement = 'fetch: protectFetch(fetch)';
  else return null;
  const patched = source.slice(0, fetch.getStart(tree)) + replacement + source.slice(fetch.end);
  const insertion = tree.statements.filter(ts.isImportDeclaration).at(-1)?.end ?? 0;
  const result = patched.slice(0, insertion) + '\n' + IMPORT + '\n' + patched.slice(insertion);
  return soundSource(ts, ENTRY, result, source) ? result : null;
}

/**
 * The entry without the wiring `protect` added: the `protectFetch(…)` around its fetch handler and the
 * import. Null where `protect` did not write it so (the wiring would not compose back to the same text).
 * `DEFAULT` comes back where `protect` created the entry, which is then not the app's to keep.
 */
export function unwireTanstackEntry(ts: Compiler, source: string): { source: string; created: boolean } | null {
  const tree = parsedSource(ts, ENTRY, source);
  if (!tree || !source.includes(`\n${IMPORT}\n`)) return null;
  const wrappers: import('typescript').CallExpression[] = [];
  const visit = (node: import('typescript').Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'protectFetch') wrappers.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if (wrappers.length !== 1 || wrappers[0]!.arguments.length !== 1) return null;
  const wrapper = wrappers[0]!;
  const plain = (source.slice(0, wrapper.getStart(tree)) + wrapper.arguments[0]!.getText(tree) + source.slice(wrapper.end)).replace(`\n${IMPORT}\n`, '');
  if (composeTanstackEntry(ts, plain) !== source) return null;
  return { source: plain, created: plain === DEFAULT };
}

/**
 * On removal: a Cloudflare Worker whose wrangler `main` runs the managed entry, which `protect` set there in
 * place of the package entry. Where the entry is gone (protect created it, and removal deleted it), `main`
 * goes back to the package entry; where it is the app's own (`ownEntry`, unwrapped by this removal), the
 * change is a manual step, since `main` may have named it before.
 */
export function unwireWorkerMain(cwd: string, ownEntry: boolean): { changed?: string; manual?: string } {
  const worker = workerEntry(cwd, viteConfigs(cwd));
  if (!worker?.main || !runsManagedEntry(worker.main.value)) return {};
  if (!existsSync(join(cwd, ENTRY))) {
    const config = read(join(cwd, worker.file));
    writeProjectFileSync(cwd, join(cwd, worker.file), config.slice(0, worker.main.start) + JSON.stringify(PACKAGE_ENTRY) + config.slice(worker.main.end));
    return { changed: worker.file };
  }
  return ownEntry ? { manual: `${worker.file}: \`main\` runs ${ENTRY}; protect set it there in place of \`${PACKAGE_ENTRY}\`: set it back if that was the Worker's entry before` } : {};
}

/** Whether the entry builds its own Patchstack protection rather than importing the managed guard. */
function ownProtection(source: string): boolean {
  return /['"]@patchstack\/connect(?:\/protect)?['"]/.test(source);
}

function wiredEntry(ts: Compiler, source: string): boolean {
  const tree = parsedSource(ts, ENTRY, source);
  if (!tree) return false;
  // The managed import by meaning, not spelling: quotes and spacing are the formatter's.
  const imported = tree.statements.filter(ts.isImportDeclaration).filter(n => ts.isStringLiteral(n.moduleSpecifier)
    && n.moduleSpecifier.text === './patchstack/guard' && !n.importClause?.isTypeOnly && !n.importClause?.name
    && !!n.importClause?.namedBindings && ts.isNamedImports(n.importClause.namedBindings)
    && n.importClause.namedBindings.elements.length === 1
    && !n.importClause.namedBindings.elements[0]!.propertyName && n.importClause.namedBindings.elements[0]!.name.text === 'protectFetch');
  if (imported.length !== 1) return false;
  // Removing just the managed wrapper must recover a supported entry that composes identically.
  const wrappers: import('typescript').CallExpression[] = [];
  const visit = (node: import('typescript').Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'protectFetch') wrappers.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if (wrappers.length !== 1 || wrappers[0]!.arguments.length !== 1) return false;
  const wrapper = wrappers[0]!;
  const plain = source.slice(0, wrapper.getStart(tree)) + wrapper.arguments[0]!.getText(tree) + source.slice(wrapper.end);
  const importText = imported[0]!.getText(tree);
  const composed = composeTanstackEntry(ts, plain.replace(importText, ''))?.replace(IMPORT, importText);
  const reparsed = composed && parsedSource(ts, ENTRY, composed);
  const printer = ts.createPrinter({removeComments:true});
  return !!reparsed && printer.printFile(reparsed) === printer.printFile(tree);
}

export const tanstackAdapter: Adapter = {
  name: 'tanstack-start', label: 'TanStack Start', detect: cwd => hasDependency(cwd, '@tanstack/react-start'),
  wire(cwd, opts) {
    const problem = entryProblem(cwd);
    const ts = sourceCompiler(cwd);
    if (problem || !ts) { log(`TanStack server entry left untouched: ${problem ?? 'parser unavailable'}.`); return {ok:false,changed:[]}; }
    const previous = existsSync(join(cwd, ENTRY)) ? read(join(cwd, ENTRY)) : DEFAULT;
    if (ownProtection(previous) && !wiredEntry(ts, previous)) {
      log(`${ENTRY} creates its own Patchstack protection, so it was left untouched. Setup keeps the rules file it passes current, read-only rules credential included, so it fetches rule updates without a key. To use the managed guard instead, remove that code (the createProtection call and that rules file) and run protect again.`);
      return {ok:false,changed:[]};
    }
    const mended = mendGuardImport(ts, cwd, ENTRY, previous, { names: ['protectFetch'], specifier: './patchstack/guard', guard: /patchstack\/guard$/ });
    const next = wiredEntry(ts, mended) ? mended : composeTanstackEntry(ts, mended);
    if (!next) { log('Custom TanStack server entry left untouched; wrap its final Fetch boundary manually.'); return {ok:false,changed:[]}; }
    const changed: string[] = [];
    ensureProjectDirectorySync(cwd, join(cwd, 'src/patchstack'));
    if (installTemplate(cwd, GUARD, 'fetch-guard.ts')) changed.push(GUARD);
    if (!matchesGuardTemplate(cwd, GUARD, 'fetch-guard.ts')) {
      log('Custom Fetch helper needs manual review; the server entry was left untouched.');
      return {ok:false,changed};
    }
    const rules = 'src/patchstack/rules.json';
    if (opts.demo || !existsSync(join(cwd,rules))) {
      copyProjectFileSync(cwd, join(templatesDir(),opts.demo ? 'demo-rules.json' : 'rules.json'),join(cwd,rules));
      recordRulesFile(cwd, join(cwd,rules));
      changed.push(rules);
    }
    if (!opts.demo && bakeSiteUuid(cwd, GUARD)) changed.push(GUARD);
    if (next !== previous || !existsSync(join(cwd,ENTRY))) {
      writeProjectFileSync(cwd,join(cwd,ENTRY),next);
      changed.push(ENTRY);
    }
    const worker = workerEntry(cwd, viteConfigs(cwd));
    if (worker?.main?.value === PACKAGE_ENTRY) {
      const config = read(join(cwd, worker.file));
      const { start, end } = worker.main;
      writeProjectFileSync(cwd, join(cwd, worker.file), config.slice(0, start) + JSON.stringify(`./${ENTRY}`) + config.slice(end));
      changed.push(worker.file);
      log(`Cloudflare Worker entry (\`main\` in ${worker.file}) now runs ${ENTRY}.`);
    }
    log('TanStack server entry screens requests and final Responses; browser-direct backend traffic and separately deployed functions need their own protection.');
    return {ok:true,changed};
  },
  verify(cwd) {
    const ts = sourceCompiler(cwd);
    const problem = entryProblem(cwd);
    const worker = workerEntry(cwd, viteConfigs(cwd));
    const workerProblem = worker?.main && !runsManagedEntry(worker.main.value)
      ? `the Cloudflare Worker runs \`${worker.main.value}\` (\`main\` in ${worker.file}), not ${ENTRY}; run protect`
      : null;
    const wired = !problem && !workerProblem && !!ts && existsSync(join(cwd,ENTRY)) && wiredEntry(ts,read(join(cwd,ENTRY)))
      && matchesGuardTemplate(cwd,GUARD,'fetch-guard.ts') && existsSync(join(cwd,'src/patchstack/rules.json'));
    // An entry that passes its requests to the guard, or builds its own protection, in a shape of the app's.
    const entry = !workerProblem && existsSync(join(cwd,ENTRY)) && existsSync(join(cwd,'src/patchstack/rules.json')) ? stripComments(read(join(cwd,ENTRY))) : '';
    const tree = ts && entry ? soundSource(ts,ENTRY,entry) : null;
    const byHand = ownProtection(entry) || (!!ts && !!tree && usesName(ts,tree,'protectFetch') && usesConnect(join(cwd,GUARD)));
    return {wired,checks:[{label:'TanStack server Fetch boundary wired',ok:wired,...(byHand ? {repair:'leave' as const} : {}),hint:problem ?? workerProblem ?? 'run protect; manually review unsupported custom server entries'},
      {label:'browser-direct services and separately deployed functions are not covered by this entry',ok:true,unverifiable:true,hint:'install protection at each independently exposed backend; retain backend authorization and RLS'}]};
  },
};
