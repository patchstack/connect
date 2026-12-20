// `patchstack-connect protect --probes`: also add dormant probes to the app's build. Opt-in and experimental.
//
// Only a config whose shape is plain enough to read is edited, by inserting text at positions taken from
// its syntax tree; the rest of the file is kept byte for byte. A config already naming the probes is left
// alone, so running it again changes nothing. Anything else gets the line to add by hand.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type tsType from 'typescript';
import { writeProjectFileSync } from '../../safe-file.js';
import { parsedSource, sourceCompiler, type Compiler } from './syntax.js';
import { log, read } from './util.js';

const MODULE = '@patchstack/connect/probes';
const EXTENSIONS = ['ts', 'mts', 'js', 'mjs', 'cjs', 'cts'];

export interface ProbeWiring {
  /** Repo-relative files changed. */
  changed: string[];
  /** What to do by hand, when the config could not be edited, or the stack has no build to add to. */
  hint: string | null;
}

type Kind = 'vite' | 'next' | 'nuxt';

const STACKS: Record<string, Kind> = {
  'tanstack-start': 'vite',
  'tanstack-supabase': 'vite',
  'react-router': 'vite',
  sveltekit: 'vite',
  nextjs: 'next',
  nuxt: 'nuxt',
};

const RUNTIME_HINT =
  'dormant probes for a server without a build step: start it with `node --import @patchstack/connect/probes/register`, ' +
  'or run `npx @patchstack/connect probes instrument` after each install';

const MANUAL: Record<Kind, string> = {
  vite: `add \`patchstackProbes()\` from '${MODULE}' to the Vite config's plugins`,
  next: `wrap the Next.js config: \`export default withPatchstackProbes(config)\`, from '${MODULE}'`,
  nuxt: `add \`patchstackProbesNuxt()\` from '${MODULE}' to the Nuxt config's modules`,
};

/** Add dormant probes to the build of the app at `cwd`, which the adapter `stack` wired. */
export function wireProbes(cwd: string, stack: string): ProbeWiring {
  const kind = STACKS[stack];
  if (kind === undefined) {
    log(RUNTIME_HINT);
    return { changed: [], hint: RUNTIME_HINT };
  }
  const base = kind === 'vite' ? 'vite.config' : kind === 'next' ? 'next.config' : 'nuxt.config';
  const file = EXTENSIONS.map((ext) => `${base}.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = sourceCompiler(cwd);
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; ${MANUAL[kind]}`;
    log(hint);
    return { changed: [], hint };
  };
  if (!file) return manual(`no ${base} file`);
  if (!ts) return manual('no TypeScript parser to read the config with');
  const source = read(join(cwd, file));
  if (/\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(source)) return { changed: [], hint: null };
  const tree = parsedSource(ts, file, source);
  if (!tree) return manual(`${file} does not parse`);
  const edits = kind === 'next' ? nextEdits(ts, tree, file) : arrayEdits(ts, tree, kind);
  if (!edits) return manual(`${file} is not in a shape this can edit`);
  let out = source;
  for (const edit of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, edit.at) + edit.text + out.slice(edit.at);
  writeProjectFileSync(cwd, file, out);
  log(`added dormant probes to ${file}`);
  return { changed: [file], hint: null };
}

interface Edit {
  at: number;
  text: string;
}

const unwrap = (ts: Compiler, node: tsType.Expression): tsType.Expression => {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
};

/** The import line, after the last import (ES modules) or as a `require` at the top (CommonJS). */
function importEdit(ts: Compiler, tree: tsType.SourceFile, name: string, commonjs: boolean): Edit {
  if (commonjs) {
    // After the directive prologue ('use strict'), which must stay first to apply.
    const directives = tree.statements.filter((s, i) => tree.statements.slice(0, i + 1).every((d) => ts.isExpressionStatement(d) && ts.isStringLiteral(d.expression)));
    const last = directives[directives.length - 1];
    return last ? { at: last.end, text: `\nconst { ${name} } = require('${MODULE}');` } : { at: firstStatementStart(tree), text: `const { ${name} } = require('${MODULE}');\n` };
  }
  const imports = tree.statements.filter(ts.isImportDeclaration);
  const last = imports[imports.length - 1];
  return last ? { at: last.end, text: `\nimport { ${name} } from '${MODULE}';` } : { at: firstStatementStart(tree), text: `import { ${name} } from '${MODULE}';\n` };
}

function firstStatementStart(tree: tsType.SourceFile): number {
  const first = tree.statements[0];
  return first ? first.getStart(tree) : 0;
}

/** `export default X` or `module.exports = X`: the exported expression, and whether the file is CommonJS. */
function exported(ts: Compiler, tree: tsType.SourceFile): { node: tsType.Expression; commonjs: boolean } | null {
  const defaults = tree.statements.filter((s): s is tsType.ExportAssignment => ts.isExportAssignment(s) && !s.isExportEquals);
  const assigns = tree.statements.filter(
    (s): s is tsType.ExpressionStatement =>
      ts.isExpressionStatement(s) &&
      ts.isBinaryExpression(s.expression) &&
      s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      s.expression.left.getText(tree) === 'module.exports',
  );
  if (defaults.length + assigns.length !== 1) return null;
  if (defaults[0]) return { node: defaults[0].expression, commonjs: false };
  return { node: (assigns[0]!.expression as tsType.BinaryExpression).right, commonjs: true };
}

/**
 * Next.js: wrap the exported config, when it is an object literal or a name. Anything else (a call to
 * another wrapper, a re-export) is left for the hand, with the line to add.
 */
function nextEdits(ts: Compiler, tree: tsType.SourceFile, file: string): Edit[] | null {
  const found = exported(ts, tree);
  if (!found) return null;
  const commonjs = found.commonjs || file.endsWith('.cjs');
  const node = found.node;
  const inner = unwrap(ts, node);
  if (!ts.isObjectLiteralExpression(inner) && !ts.isIdentifier(inner)) return null;
  return [
    importEdit(ts, tree, 'withPatchstackProbes', commonjs),
    { at: node.getStart(tree), text: 'withPatchstackProbes(' },
    { at: node.end, text: ')' },
  ];
}

/** Vite and Nuxt: append to the `plugins` or `modules` array of the object the config exports. */
function arrayEdits(ts: Compiler, tree: tsType.SourceFile, kind: 'vite' | 'nuxt'): Edit[] | null {
  const found = exported(ts, tree);
  if (!found) return null;
  let node = unwrap(ts, found.node);
  // defineConfig({...}) / defineNuxtConfig({...}), or the object itself.
  if (ts.isCallExpression(node) && node.arguments.length === 1) node = unwrap(ts, node.arguments[0]!);
  if (!ts.isObjectLiteralExpression(node)) return null;
  const key = kind === 'vite' ? 'plugins' : 'modules';
  const call = kind === 'vite' ? 'patchstackProbes()' : 'patchstackProbesNuxt()';
  const name = kind === 'vite' ? 'patchstackProbes' : 'patchstackProbesNuxt';
  const props = node.properties.filter(
    (p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key,
  );
  if (node.properties.some((p) => ts.isSpreadAssignment(p))) return null;
  const imp = importEdit(ts, tree, name, found.commonjs);
  if (props.length === 0) {
    const open = node.getStart(tree) + 1;
    return [imp, { at: open, text: ` ${key}: [${call}],` }];
  }
  const prop = props[0]!;
  if (props.length > 1 || !ts.isPropertyAssignment(prop)) return null;
  const array = unwrap(ts, prop.initializer);
  if (!ts.isArrayLiteralExpression(array)) return null;
  const elements = array.elements;
  if (elements.length === 0) return [imp, { at: array.getStart(tree) + 1, text: call }];
  const last = elements[elements.length - 1]!;
  return [imp, { at: last.end, text: `, ${call}` }];
}
