// Adapter: TanStack Start whose Worker entry belongs to the platform (a `src/server.js` the platform
// replaces with its own newer versions). The guard goes in as a request middleware in
// `src/start.js` (or `.ts`), where the app registers its own, so it does not depend on the entry file.
// Every request runs through it as a probe request.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bakeSiteUuid, hasDependency, log, read, templatesDir } from '../util.js';
import type { Adapter, VerifyResult, WireOptions, WireResult } from '../types.js';
import { copyProjectFileSync, ensureProjectDirectorySync, writeProjectFileSync } from '../../../safe-file.js';
import { recordRulesFile } from '../rules-record.js';
import { soundSource } from '../sound-source.js';
import { parsedSource, sourceCompiler, type Compiler } from '../syntax.js';
import { matchesGuardTemplate, usesConnect } from '../template-match.js';
import { stripComments } from '../source-scope.js';
import { installTemplate } from '../template-upgrade.js';

const GUARD = 'src/patchstack/guard.ts';
const RULES = 'src/patchstack/rules.json';
const STARTS = ['src/start.js', 'src/start.ts'];

/**
 * The managed block, with its own imports (an ES module hoists them), so taking the region out takes
 * everything `protect` added; `protect --remove` takes out `patchstackGuard, ` with it.
 */
const BLOCK = [
  '// #region patchstack-guard (managed by patchstack-connect protect — do not edit)',
  '// Screen each request, and run the route as a probe request: a probe rule that blocks inside it answers 403.',
  'import { createMiddleware as createPatchstackMiddleware } from "@tanstack/react-start";',
  'import { protectFetch } from "./patchstack/guard";',
  'const patchstackGuard = createPatchstackMiddleware({ type: "request" }).server(({ next, request }) =>',
  '  protectFetch(async () => (await next()).response)(request, undefined),',
  ');',
  '// #endregion patchstack-guard',
].join('\n');

function startFile(cwd: string): string | undefined {
  return STARTS.find((file) => existsSync(join(cwd, file)));
}

/** A TanStack Start app whose server entry is a `src/server.js` of the platform's, with a `src/start` file. */
function detect(cwd: string): boolean {
  return hasDependency(cwd, '@tanstack/react-start') && !existsSync(join(cwd, 'src/server.ts'))
    && existsSync(join(cwd, 'src/server.js')) && startFile(cwd) !== undefined;
}

/**
 * `src/start` with the block before `export const startInstance` and `patchstackGuard` in its
 * `requestMiddleware`, after the app's error capture where that comes first. Null where the file is not a
 * `createStart` call with a literal `requestMiddleware` array.
 */
function patchStart(ts: Compiler, file: string, source: string): string | null {
  const tree = parsedSource(ts, file, source);
  if (!tree) return null;
  const declaration = tree.statements.filter(ts.isVariableStatement)
    .filter((node) => node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
    .flatMap((node) => [...node.declarationList.declarations])
    .find((node) => ts.isIdentifier(node.name) && node.name.text === 'startInstance');
  const call = declaration?.initializer;
  if (!call || !ts.isCallExpression(call) || call.expression.getText(tree) !== 'createStart' || call.arguments.length !== 1) return null;
  const factory = call.arguments[0]!;
  if (!ts.isArrowFunction(factory)) return null;
  let config: import('typescript').Node = factory.body;
  while (ts.isParenthesizedExpression(config)) config = config.expression;
  if (!ts.isObjectLiteralExpression(config)) return null;
  const property = config.properties.filter((p) => ts.isPropertyAssignment(p) && p.name.getText(tree) === 'requestMiddleware');
  if (property.length !== 1 || !ts.isPropertyAssignment(property[0]!) || !ts.isArrayLiteralExpression(property[0].initializer)) return null;
  const list = property[0].initializer;
  const listed = list.elements.some((e) => e.getText(tree) === 'patchstackGuard');
  const managed = source.includes('// #region patchstack-guard');
  if (listed && managed) return soundSource(ts, file, source) ? source : null;
  // After the app's error capture, which goes first so it sees what the others throw.
  const first = list.elements[0];
  const at = first && /^errorCapture/i.test(first.getText(tree)) ? first.end : list.getStart(tree) + 1;
  const insert = first && at === first.end ? ', patchstackGuard' : list.elements.length > 0 ? 'patchstackGuard, ' : 'patchstackGuard';
  const statement = declaration!.parent.parent;
  const before = statement.getStart(tree);
  let out = listed ? source : source.slice(0, at) + insert + source.slice(at);
  if (!managed) out = out.slice(0, before) + BLOCK + '\n\n' + out.slice(before);
  return soundSource(ts, file, out, source) ? out : null;
}

function wire(cwd: string, opts: WireOptions): WireResult {
  const ts = sourceCompiler(cwd);
  const file = startFile(cwd)!;
  const source = read(join(cwd, file));
  const next = ts && patchStart(ts, file, source);
  if (!ts || !next) {
    log(`TanStack Start: ${file} is not a \`createStart\` call with a \`requestMiddleware\` list this can extend; add the guard's request middleware there by hand.`);
    return { ok: false, changed: [] };
  }
  const changed: string[] = [];
  ensureProjectDirectorySync(cwd, join(cwd, 'src/patchstack'));
  if (installTemplate(cwd, GUARD, 'fetch-guard.ts')) changed.push(GUARD);
  if (!matchesGuardTemplate(cwd, GUARD, 'fetch-guard.ts')) {
    log(`Custom Fetch helper needs manual review; ${file} was left untouched.`);
    return { ok: false, changed };
  }
  if (opts.demo || !existsSync(join(cwd, RULES))) {
    copyProjectFileSync(cwd, join(templatesDir(), opts.demo ? 'demo-rules.json' : 'rules.json'), join(cwd, RULES));
    recordRulesFile(cwd, join(cwd, RULES));
    changed.push(RULES);
  }
  if (!opts.demo && bakeSiteUuid(cwd, GUARD)) changed.push(GUARD);
  if (next !== source) {
    writeProjectFileSync(cwd, join(cwd, file), next);
    changed.push(file);
  }
  log(`TanStack Start: the guard runs as a request middleware in ${file}; src/server.js, the platform's Worker entry, is left as it is.`);
  return { ok: true, changed: [...new Set(changed)] };
}

function verify(cwd: string): VerifyResult {
  const ts = sourceCompiler(cwd);
  const file = startFile(cwd);
  const source = file ? read(join(cwd, file)) : '';
  const registered = !!ts && !!file && source.includes('// #region patchstack-guard') && patchStart(ts, file, source) === source;
  const checks = [
    { label: 'guard scaffolded and unchanged', ok: matchesGuardTemplate(cwd, GUARD, 'fetch-guard.ts') && existsSync(join(cwd, RULES)),
      ...(usesConnect(join(cwd, GUARD)) && existsSync(join(cwd, RULES)) ? { repair: 'leave' as const } : {}), hint: 'run `patchstack-connect protect`' },
    { label: `request middleware registered in ${file ?? 'src/start.js'}`, ok: registered, ...(!!ts && !!file && soundSource(ts, file, source) !== null && /\bpatchstackGuard\b/.test(stripComments(source).replace(/const patchstackGuard\b/, '')) ? { repair: 'leave' as const } : {}), hint: `run \`patchstack-connect protect\` to add it to ${file ?? 'src/start.js'}` },
  ];
  return { wired: checks.every((c) => c.ok), checks };
}

export const tanstackStartMiddlewareAdapter: Adapter = {
  name: 'tanstack-start-middleware',
  label: 'TanStack Start (request middleware)',
  detect,
  wire,
  verify,
};
