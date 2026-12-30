// Where the guard's binding goes in an entry file: first.
//
// The guard applies its configuration and patch probe rules as it loads. A package the entry loads above
// it has already run its own load-time code by then, and the rules that watch that code see none of it, so
// the guard's import or require is the entry's first, before every other one. In an ES module that is the
// whole answer: static imports are evaluated in the order they are written, so the first one written is
// the first one run.
//
// Three things stay above it. A shebang and the directive prologue (`"use strict"`), which stop being
// what they are anywhere else; comments, which run nothing; and the statements at the head of the file
// that load the environment from a file (`require("dotenv").config()`, `import "dotenv/config"`), so the
// probe rules the guard applies as it loads see the settings that file sets (`PATCHSTACK_PROBES`,
// `PATCHSTACK_MODE`). Only those with nothing but other such statements above them: one below an import of
// the app's would put that import above the guard, and in an ES module, where every import runs before any
// other statement, `dotenv.config()` runs after the guard wherever the guard is written. The guard does not
// depend on them for the rest: it reads its settings again as it builds its protection, after the entry's
// own startup code has run.

import { isBuiltin } from 'node:module';
import type tsType from 'typescript';

import { parsedSource, type Compiler } from './syntax.js';

/** A module that loads the environment from a file when imported or called. */
const ENV_LOADER = /^(?:@dotenvx\/dotenvx|dotenv(?:-[a-z]+)?)(?:\/config(?:\.js)?)?$/;

/** The module named by `require("x")`, or undefined when `node` is not such a call. */
function requiredModule(ts: Compiler, node: tsType.Node): string | undefined {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'require') return undefined;
  const [first] = node.arguments;

  return first && ts.isStringLiteralLike(first) ? first.text : undefined;
}

/** The identifier or `require(...)` call an expression starts from: `a` in `a.b.c()`, `require("x")` in `require("x").y()`. */
function rootOf(ts: Compiler, node: tsType.Expression): tsType.Expression {
  let current = node;
  for (;;) {
    if (ts.isCallExpression(current) && requiredModule(ts, current) === undefined) current = current.expression;
    else if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) current = current.expression;
    else if (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current)) current = current.expression;
    else return current;
  }
}

/** Every name a binding pattern declares. */
function boundNames(ts: Compiler, name: tsType.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) {
    into.add(name.text);
    return;
  }
  for (const element of name.elements) if (!ts.isOmittedExpression(element)) boundNames(ts, element.name, into);
}

/**
 * Whether a top-level statement loads the environment from a file, and so stays above the guard.
 *
 * `envNames` grows as the statements are read: `const dotenv = require("dotenv")` makes a later
 * `dotenv.config()` an environment loader too.
 */
function isEnvLoader(ts: Compiler, statement: tsType.Statement, envNames: Set<string>): boolean {
  const fromEnv = (expression: tsType.Expression): boolean => {
    const root = rootOf(ts, expression);
    const required = requiredModule(ts, root);
    if (required !== undefined) return ENV_LOADER.test(required);
    if (ts.isIdentifier(root) && envNames.has(root.text)) return true;
    // A loader passed to another call, e.g. `expand(dotenv.config())`.
    return ts.isCallExpression(expression) && expression.arguments.some((argument) => fromEnv(argument));
  };

  if (ts.isImportDeclaration(statement)) {
    if (!ts.isStringLiteral(statement.moduleSpecifier) || !ENV_LOADER.test(statement.moduleSpecifier.text)) return false;
    const clause = statement.importClause;
    if (clause?.name) envNames.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) envNames.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) envNames.add(element.name.text);
    return true;
  }
  if (ts.isExpressionStatement(statement)) return fromEnv(statement.expression);
  if (ts.isVariableStatement(statement)) {
    const declarations = statement.declarationList.declarations;
    if (declarations.length === 0 || !declarations.every((d) => d.initializer && fromEnv(d.initializer))) return false;
    for (const declaration of declarations) boundNames(ts, declaration.name, envNames);
    return true;
  }

  return false;
}

/** `"use strict"` and its kind: an expression statement that is only a string literal. */
function isDirective(ts: Compiler, statement: tsType.Statement): boolean {
  return ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);
}

/**
 * The statement that binds the guard: an import of it, or a variable statement whose one declaration
 * requires it. `isGuard` says whether a specifier names the guard module.
 */
export function isGuardBinding(ts: Compiler, statement: tsType.Statement, isGuard: (specifier: string) => boolean): boolean {
  if (ts.isImportDeclaration(statement)) {
    return ts.isStringLiteral(statement.moduleSpecifier) && isGuard(statement.moduleSpecifier.text);
  }
  if (!ts.isVariableStatement(statement)) return false;
  const declarations = statement.declarationList.declarations;
  if (declarations.length !== 1) return false;
  const initializer = declarations[0]!.initializer;
  const required = initializer ? requiredModule(ts, initializer) : undefined;

  return required !== undefined && isGuard(required);
}

/**
 * The 0-based line to insert the guard's binding before, in a file that does not carry one, or that
 * carries one that is skipped (`skip`).
 *
 * After the shebang, the directive prologue, leading comments and the statements that load the environment
 * at the head of the file; before every other statement. A loader counts only where nothing but other
 * loaders comes before it: moving the guard below an import of the app's would load that import first.
 */
export function guardInsertLine(ts: Compiler, tree: tsType.SourceFile, skip?: tsType.Statement): number {
  const statements = tree.statements.filter((statement) => statement !== skip);
  const lineOf = (position: number): number => tree.getLineAndCharacterOfPosition(position).line;
  const envNames = new Set<string>();

  let index = 0;
  while (index < statements.length && isDirective(ts, statements[index]!)) index++;
  // The environment loaders the file starts with.
  let keepThrough = index - 1;
  while (keepThrough + 1 < statements.length && isEnvLoader(ts, statements[keepThrough + 1]!, envNames)) keepThrough++;

  const kept = keepThrough >= 0 ? statements[keepThrough]! : undefined;
  const next = statements[keepThrough + 1];
  const afterKept = kept ? lineOf(kept.end) + 1 : 0;
  if (!next) return kept ? afterKept : firstCodeLine(tree.text);
  const before = lineOf(next.getStart(tree));

  // A statement that starts on the line the kept one ends on is inserted after that line, not before it,
  // or the guard would land above the directive or the loader.
  return kept && before < afterKept ? afterKept : before;
}

/** Whether a statement loads a dependency: a value import, or a `require(...)` or `import(...)` anywhere in it, of anything but a Node built-in. */
function loadsModule(ts: Compiler, statement: tsType.Statement): boolean {
  // Node's built-in modules carry no probes, so loading one above the guard changes nothing.
  const dependency = (specifier: tsType.Node | undefined): boolean => !(specifier && ts.isStringLiteralLike(specifier) && isBuiltin(specifier.text));
  if (ts.isImportDeclaration(statement)) return statement.importClause?.isTypeOnly !== true && dependency(statement.moduleSpecifier);
  if (ts.isImportEqualsDeclaration(statement)) {
    return !statement.isTypeOnly && ts.isExternalModuleReference(statement.moduleReference) && dependency(statement.moduleReference.expression);
  }
  let found = false;
  const visit = (node: tsType.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || requiredModule(ts, node) !== undefined) && dependency(node.arguments[0])) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return found;
}

/**
 * Whether the file loads a module above its binding of the guard, other than the environment loaders
 * that stay above it. Type-only imports, declarations and statements that load nothing do not count.
 * False where the file does not parse or binds no guard.
 */
export function loadsBeforeGuard(ts: Compiler, file: string, source: string, isGuard: (specifier: string) => boolean): boolean {
  const tree = parsedSource(ts, file, source);
  if (!tree) return false;
  const index = tree.statements.findIndex((statement) => isGuardBinding(ts, statement, isGuard));
  if (index === -1) return false;
  const envNames = new Set<string>();
  return tree.statements.slice(0, index).some((statement) => !isEnvLoader(ts, statement, envNames) && loadsModule(ts, statement));
}

/** The first line after a shebang and leading comments, in a file with no statements. */
function firstCodeLine(source: string): number {
  const lines = source.split('\n');
  let i = (lines[0] ?? '').startsWith('#!') ? 1 : 0;
  while (i < lines.length) {
    const line = (lines[i] ?? '').trim();
    if (line !== '' && !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*')) break;
    i++;
  }

  return i;
}

export type HoistResult =
  | { kind: 'first' } // already where it belongs
  | { kind: 'moved'; source: string }
  | { kind: 'absent' } // no top-level binding of the guard to move
  | { kind: 'unmovable' }; // there is one, but it shares a line or is declared twice: left alone

/**
 * Move an existing guard binding to where `guardInsertLine` puts a new one.
 *
 * Only the binding's own lines move, with a comment trailing it on its last line; nothing else in the file
 * changes. A binding that shares a line with other code, or a file that binds the guard more than once, is
 * left as it is: moving either would mean rewriting code somebody else wrote.
 */
export function hoistGuardBinding(ts: Compiler, file: string, source: string, isGuard: (specifier: string) => boolean): HoistResult {
  const tree = parsedSource(ts, file, source);
  if (!tree) return { kind: 'unmovable' };
  const bindings = tree.statements.filter((statement) => isGuardBinding(ts, statement, isGuard));
  if (bindings.length === 0) return { kind: 'absent' };
  if (bindings.length > 1) return { kind: 'unmovable' };
  const binding = bindings[0]!;

  const lines = source.split('\n');
  const startLine = tree.getLineAndCharacterOfPosition(binding.getStart(tree)).line;
  const endLine = tree.getLineAndCharacterOfPosition(binding.end).line;
  const lineStart = tree.getPositionOfLineAndCharacter(startLine, 0);
  const before = source.slice(lineStart, binding.getStart(tree));
  const after = (lines[endLine] ?? '').slice(tree.getLineAndCharacterOfPosition(binding.end).character);
  if (before.trim() !== '' || !/^\s*(?:\/\/.*)?$/.test(after)) return { kind: 'unmovable' };

  const target = guardInsertLine(ts, tree, binding);
  // Lines at or below the binding's own shift up by its height once it is taken out.
  const height = endLine - startLine + 1;
  const targetAfterRemoval = target > endLine ? target - height : target;
  if (targetAfterRemoval === startLine) return { kind: 'first' };

  const moved = lines.slice(startLine, endLine + 1);
  const rest = [...lines.slice(0, startLine), ...lines.slice(endLine + 1)];
  rest.splice(targetAfterRemoval, 0, ...moved);
  const updated = rest.join('\n');

  return parsedSource(ts, file, updated) ? { kind: 'moved', source: updated } : { kind: 'unmovable' };
}
