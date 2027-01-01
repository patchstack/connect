// Whether the module a deploy starts reaches the guard: the entry itself, or a file of the app it imports.
// A guard in a file nothing of that imports screens no request, however well it is wired there.

import { existsSync, realpathSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative, sep } from 'node:path';
import type tsType from 'typescript';
import { stripComments } from './source-scope.js';
import { type Compiler } from './syntax.js';
import { read } from './util.js';

/** `unknown`: the guard was not found, and an import that could lead to it could not be followed. */
export type Reach = 'guarded' | 'unguarded' | 'unknown';

const MAX_FILES = 2000;
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** Loads a file chosen at run time. */
const COMPUTED_LOAD = /\b(?:import|require)\s*\(\s*[^\s"')]|\bimport\.meta\.glob\b/;

/**
 * Follows the imports of `entries` (relative to `cwd`) through the app's own files. `uses` answers for one
 * file, told whether its default export is what is asked for. `visit` is given the code of each file.
 */
export function reachesGuard(cwd: string, ts: Compiler, entries: string[], uses: (path: string, source: string, asDefault: boolean) => boolean, visit?: (code: string) => void): Reach {
  const options = compilerOptions(cwd, ts);
  const cache = ts.createModuleResolutionCache(cwd, (name) => name, options);
  const listed = dependencyNames(cwd);
  const root = realpathSync(cwd);
  const seen = new Set<string>();
  const queue = entries.map((file) => ({ path: join(cwd, file), asDefault: true }));
  let sure = true;
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { path, asDefault } = next;
    if (seen.has(`${path}\0${asDefault}`)) continue;
    if (seen.size >= MAX_FILES) return 'unknown';
    seen.add(`${path}\0${asDefault}`);
    let source: string;
    try { source = read(path); } catch { sure = false; continue; }
    if (uses(path, source, asDefault)) return 'guarded';
    const code = stripComments(source);
    visit?.(code);
    if (COMPUTED_LOAD.test(code)) sure = false;
    const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    for (const { fileName: name } of ts.preProcessFile(source, true, true).importedFiles) {
      const found = ts.resolveModuleName(name, path, options, ts.sys, cache).resolvedModule?.resolvedFileName;
      const target = found === undefined ? null : ownFile(cwd, root, found);
      if (target !== null) queue.push({ path: target, asDefault: takesDefault(ts, tree, name) });
      else if (found === undefined && !elsewhere(name, listed)) sure = false;
    }
  }
  return sure ? 'unguarded' : 'unknown';
}

function compilerOptions(cwd: string, ts: Compiler): tsType.CompilerOptions {
  let own: tsType.CompilerOptions = {};
  const file = ['tsconfig.json', 'jsconfig.json'].map((name) => join(cwd, name)).find((path) => existsSync(path));
  if (file !== undefined) {
    try {
      own = ts.parseJsonConfigFileContent(ts.readConfigFile(file, ts.sys.readFile).config ?? {}, { ...ts.sys, readDirectory: () => [] }, cwd).options;
    } catch { /* its aliases stay unresolved */ }
  }
  return { ...own, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler ?? ts.ModuleResolutionKind.NodeJs, allowJs: true };
}

/** The app's own source file at `found`, as a path under `cwd`; null for a package's, or one with no code here. */
function ownFile(cwd: string, root: string, found: string): string | null {
  const script = /\.d\.[cm]?ts$/.test(found)
    ? ['.js', '.mjs', '.cjs'].map((extension) => found.replace(/\.d\.[cm]?ts$/, extension)).find((path) => existsSync(path))
    : found;
  if (script === undefined || !SOURCE.test(script)) return null;
  const rel = relative(root, realpathSync(script));
  return rel.startsWith('..') || rel.split(sep).includes('node_modules') ? null : join(cwd, rel);
}

/** An import that finds no file here and is known not to be one of the app's: a package, a platform module, an asset. */
function elsewhere(name: string, listed: Set<string>): boolean {
  if (/^[a-z][\w+-]*:/i.test(name) || builtinModules.includes(name)) return true;
  if (/^[./]/.test(name)) return /\.(?:css|html?|json|txt|md|sql|wasm|bin|svg|png|jpe?g|gif|webp|ico|woff2?)(?:\?.*)?$/i.test(name);
  return listed.has(name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'));
}

function dependencyNames(cwd: string): Set<string> {
  try {
    const manifest = JSON.parse(read(join(cwd, 'package.json'))) as Record<string, Record<string, unknown> | undefined>;
    return new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((key) => Object.keys(manifest[key] ?? {})));
  } catch {
    return new Set();
  }
}

/** Whether `tree` can take the default export of `name`: every way of loading it but an import of other names alone. */
function takesDefault(ts: Compiler, tree: tsType.SourceFile, name: string): boolean {
  const statements = tree.statements.filter((node): node is tsType.ImportDeclaration | tsType.ExportDeclaration =>
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && !!node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === name);
  return statements.length === 0 || statements.some((node) => {
    if (ts.isExportDeclaration(node)) return !!node.exportClause && (!ts.isNamedExports(node.exportClause) || node.exportClause.elements.some((e) => (e.propertyName ?? e.name).text === 'default'));
    const names = node.importClause?.namedBindings;
    return !!node.importClause?.name || (!!names && (ts.isNamespaceImport(names) || names.elements.some((e) => (e.propertyName ?? e.name).text === 'default')));
  });
}
