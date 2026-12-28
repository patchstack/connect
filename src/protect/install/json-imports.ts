import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type * as tsType from 'typescript';
import { writeProjectFileSync } from '../../safe-file.js';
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
  const { ts, options, file } = project;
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
        out = `${text.slice(0, at)}"resolveJsonModule": true,${gap}${text.slice(at)}`;
      } else {
        const at = object.getStart(source) + 1;
        out = `${text.slice(0, at)} "resolveJsonModule": true ${text.slice(at)}`;
      }
    } else {
      const at = root.getStart(source) + 1;
      const rest = root.properties.length > 0 ? ',' : '';
      out = `${text.slice(0, at)}\n  "compilerOptions": { "resolveJsonModule": true }${rest}${text.slice(at)}`;
    }
    writeProjectFileSync(cwd, file, out, { encoding: 'utf8' });
    log('turned on resolveJsonModule in tsconfig.json: the TypeScript guard imports its rules from rules.json');
    return ['tsconfig.json'];
  } catch {
    return [];
  }
}

/**
 * How the TypeScript guard loads `./rules.json` in this project. An ES module package whose TypeScript
 * compiles with `module` Node16 or later needs more than a plain import, which Node refuses there: Node18
 * and later take `with { type: "json" }`; Node16 refuses that (TS2823), so the guard uses
 * `import ... = require("./rules.json")`, which `tsc` emits with rules.json beside it.
 */
export function jsonImportStyle(cwd: string, project = tsProject(cwd)): JsonLoad {
  if (!project) return 'import';
  try {
    if (JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).type !== 'module') return 'import';
  } catch {
    return 'import';
  }
  const { ts, options } = project;
  const kind = options.module;
  if (kind === undefined || kind < ts.ModuleKind.Node16 || kind > ts.ModuleKind.NodeNext) return 'import';
  return kind === ts.ModuleKind.Node16 ? 'require' : 'attribute';
}
