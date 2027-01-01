// Adapter: TanStack Start + Supabase (the shape Lovable emits).
//
// Wires the always-on guard with zero changes to the user's own code — patches the generated
// Supabase client (browser→Supabase tunnel) and src/start.ts (request + function middleware),
// scaffolds src/integrations/patchstack/{guard.ts,rules.json}, and bakes the site UUID.
// Idempotent + upgrades in place via the managed `#region` blocks.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bakeSiteUuid, read, log, templatesDir } from '../util.js';
import type { Adapter, WireOptions, WireResult, VerifyResult } from '../types.js';
import { copyProjectFileSync, ensureProjectDirectorySync, writeProjectFileSync } from '../../../safe-file.js';
import { recordRulesFile } from '../rules-record.js';
import { soundSource } from '../sound-source.js';
import { parsedSource, sourceCompiler, type Compiler } from '../syntax.js';
import { matchesGuardTemplate, usesConnect } from '../template-match.js';
import { missingRules } from '../seam.js';
import { installTemplate } from '../template-upgrade.js';

/** What `protect` adds to the Supabase client, after its `apikey` header. */
export const CLIENT_TUNNEL = [
  '',
  "    // PATCHSTACK: in the browser, tunnel Supabase traffic through the app's own server guard",
  '    // (same-origin) so payloads are inspected before they reach Supabase.',
  "    if (typeof window !== 'undefined') {",
  '      const original = new Request(input, init);',
  "      const guardUrl = new URL('/_patchstack/guard', window.location.origin).toString();",
  '      const forwarded = new Request(guardUrl, original);',
  '      headers.forEach((value, key) => forwarded.headers.set(key, value));',
  "      forwarded.headers.set('x-ps-target', original.url);",
  '      return fetch(forwarded);',
  '    }',
  '',
].join('\n');

const GUARD_IMPORT =
  'import { GUARD_PATH, handleGuardRequest, inspectServerFn, probeRequest, screenResponse, guardRequest } from "@/integrations/patchstack/guard";';
const GUARD_IMPORT_RE = /import \{[^}]*\} from "@\/integrations\/patchstack\/guard";/;

const START_IMPORTS = ['import { getRequest } from "@tanstack/react-start/server";', GUARD_IMPORT].join('\n');

// Managed middleware blocks, delimited by #region markers so a re-run can UPGRADE them in place
// (e.g. adding the route-WAF hook to an already-wired app) instead of skipping. Keep the markers —
// reconcileBlock() keys off them.
const REQUEST_MIDDLEWARE_BLOCK = [
  '// #region patchstack-guard (managed by patchstack-connect protect — do not edit)',
  '// Screen native requests and responses as well as the browser→Supabase tunnel.',
  'const patchstackGuard = createMiddleware().server(async ({ next }) => {',
  '  const request = getRequest();',
  '  if (request) {',
  '    const { pathname } = new URL(request.url);',
  '    if (pathname === GUARD_PATH) return handleGuardRequest(request);',
  '    const blocked = await guardRequest(request);',
  '    if (blocked) return blocked;',
  '  }',
  '  // The request is passed so route/method-scoped response rules can apply their scope. The route runs',
  '  // as a probe request: a probe rule that blocks inside it answers 403.',
  '  const result = await probeRequest(request, next);',
  '  if (result instanceof Response) return screenResponse(result, request);',
  '  return { ...result, response: await screenResponse(result.response, request) };',
  '});',
  '// #endregion patchstack-guard',
].join('\n');

const FUNCTION_MIDDLEWARE_BLOCK = [
  '// #region patchstack-function-guard (managed by patchstack-connect protect — do not edit)',
  '// Inspect server-function args before they reach the database.',
  'const patchstackFunctionGuard = createMiddleware({ type: "function" }).server(async ({ next, data }) => {',
  '  const blocked = await inspectServerFn(data);',
  '  if (blocked) throw new Error(blocked.message);',
  '  return next();',
  '});',
  '// #endregion patchstack-function-guard',
].join('\n');

// Reconcile a managed block: replace a marked region in place (UPGRADE), migrate a legacy
// (un-marked) block, or insert before `insertBefore` (fresh). Legacy blocks are our own single
// arrow-fn statements whose only line-leading `});` is the terminator, so we bound them from the
// `const` line (plus the comment header immediately above) to that `});`.
function reconcileBlock(s: string, region: string, block: string, legacyConst: string, insertBefore: string): string {
  const lines = s.split('\n');
  const startMarker = `// #region ${region} `;
  const endMarker = `// #endregion ${region}`;
  const si = lines.findIndex((l) => l.includes(startMarker));
  if (si !== -1) {
    const ei = lines.findIndex((l, i) => i > si && l.trim() === endMarker);
    if (ei !== -1) {
      lines.splice(si, ei - si + 1, ...block.split('\n'));
      return lines.join('\n');
    }
  }
  const ci = lines.findIndex((l) => l.includes(legacyConst));
  if (ci !== -1) {
    const close = lines.findIndex((l, i) => i >= ci && l.trim() === '});');
    if (close !== -1) {
      let start = ci;
      while (start > 0 && (lines[start - 1] ?? '').trim().startsWith('//')) start--; // eat old comment header
      lines.splice(start, close - start + 1, ...block.split('\n'));
      return lines.join('\n');
    }
  }
  return s.replace(insertBefore, block + '\n\n' + insertBefore);
}

function detect(cwd: string): boolean {
  const pkgPath = join(cwd, 'package.json');
  if (!existsSync(pkgPath)) return false;
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(read(pkgPath));
  } catch {
    return false;
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  return (
    Boolean(deps['@tanstack/react-start']) &&
    existsSync(join(cwd, 'src/start.ts')) &&
    existsSync(join(cwd, 'src/integrations/supabase/client.ts'))
  );
}

const GUARD_FILE = 'src/integrations/patchstack/guard.ts';

function scaffold(cwd: string, opts: WireOptions): string[] {
  const templates = templatesDir();
  const dst = join(cwd, 'src/integrations/patchstack');
  ensureProjectDirectorySync(cwd, dst);
  const changed: string[] = [];
  if (installTemplate(cwd, GUARD_FILE, 'guard.ts')) changed.push(GUARD_FILE);
  const rulesDst = join(dst, 'rules.json');
  // Default: the high-precision starter, written only if absent (don't clobber the user's rules on
  // re-run). --demo: (re)seed the broad multi-class sample bundle for a self-contained demonstration.
  if (opts.demo) {
    copyProjectFileSync(cwd, join(templates, 'demo-rules.json'), rulesDst);
    recordRulesFile(cwd, rulesDst);
    changed.push('src/integrations/patchstack/rules.json');
    log('scaffolded guard.ts + rules.json (demo sample rule set)');
  } else if (!existsSync(rulesDst)) {
    copyProjectFileSync(cwd, join(templates, 'rules.json'), rulesDst);
    recordRulesFile(cwd, rulesDst);
    changed.push('src/integrations/patchstack/rules.json');
    log('scaffolded guard.ts + rules.json (starter rules)');
  } else {
    log('scaffolded guard.ts (kept existing rules.json)');
  }
  return changed;
}

function patchClient(ts: Compiler, s: string): string | null {
  const tree = parsedSource(ts, 'client.ts', s);
  if (!tree) return null;
  const anchors: number[] = [];
  const visit = (node: import('typescript').Node) => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      const call = node.expression;
      if (call.expression.getText(tree) === 'headers.set'
        && call.arguments[0] && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === 'apikey'
        && call.arguments[1]?.getText(tree) === 'supabaseKey') {
        const block = node.parent;
        const fn = block.parent;
        if (ts.isBlock(block) && ts.isArrowFunction(fn) && fn.parameters.length === 2
          && fn.parameters[0]!.name.getText(tree) === 'input' && fn.parameters[1]!.name.getText(tree) === 'init'
          && block.statements.some(statement => ts.isVariableStatement(statement) && statement.declarationList.declarations.some(d =>
            ts.isIdentifier(d.name) && d.name.text === 'headers' && d.initializer && ts.isNewExpression(d.initializer)
            && d.initializer.expression.getText(tree) === 'Headers'))) anchors.push(node.end);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if (anchors.length !== 1) return null;
  if (s.includes('x-ps-target')) {
    // Existing custom tunnels are not replaced automatically. A marker alone is not a tunnel.
    const code = ts.createPrinter({removeComments:true}).printFile(tree);
    return /\.set\(['"]x-ps-target['"],/.test(code) && /return fetch\(/.test(code) ? s : null;
  }
  return s.slice(0, anchors[0]) + '\n' + CLIENT_TUNNEL + s.slice(anchors[0]);
}

/** The list the `createStart` options give as `name`, in the parsed `src/start.ts`. */
function middlewareList(ts: Compiler, tree: import('typescript').SourceFile, name: string): { property: import('typescript').Node; list: import('typescript').ArrayLiteralExpression } | null {
  let found: ReturnType<typeof middlewareList> = null;
  const visit = (node: import('typescript').Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === name && ts.isArrayLiteralExpression(node.initializer)) found ??= { property: node, list: node.initializer };
    ts.forEachChild(node, visit);
  };
  for (const node of tree.statements) if (/^export const startInstance\b/.test(node.getText(tree))) visit(node);
  return found;
}

/** Whether `guard` is declared in the file and first in the list `name`: read from its code, not its comments. */
function registered(ts: Compiler, tree: import('typescript').SourceFile, name: string, guard: string): boolean {
  return middlewareList(ts, tree, name)?.list.elements[0]?.getText(tree) === guard
    && tree.statements.some((node) => ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(tree) === guard));
}

/** `source` with `guard` first in the list `name`, which is added beside the request middleware where there is none. */
function register(ts: Compiler, source: string, name: string, guard: string): string {
  const tree = parsedSource(ts, 'start.ts', source);
  if (!tree) return source;
  const own = middlewareList(ts, tree, name);
  if (own?.list.elements[0]?.getText(tree) === guard) return source;
  const at = own ? own.list.getStart(tree) + 1 : middlewareList(ts, tree, 'requestMiddleware')?.property.getStart(tree);
  return at === undefined ? source : source.slice(0, at) + (own ? `${guard}, ` : `${name}: [${guard}],\n    `) + source.slice(at);
}

function patchStart(ts: Compiler, original: string): string | null {
  let s = original;
  const importAnchor = 'import { createStart, createMiddleware } from "@tanstack/react-start";';
  const exportAnchor = 'export const startInstance';
  const rmAnchor = 'requestMiddleware: [';
  const tree = parsedSource(ts, 'start.ts', s);
  if (!tree) return null;
  const startImport = tree.statements.find(node => ts.isImportDeclaration(node)
    && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === '@tanstack/react-start'
    && !node.importClause?.isTypeOnly && !node.importClause?.name
    && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
    && node.importClause.namedBindings.elements.length === 2
    && node.importClause.namedBindings.elements.every(e => !e.propertyName && !e.isTypeOnly
      && ['createStart', 'createMiddleware'].includes(e.name.text)));
  if (!startImport) return null;
  const declaration = tree.statements.filter(ts.isVariableStatement)
    .filter(node => node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
    .flatMap(node => [...node.declarationList.declarations])
    .find(node => ts.isIdentifier(node.name) && node.name.text === 'startInstance');
  const call = declaration?.initializer;
  if (!call || !ts.isCallExpression(call) || call.expression.getText(tree) !== 'createStart' || call.arguments.length !== 1) return null;
  const factory = call.arguments[0]!;
  if (!ts.isArrowFunction(factory) || factory.parameters.length) return null;
  let config = factory.body;
  while (ts.isParenthesizedExpression(config)) config = config.expression;
  if (!ts.isObjectLiteralExpression(config)) return null;
  if (config.properties.some(p => !ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name))) return null;
  const edits = [{ start: startImport.getStart(tree), end: startImport.end, text: importAnchor }];
  for (const name of ['requestMiddleware', 'functionMiddleware']) {
    const properties = config.properties.filter(p => p.name?.getText(tree) === name);
    if (properties.length > 1 || (name === 'requestMiddleware' && !properties.length)) return null;
    const property = properties[0];
    if (!property || !ts.isPropertyAssignment(property)) continue;
    if (!ts.isArrayLiteralExpression(property.initializer)) return null;
    edits.push({ start: property.getStart(tree), end: property.initializer.getStart(tree) + 1, text: `${name}: [` });
  }
  const guardImports = tree.statements.filter(node => ts.isImportDeclaration(node)
    && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === '@/integrations/patchstack/guard');
  if (guardImports.length > 1) return null;
  const guardImport = guardImports[0];
  if (guardImport) {
    if (!ts.isImportDeclaration(guardImport) || !guardImport.importClause?.namedBindings
      || !ts.isNamedImports(guardImport.importClause.namedBindings)
      || guardImport.importClause.namedBindings.elements.some(e => e.propertyName || e.isTypeOnly
        || !['GUARD_PATH', 'handleGuardRequest', 'inspectServerFn', 'probeRequest', 'screenResponse', 'guardRequest'].includes(e.name.text))) return null;
    edits.push({ start: guardImport.getStart(tree), end: guardImport.end, text: GUARD_IMPORT });
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) s = s.slice(0, edit.start) + edit.text + s.slice(edit.end);
  if (!s.includes(importAnchor) || !s.includes(exportAnchor)) {
    return null;
  }
  if (!s.includes(rmAnchor)) return null;

  // Each step reconciles idempotently: a re-run (including after a connect upgrade) refreshes the
  // managed blocks in place — never duplicates, never leaves a stale version behind.

  // Imports — refresh the managed guard import line wholesale (upgrade), else insert both imports.
  if (GUARD_IMPORT_RE.test(s)) {
    s = s.replace(GUARD_IMPORT_RE, GUARD_IMPORT);
  } else {
    const requestImport = tree.statements.some(node => ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === '@tanstack/react-start/server'
      && !node.importClause?.isTypeOnly && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
      && node.importClause.namedBindings.elements.some(e => !e.propertyName && !e.isTypeOnly && e.name.text === 'getRequest'));
    if (!requestImport && /\bgetRequest\b/.test(original)) return null;
    s = s.replace(importAnchor, importAnchor + '\n' + (requestImport ? GUARD_IMPORT : START_IMPORTS));
  }

  // Middleware blocks — upgrade a marked region / migrate a legacy block / insert fresh.
  s = reconcileBlock(s, 'patchstack-guard', REQUEST_MIDDLEWARE_BLOCK, 'const patchstackGuard =', exportAnchor);
  s = reconcileBlock(s, 'patchstack-function-guard', FUNCTION_MIDDLEWARE_BLOCK, 'const patchstackFunctionGuard =', exportAnchor);

  // Register the browser-tunnel guard in requestMiddleware.
  s = register(ts, s, 'requestMiddleware', 'patchstackGuard');
  // Register the server-function guard in functionMiddleware (create the key if the app has none).
  s = register(ts, s, 'functionMiddleware', 'patchstackFunctionGuard');

  return soundSource(ts, 'start.ts', s, original) ? s : null;
}

function wire(cwd: string, opts: WireOptions): WireResult {
  const ts = sourceCompiler(cwd);
  const clientPath = join(cwd, 'src/integrations/supabase/client.ts');
  const startPath = join(cwd, 'src/start.ts');
  const oldClient = read(clientPath);
  const oldStart = read(startPath);
  const start = ts && patchStart(ts, oldStart);
  if (!ts || !start) {
    log('TanStack wiring needs manual integration: client and server left untouched; no browser traffic was redirected.');
    return { ok: false, changed: [] };
  }
  // The request and server-function guard does not depend on the Supabase client. A client whose layout
  // is not the one this tunnel is written for is left as it is, and only its browser traffic goes unscreened.
  const patched = patchClient(ts, oldClient);
  const client = patched !== null && parsedSource(ts, 'client.ts', patched) ? patched : oldClient;
  if (client === oldClient && !oldClient.includes('x-ps-target')) {
    log('Supabase client layout not recognised: browser traffic to Supabase is not tunnelled through the guard. Requests and server functions are screened.');
  }
  const changed = scaffold(cwd, opts);
  if (!matchesGuardTemplate(cwd, GUARD_FILE, 'guard.ts')) {
    log('Custom guard helper needs manual review; client and server entries were left untouched.');
    return { ok: false, changed };
  }
  // In demo mode, keep the local sample rules active — don't bake a site UUID (which would make
  // the guard fetch live Patchstack for JavaScript rules instead of the bundled demo set).
  if (!opts.demo && bakeSiteUuid(cwd, GUARD_FILE)) changed.push(GUARD_FILE);
  try {
    if (start !== oldStart) {
      writeProjectFileSync(cwd, startPath, start);
      changed.push('src/start.ts');
    }
    if (client !== oldClient) {
      writeProjectFileSync(cwd, clientPath, client);
      changed.push('src/integrations/supabase/client.ts');
    }
  } catch (error) {
    if (start !== oldStart) writeProjectFileSync(cwd, startPath, oldStart);
    throw error;
  }
  log(
    opts.demo
      ? 'done — guard wired with the demo sample rules (blocks by default). Set PATCHSTACK_MODE=dry-run for log-only.'
      : 'done — guard wired and always-on (blocks by default). Set PATCHSTACK_MODE=dry-run for log-only.',
  );
  return { ok: true, changed: [...new Set(changed)] };
}

function verify(cwd: string): VerifyResult {
  const guardPath = join(cwd, GUARD_FILE);
  const clientPath = join(cwd, 'src/integrations/supabase/client.ts');
  const startPath = join(cwd, 'src/start.ts');
  const guard = existsSync(guardPath) ? read(guardPath) : '';
  const client = existsSync(clientPath) ? read(clientPath) : '';
  const start = existsSync(startPath) ? read(startPath) : '';
  const ts = sourceCompiler(cwd);
  // A middleware block whose import is gone, or is there twice, does not run.
  const sound = ts ? soundSource(ts, 'start.ts', start) : null;

  const checks = [
    { label: 'guard.ts scaffolded', ok: guard.length > 0, hint: 'run `patchstack-connect protect`' },
    { label: 'guard helper implementation verified', ok: matchesGuardTemplate(cwd, GUARD_FILE, 'guard.ts'), ...(usesConnect(guardPath) ? { repair: 'leave' as const } : {}), hint: 'preserved custom helpers require manual review before redirecting browser traffic' },
    ...(guard.length > 0 ? missingRules(cwd, 'src/integrations/patchstack/rules.json') : []),
    { label: 'Supabase browser traffic tunnels through the guard', optional: true, repair: 'add' as const, ok: !!ts && client.includes('x-ps-target') && patchClient(ts, client) === client, hint: 'requests and server functions are screened without it; run `patchstack-connect protect` to re-patch src/integrations/supabase/client.ts, or screen Supabase on its own side' },
    { label: 'request middleware defined + registered', ok: !!ts && sound !== null && registered(ts, sound, 'requestMiddleware', 'patchstackGuard'), hint: 'run `patchstack-connect protect` to re-patch src/start.ts' },
    { label: 'server-function middleware defined + registered', ok: !!ts && sound !== null && registered(ts, sound, 'functionMiddleware', 'patchstackFunctionGuard'), hint: 'run `patchstack-connect protect` to re-patch src/start.ts' },
  ];
  return { wired: checks.every((c) => c.ok || c.optional), checks };
}

export const tanstackSupabaseAdapter: Adapter = {
  name: 'tanstack-supabase',
  label: 'TanStack Start + Supabase',
  detect,
  wire,
  verify,
};
