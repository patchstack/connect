import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type * as tsType from 'typescript';
import { writeProjectFileSync } from '../../safe-file.js';
import { nodeRunsTypeScript } from './node-typescript.js';
import { log } from './util.js';

/**
 * The TypeScript guard imports its rules from `./rules.json`. A compiler that type-checks it (ts-node, `tsc`)
 * refuses that import unless `resolveJsonModule` is on, which it is not by default: the app would not start.
 * So it is turned on in the project's `tsconfig.json` where the project's own TypeScript says it is off and
 * could be on. The file is edited as text, one property added, so its comments and layout stay. Returns the
 * file changed, if any.
 */
export type JsonLoad = 'import' | 'attribute' | 'require';

export interface TsProject {
  ts: typeof tsType;
  options: tsType.CompilerOptions;
  file: string;
}

/**
 * The project's own TypeScript and the compiler options of its `tsconfig.json` (with what it extends), read
 * once; null where either is missing or unreadable. Only the options are wanted, so no source files are listed.
 */
export function tsProject(cwd: string): TsProject | null {
  const file = join(cwd, 'tsconfig.json');
  if (!existsSync(file)) return null;
  try {
    const ts = createRequire(join(cwd, 'package.json'))('typescript') as typeof tsType;
    const config = ts.readConfigFile(file, ts.sys.readFile);
    if (config.error) return null;
    const options = ts.parseJsonConfigFileContent(config.config, { ...ts.sys, readDirectory: () => [] }, cwd).options;
    return { ts, options, file };
  } catch {
    return null; // no compiler of the project's own to type-check the guard
  }
}

export function allowJsonImports(cwd: string, project = tsProject(cwd)): string[] {
  if (!project) return [];
  const { ts, options } = project;
  try {
    // Set either way by the project (its own file or one it extends): its choice stands.
    if (options.resolveJsonModule !== undefined) return [];
    // Where the option is refused, a JSON import could not resolve anyway.
    // TypeScript 5's defaults: the module kind from the target, the resolution from the module kind.
    const kind = options.module ?? ((options.target ?? ts.ScriptTarget.ES5) >= ts.ScriptTarget.ES2015 ? ts.ModuleKind.ES2015 : ts.ModuleKind.CommonJS);
    if ([ts.ModuleKind.None, ts.ModuleKind.System, ts.ModuleKind.UMD].includes(kind)) return [];
    const resolution = options.moduleResolution
      ?? (kind === ts.ModuleKind.CommonJS || kind >= ts.ModuleKind.Node16 ? ts.ModuleResolutionKind.Node10 : ts.ModuleResolutionKind.Classic);
    if (resolution === ts.ModuleResolutionKind.Classic) return [];
    return addCompilerOption(cwd, project, 'resolveJsonModule', 'the TypeScript guard imports its rules from rules.json');
  } catch {
    return [];
  }
}

/**
 * Where Node runs the TypeScript itself, the entry imports the guard as `guard.ts`, which `tsc` refuses
 * unless `allowImportingTsExtensions` (with `noEmit`) or `rewriteRelativeImportExtensions` (TypeScript 5.7
 * and later, which emits it as `.js`) is on. One of them is turned on where the project sets neither.
 */
export function allowTsImports(cwd: string, project = tsProject(cwd)): string[] {
  if (!project) return [];
  const { ts, options } = project;
  if (options.allowImportingTsExtensions !== undefined || options.rewriteRelativeImportExtensions !== undefined) return [];
  const why = 'the entry imports the guard as guard.ts, which Node needs';
  if (options.noEmit || options.emitDeclarationOnly) return addCompilerOption(cwd, project, 'allowImportingTsExtensions', why);
  const [major = 0, minor = 0] = ts.versionMajorMinor.split('.').map(Number);
  return major > 5 || (major === 5 && minor >= 7) ? addCompilerOption(cwd, project, 'rewriteRelativeImportExtensions', why) : [];
}

/** Turn one compiler option on in the project's `tsconfig.json`, edited as text. Returns the file changed, if any. */
function addCompilerOption(cwd: string, project: TsProject, name: string, why: string): string[] {
  const { ts, file } = project;
  try {
    const text = readFileSync(file, 'utf8');
    const source = ts.parseJsonText(file, text);
    const root = source.statements[0]?.expression;
    if (!root || !ts.isObjectLiteralExpression(root)) return [];
    const named = (node: tsType.ObjectLiteralExpression, key: string) =>
      node.properties.find((p): p is tsType.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isStringLiteral(p.name) && p.name.text === key);
    const compilerOptions = named(root, 'compilerOptions');
    let out: string;
    if (compilerOptions) {
      const object = compilerOptions.initializer;
      if (!ts.isObjectLiteralExpression(object)) return [];
      const first = object.properties[0];
      if (first) {
        // Before the first option, on a line of its own with that option's indentation where it has one.
        const at = first.getStart(source);
        const lineStart = text.lastIndexOf('\n', at - 1) + 1;
        const indent = text.slice(lineStart, at);
        const gap = lineStart > object.getStart(source) && /^[ \t]*$/.test(indent) ? `\n${indent}` : ' ';
        out = `${text.slice(0, at)}"${name}": true,${gap}${text.slice(at)}`;
      } else {
        const at = object.getStart(source) + 1;
        out = `${text.slice(0, at)} "${name}": true ${text.slice(at)}`;
      }
    } else {
      const at = root.getStart(source) + 1;
      const rest = root.properties.length > 0 ? ',' : '';
      out = `${text.slice(0, at)}\n  "compilerOptions": { "${name}": true }${rest}${text.slice(at)}`;
    }
    writeProjectFileSync(cwd, file, out, { encoding: 'utf8' });
    log(`turned on ${name} in tsconfig.json: ${why}`);
    return ['tsconfig.json'];
  } catch {
    return [];
  }
}

/**
 * How the TypeScript guard loads `./rules.json` in this project. An ES module package whose TypeScript
 * compiles with `module` Node16 or later needs more than a plain import, which Node refuses there: Node18
 * and later take `with { type: "json" }`; Node16 refuses that (TS2823), so the guard uses
 * `import ... = require("./rules.json")`, which `tsc` emits with rules.json beside it. Where Node runs the
 * TypeScript itself, it needs the attribute whatever the project's compiler options say.
 */
export function jsonImportStyle(cwd: string, project = tsProject(cwd), entryRel?: string): JsonLoad {
  if (nodeRunsTypeScript(cwd, entryRel)) return 'attribute';
  try {
    if (JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).type !== 'module') return 'import';
  } catch {
    return 'import';
  }
  if (!project) {
    // No TypeScript of the project's own to ask (not installed yet, or run through a global one): the
    // `module` its tsconfig.json names, where it names one itself.
    const kind = tsconfigModule(cwd);
    if (kind === 'node16') return 'require';
    return kind !== null && /^node(?:18|20|next)$/.test(kind) ? 'attribute' : 'import';
  }
  const { ts, options } = project;
  const kind = options.module;
  if (kind === undefined || kind < ts.ModuleKind.Node16 || kind > ts.ModuleKind.NodeNext) return 'import';
  return kind === ts.ModuleKind.Node16 ? 'require' : 'attribute';
}

/**
 * Where Node runs the TypeScript itself, a guard whose rules import lacks `with { type: "json" }` stops the
 * app at start. A check for that, or null where Node does not run the TypeScript.
 */
export function nodeLoadsRules(cwd: string, guardRel: string, entryRel?: string): { label: string; ok: boolean; hint: string } | null {
  if (!nodeRunsTypeScript(cwd, entryRel) || !existsSync(join(cwd, guardRel))) return null;
  const ok = /from\s*["']\.\/rules\.json["']\s*with\s*\{\s*type\s*:\s*["']json["']\s*\}/.test(readFileSync(join(cwd, guardRel), 'utf8'));
  return {
    label: 'the guard loads its rules where Node runs the TypeScript itself',
    ok,
    hint: ok ? 'nothing to do' : `${guardRel} imports rules.json without \`with { type: "json" }\`, which Node refuses at start — run \`patchstack-connect protect\` again`,
  };
}

/** `compilerOptions.module` as `tsconfig.json` itself writes it, lower-cased; null where it does not. */
function tsconfigModule(cwd: string): string | null {
  try {
    const config = JSON.parse(jsonWithoutComments(readFileSync(join(cwd, 'tsconfig.json'), 'utf8'))) as { compilerOptions?: { module?: unknown } };
    const kind = config.compilerOptions?.module;
    return typeof kind === 'string' ? kind.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** JSON with comments and trailing commas (as tsconfig.json allows) as plain JSON; strings kept whole. */
function jsonWithoutComments(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out += text.slice(i, end + 1);
      i = end;
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
    } else out += char;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}
