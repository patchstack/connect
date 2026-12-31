// What a file has to hold before it is written, beyond parsing: a parser accepts a name bound twice and a
// call to a name nothing binds, and a bundler or the running app then fails on it.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type tsType from 'typescript';
import { stripComments } from './source-scope.js';
import { parsedSource, type Compiler } from './syntax.js';

/** Every name the installer's edits import or declare in an app's own file. */
const GENERATED_NAMES = new Set([
  'patchstackMiddleware', 'patchstackFastify', 'patchstackRootMiddleware', 'protectFetch', 'patchstackWorker',
  'createPatchstackMiddleware', 'patchstackGuard', 'patchstackFunctionGuard',
  'getPatchstackProtection', 'screenPatchstackRequest', 'screenPatchstackResponse', 'forwardPatchstackScreened',
  'psProtection', 'psBlocked', 'psRequest', 'psHandle',
  'patchstackProbes', 'patchstackProbesNuxt', 'withPatchstackProbes',
]);
/** Names an app may well use for something of its own: generated only beside the block that uses them. */
const BLOCK_NAMES = new Set(['GUARD_PATH', 'handleGuardRequest', 'inspectServerFn', 'probeRequest', 'screenResponse', 'guardRequest']);

/**
 * The parsed file, or null where it does not parse, binds or exports a generated name twice, or uses one
 * nothing in it binds. `before` is the file ahead of an edit, which may bind no other name twice that was not
 * there twice already: what the app does with its own names is not judged.
 */
export function soundSource(ts: Compiler, file: string, source: string, before?: string): tsType.SourceFile | null {
  const tree = parsedSource(ts, file, source);
  if (tree === null || unboundNames(ts, tree).size > 0) return null;
  const twice = boundTwice(ts, tree);
  if (twice.size === 0) return tree;
  const already = before === undefined ? twice : boundTwice(ts, ts.createSourceFile(file, before, ts.ScriptTarget.Latest, true));
  return [...twice].some((name) => GENERATED_NAMES.has(name) || !already.has(name)) ? null : tree;
}

/** The top-level names the file binds or exports more than once. */
function boundTwice(ts: Compiler, tree: tsType.SourceFile): Set<string> {
  const seen = new Map<string, boolean>();
  const exported = new Set<string>();
  const twice = new Set<string>();
  // `var` and `function` may repeat each other in a script; nothing may repeat the rest.
  const bind = (name: string, repeats = false): void => {
    if (seen.has(name) && !(repeats && seen.get(name))) twice.add(name);
    seen.set(name, repeats && seen.get(name) !== false);
  };
  const exportName = (name: string): void => {
    if (exported.has(name)) twice.add(name);
    exported.add(name);
  };
  const namesOf = (name: tsType.BindingName): string[] =>
    ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : namesOf(element.name)));
  for (const node of tree.statements) {
    const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
    const has = (kind: tsType.SyntaxKind): boolean => modifiers.some((modifier) => modifier.kind === kind);
    if (has(ts.SyntaxKind.DeclareKeyword)) continue;
    const names: string[] = [];
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      const { name, namedBindings } = node.importClause;
      if (name) bind(name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) bind(namedBindings.name.text);
      else if (namedBindings) for (const element of (namedBindings as tsType.NamedImports).elements) if (!element.isTypeOnly) bind(element.name.text);
    } else if (ts.isVariableStatement(node)) {
      const repeats = (node.declarationList.flags & ts.NodeFlags.BlockScoped) === 0;
      for (const name of node.declarationList.declarations.flatMap((declaration) => namesOf(declaration.name))) { bind(name, repeats); names.push(name); }
    } else if (ts.isFunctionDeclaration(node) && node.body && node.name) {
      bind(node.name.text, true);
      names.push(node.name.text);
    } else if (ts.isClassDeclaration(node) && node.name) {
      bind(node.name.text);
      names.push(node.name.text);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const element of node.exportClause.elements) if (!element.isTypeOnly) exportName(element.name.text);
    } else if (ts.isExportAssignment(node)) exportName('default');
    if (has(ts.SyntaxKind.ExportKeyword) && !has(ts.SyntaxKind.DefaultKeyword)) for (const name of new Set(names)) exportName(name);
  }
  return twice;
}

/** Whether an identifier uses a binding or makes one; null where it only names a member, a type or another module's export. */
function roleOf(ts: Compiler, node: tsType.Identifier): 'uses' | 'binds' | null {
  const parent = node.parent;
  const isName = (parent as { name?: tsType.Node }).name === node;
  const typeOnly = ts.isImportSpecifier(parent) && (parent.isTypeOnly || parent.parent.parent.isTypeOnly);
  const elsewhere = ts.isExportSpecifier(parent) && (parent.parent.parent.moduleSpecifier !== undefined || (isName && parent.propertyName !== undefined));
  const member = isName && (ts.isPropertyAccessExpression(parent) || ts.isJsxAttribute(parent) || ts.isClassElement(parent)
    || (ts.isObjectLiteralElement(parent) && !ts.isShorthandPropertyAssignment(parent)));
  if (elsewhere || member || typeOnly || ((ts.isImportSpecifier(parent) || ts.isBindingElement(parent)) && parent.propertyName === node)) return null;
  return isName && !ts.isShorthandPropertyAssignment(parent) && !ts.isExportSpecifier(parent) ? 'binds' : 'uses';
}

/** Whether the code under `node` uses the binding `name`: a comment or a string that holds the name does not. */
export function usesName(ts: Compiler, node: tsType.Node, name: string): boolean {
  if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return false;
  if (ts.isIdentifier(node)) return node.text === name && roleOf(ts, node) === 'uses';
  return ts.forEachChild(node, (child) => usesName(ts, child, name) || undefined) ?? false;
}

/** The generated names the file uses and binds nowhere, in any scope. */
function unboundNames(ts: Compiler, tree: tsType.SourceFile): Set<string> {
  const used = new Set<string>();
  const generated = (name: string): boolean => GENERATED_NAMES.has(name) || (BLOCK_NAMES.has(name) && tree.text.includes('#region patchstack-function-guard'));
  const bound = new Set<string>();
  const visit = (node: tsType.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && generated(node.text)) {
      const role = roleOf(ts, node);
      if (role === 'binds') bound.add(node.text);
      else if (role === 'uses') used.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return new Set([...used].filter((name) => !bound.has(name)));
}

/** The import of the guard the installer writes into one file. */
export interface GuardImport {
  /** Every name it may bind. */
  names: readonly string[];
  /** The specifier that names the guard from this file. */
  specifier: string;
  /** Matches a specifier of the guard's file, whichever folder it is written from. */
  guard: RegExp;
}

/** The statement's specifier, where it is the installer's import or `require` of the guard: its names only, unrenamed. */
function generatedSpecifier(ts: Compiler, node: tsType.Statement, wanted: GuardImport): tsType.StringLiteral | null {
  let specifier: tsType.Expression | undefined;
  let elements: readonly (tsType.ImportSpecifier | tsType.BindingElement)[] = [];
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return null;
    specifier = node.moduleSpecifier;
    elements = clause.namedBindings.elements;
  } else if (ts.isVariableStatement(node) && node.declarationList.declarations.length === 1) {
    const { name, initializer } = node.declarationList.declarations[0]!;
    if (!ts.isObjectBindingPattern(name) || !initializer || !ts.isCallExpression(initializer) || initializer.expression.getText() !== 'require') return null;
    specifier = initializer.arguments[0];
    elements = name.elements;
  }
  return specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.') && wanted.guard.test(specifier.text)
    && elements.length > 0 && elements.every((element) => !element.propertyName && ts.isIdentifier(element.name) && wanted.names.includes(element.name.text))
    ? specifier : null;
}

/** Whether `specifier`, in the file at `file`, finds a file as a compiler or bundler looks for it. */
function resolves(cwd: string, file: string, specifier: string): boolean {
  const at = resolve(dirname(join(cwd, file)), specifier);
  return ['', '.ts', '.tsx', '.js', '.mjs', '.cjs'].some((extension) => existsSync(at + extension)) || existsSync(at.replace(/\.([cm]?)js$/, '.$1ts'));
}

/** The source with its generated import naming the guard again, where the file was moved and the import finds nothing. */
export function followGuard(ts: Compiler, cwd: string, file: string, source: string, wanted: GuardImport): string {
  const found = parsedSource(ts, file, source)?.statements.flatMap((node) => generatedSpecifier(ts, node, wanted) ?? []) ?? [];
  if (found.length !== 1 || found[0]!.text === wanted.specifier || resolves(cwd, file, found[0]!.text)) return source;
  return source.slice(0, found[0]!.getStart() + 1) + wanted.specifier + source.slice(found[0]!.end - 1);
}

/**
 * The source with the generated import made whole, where a rewrite or a merge kept only some of the
 * installer's lines: one that finds nothing names the guard again, a name used without its import is imported,
 * and an import nothing uses is taken out, so the guard goes in afresh. Anything else is as it was.
 */
export function mendGuardImport(ts: Compiler, cwd: string, file: string, source: string, wanted: GuardImport): string {
  const followed = followGuard(ts, cwd, file, source, wanted);
  const tree = parsedSource(ts, file, followed);
  if (!tree) return source;
  const unbound = [...unboundNames(ts, tree)].filter((name) => wanted.names.includes(name));
  if (unbound.length > 0) {
    let at = 0;
    for (const node of tree.statements) {
      if (!ts.isImportDeclaration(node) && !(ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression))) break;
      at = node.end;
    }
    const line = `import { ${unbound.join(', ')} } from ${JSON.stringify(wanted.specifier)};`;
    return followed.slice(0, at) + (at === 0 ? `${line}\n` : `\n${line}`) + followed.slice(at);
  }
  const imports = tree.statements.filter((node) => ts.isImportDeclaration(node) && generatedSpecifier(ts, node, wanted) !== null);
  if (imports.length !== 1) return followed;
  const before = followed.slice(0, imports[0]!.getStart(tree));
  const after = followed.slice(imports[0]!.end);
  return new RegExp(`\\b(?:${wanted.names.join('|')})\\b`).test(stripComments(before + after)) ? followed : before + after.replace(/^\r?\n/, '');
}
