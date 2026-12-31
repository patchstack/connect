// Adapter: vinext, the Next.js API built by Vite into a Cloudflare Worker. It may list `next`, but Next.js
// neither builds nor serves it, so the Next.js config wrapper and proxy do nothing here. The guard wraps
// the Worker's Fetch handler: the module the Worker config's `main` names, or, where `main` is vinext's
// own handler, a `worker/index.ts` that `protect` writes in front of it.

import { existsSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type * as tsType from 'typescript';
import { bakeSiteUuid, hasDependency, log, read, templatesDir } from '../util.js';
import type { Adapter, VerifyResult, WireOptions, WireResult } from '../types.js';
import { copyProjectFileSync, ensureProjectDirectorySync, writeProjectFileSync } from '../../../safe-file.js';
import { recordRulesFile } from '../rules-record.js';
import { followGuard, soundSource, type GuardImport } from '../sound-source.js';
import { parsedSource, sourceCompiler, type Compiler } from '../syntax.js';
import { matchesGuardTemplate, usesConnect } from '../template-match.js';
import { stripComments } from '../source-scope.js';
import { installTemplate } from '../template-upgrade.js';
import { readWorkerMain } from './tanstack.js';

const GUARD = 'patchstack/guard.ts';
const RULES = 'patchstack/rules.json';
/** The Worker entry `protect` writes where `main` is vinext's own handler. */
const CREATED = 'worker/index.ts';
const PACKAGE_HANDLER = 'vinext/server/fetch-handler';
const CREATED_SOURCE = `// Written by patchstack-connect protect: vinext's Worker entry, with the Patchstack guard in front of it.
import handler from "${PACKAGE_HANDLER}";
import { protectFetch } from "../patchstack/guard";

export * from "${PACKAGE_HANDLER}";
export default { ...handler, fetch: protectFetch(handler.fetch.bind(handler)) };
`;
const VITE_CONFIGS = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts'];
const WRANGLER_CONFIGS = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];
const WRAPPER = 'patchstackWorker';

type Main = { file: string; value: string; start: number; end: number };

/**
 * The Worker's `main`: the one string `main` property in the Vite config (the Cloudflare plugin's inline
 * `config`), else the one in the wrangler config. Null where neither names one, or the Vite config more
 * than one.
 */
function workerMain(cwd: string, ts: Compiler): Main | null {
  const vite = VITE_CONFIGS.find((name) => existsSync(join(cwd, name)));
  if (vite) {
    const tree = parsedSource(ts, vite, read(join(cwd, vite)));
    if (!tree) return null;
    const found: tsType.StringLiteralLike[] = [];
    const visit = (node: tsType.Node): void => {
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === 'main'
        && ts.isStringLiteralLike(node.initializer)) found.push(node.initializer);
      ts.forEachChild(node, visit);
    };
    visit(tree);
    if (found.length > 1) return null;
    const literal = found[0];
    if (literal) return { file: vite, value: literal.text, start: literal.getStart(tree), end: literal.end };
  }
  const wrangler = WRANGLER_CONFIGS.find((name) => existsSync(join(cwd, name)));
  const main = wrangler ? readWorkerMain(cwd, wrangler, read(join(cwd, wrangler))) : null;
  return wrangler && main ? { file: wrangler, ...main } : null;
}

/** The project file a `main` names, or null where it names a package. */
function mainFile(value: string): string | null {
  return /^\.{0,2}\//.test(value) ? value.replace(/^\.\//, '') : null;
}

function guardSpecifier(file: string): string {
  const path = relative(dirname(file), 'patchstack/guard').split('\\').join('/');
  return path.startsWith('.') ? path : `./${path}`;
}

/** The managed block: the guard's import and the wrapper `export default` is passed through. */
function block(file: string): string {
  const typed = /\.[cm]?tsx?$/.test(file);
  const signature = typed
    ? `function ${WRAPPER}<W extends { fetch(request: Request, ...args: unknown[]): Response | Promise<Response> }>(worker: W): W`
    : `function ${WRAPPER}(worker)`;
  return [
    '// #region patchstack (managed by patchstack-connect protect — do not edit)',
    `import { protectFetch } from "${guardSpecifier(file)}";`,
    `${signature} {`,
    `  return { ...worker, fetch: protectFetch(worker.fetch.bind(worker)) }${typed ? ' as W' : ''};`,
    '}',
    '// #endregion patchstack',
  ].join('\n');
}

const guardImport = (file: string): GuardImport => ({ names: ['protectFetch'], specifier: guardSpecifier(file), guard: /patchstack\/guard$/ });

/** The entry without the half of the wiring a rewrite or a merge kept, so all of it goes in again: the block, or the call alone. */
function withoutHalf(ts: Compiler, file: string, source: string): string {
  const managed = block(file);
  const tree = parsedSource(ts, file, source);
  const call = tree ? exportAssignment(ts, tree)?.expression : undefined;
  if (!tree || !call) return source;
  const called = ts.isCallExpression(call) && call.expression.getText(tree) === WRAPPER && call.arguments.length === 1;
  if (source.includes(managed)) return called ? source : source.includes(`\n${managed}`) ? source.replace(`\n${managed}`, () => '') : source.replace(`${managed}\n`, () => '');
  return called && !source.includes(`function ${WRAPPER}`) ? source.slice(0, call.getStart(tree)) + call.arguments[0]!.getText(tree) + source.slice(call.end) : source;
}

function exportAssignment(ts: Compiler, tree: tsType.SourceFile): tsType.ExportAssignment | null {
  const exports = tree.statements.filter(ts.isExportAssignment);
  return exports.length === 1 && !exports[0]!.isExportEquals ? exports[0]! : null;
}

/** The Worker entry with its default export passed through the guard. Null where it has no `export default`. */
export function wrapWorkerEntry(ts: Compiler, file: string, source: string): string | null {
  const tree = parsedSource(ts, file, source);
  if (!tree || /\bprotectFetch\b/.test(source)) return null;
  const exported = exportAssignment(ts, tree);
  if (!exported) return null;
  const expression = exported.expression;
  let out = source.slice(0, expression.getStart(tree)) + `${WRAPPER}(${expression.getText(tree)})` + source.slice(expression.end);
  const at = tree.statements.filter(ts.isImportDeclaration).at(-1)?.end ?? 0;
  out = out.slice(0, at) + (at === 0 ? '' : '\n') + block(file) + (at === 0 ? '\n' : '') + out.slice(at);
  return soundSource(ts, file, out, source) ? out : null;
}

/** The entry without what `protect` added; null where it is not exactly that. */
export function unwrapWorkerEntry(ts: Compiler, file: string, source: string): string | null {
  const managed = block(file);
  if (!source.includes(managed)) return null;
  const tree = parsedSource(ts, file, source);
  const call = tree ? exportAssignment(ts, tree)?.expression : undefined;
  if (!tree || !call || !ts.isCallExpression(call) || call.expression.getText(tree) !== WRAPPER || call.arguments.length !== 1) return null;
  let plain = source.slice(0, call.getStart(tree)) + call.arguments[0]!.getText(tree) + source.slice(call.end);
  plain = plain.includes(`\n${managed}`) ? plain.replace(`\n${managed}`, '') : plain.replace(`${managed}\n`, '');
  return wrapWorkerEntry(ts, file, plain) === source ? plain : null;
}

/**
 * On removal: the entry `protect` wrote goes, with `main` set back to vinext's handler; an entry of the
 * app's own is unwrapped. Each file changed or removed, and what is left to the hand.
 */
export function unwireVinext(cwd: string): { changed: string[]; removed: string[]; manual: string[] } {
  const result = { changed: [] as string[], removed: [] as string[], manual: [] as string[] };
  const ts = hasDependency(cwd, 'vinext') ? sourceCompiler(cwd) : null;
  const main = ts && workerMain(cwd, ts);
  const file = main && mainFile(main.value);
  if (!ts || !main || !file || !existsSync(join(cwd, file))) return result;
  const source = read(join(cwd, file));
  if (file === CREATED && source === CREATED_SOURCE) {
    rmSync(join(cwd, CREATED));
    const config = read(join(cwd, main.file));
    writeProjectFileSync(cwd, join(cwd, main.file), config.slice(0, main.start) + JSON.stringify(PACKAGE_HANDLER).replace(/"/g, config[main.start] === "'" ? "'" : '"') + config.slice(main.end));
    result.removed.push(CREATED);
    result.changed.push(main.file);
    return result;
  }
  if (!source.includes(`function ${WRAPPER}`)) return result;
  const plain = unwrapWorkerEntry(ts, file, source);
  if (plain === null) result.manual.push(`${file}: take out the \`#region patchstack\` block and the \`${WRAPPER}(…)\` around the default export by hand`);
  else {
    writeProjectFileSync(cwd, join(cwd, file), plain);
    result.changed.push(file);
  }
  return result;
}

function detect(cwd: string): boolean {
  return hasDependency(cwd, 'vinext');
}

function wire(cwd: string, opts: WireOptions): WireResult {
  const ts = sourceCompiler(cwd);
  const main = ts && workerMain(cwd, ts);
  if (!ts || !main) {
    log('vinext: the Worker entry (`main` in the Cloudflare plugin config in the Vite config, or in the wrangler config) could not be read; wrap its Fetch handler with `protectFetch` from patchstack/guard.ts by hand.');
    return { ok: false, changed: [] };
  }
  const own = mainFile(main.value);
  if (own === null && main.value !== PACKAGE_HANDLER) {
    log(`vinext: the Worker runs \`${main.value}\` (\`main\` in ${main.file}); wrap its Fetch handler with \`protectFetch\` from patchstack/guard.ts by hand.`);
    return { ok: false, changed: [] };
  }
  if (own === null && existsSync(join(cwd, CREATED))) {
    log(`vinext: ${CREATED} is there, and the Worker does not run it: point \`main\` in ${main.file} at it, wrap its Fetch handler with \`protectFetch\` from patchstack/guard.ts, and run protect again.`);
    return { ok: false, changed: [] };
  }
  const file = own ?? CREATED;
  if (own !== null && !existsSync(join(cwd, own))) {
    log(`vinext: the Worker entry ${own} (\`main\` in ${main.file}) is not there.`);
    return { ok: false, changed: [] };
  }
  const previous = own !== null ? read(join(cwd, own)) : null;
  // Moved to another folder, an entry keeps an import that names the guard from the old one.
  const kept = previous === null ? null : followGuard(ts, cwd, file, previous, guardImport(file));
  const wired = kept !== null && (kept === CREATED_SOURCE || unwrapWorkerEntry(ts, file, kept) !== null);
  const next = kept === null ? CREATED_SOURCE : wired ? kept : wrapWorkerEntry(ts, file, withoutHalf(ts, file, kept));
  if (next === null) {
    log(`vinext: ${file} has no \`export default\` this can wrap, or already uses protectFetch; wrap its Fetch handler with \`protectFetch\` from patchstack/guard.ts by hand.`);
    return { ok: false, changed: [] };
  }
  const changed: string[] = [];
  ensureProjectDirectorySync(cwd, join(cwd, 'patchstack'));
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
  if (next !== previous) {
    ensureProjectDirectorySync(cwd, join(cwd, dirname(file)));
    writeProjectFileSync(cwd, join(cwd, file), next);
    changed.push(file);
  }
  if (own === null) {
    const config = read(join(cwd, main.file));
    const quote = config[main.start] === "'" ? "'" : '"';
    writeProjectFileSync(cwd, join(cwd, main.file), config.slice(0, main.start) + `${quote}./${CREATED}${quote}` + config.slice(main.end));
    changed.push(main.file);
    log(`vinext: the Worker now runs ${CREATED} (\`main\` in ${main.file}), vinext's handler with the guard in front of it.`);
  }
  log(`vinext: the Worker entry ${file} screens every request and response; the Next.js config wrapper and proxy are not used, as Next.js does not build this app.`);
  return { ok: true, changed: [...new Set(changed)] };
}

/** Whether the app's own entry passes requests to the guard in a shape of its own, and what it uses of ours is all there. */
function byHand(ts: Compiler | null, cwd: string, file: string, source: string): boolean {
  return !!ts && /\bprotectFetch\s*\(/.test(stripComments(source)) && soundSource(ts, file, source) !== null
    && followGuard(ts, cwd, file, source, guardImport(file)) === source && withoutHalf(ts, file, source) === source;
}

function verify(cwd: string): VerifyResult {
  const ts = sourceCompiler(cwd);
  const main = ts && workerMain(cwd, ts);
  const file = main ? mainFile(main.value) : null;
  const source = file && existsSync(join(cwd, file)) ? read(join(cwd, file)) : null;
  const entry = !!ts && !!file && source !== null && (source === CREATED_SOURCE || unwrapWorkerEntry(ts, file, source) !== null);
  const checks = [
    { label: 'guard scaffolded and unchanged', ok: matchesGuardTemplate(cwd, GUARD, 'fetch-guard.ts') && existsSync(join(cwd, RULES)),
      ...(usesConnect(join(cwd, GUARD)) && existsSync(join(cwd, RULES)) ? { repair: 'leave' as const } : {}), hint: 'run `patchstack-connect protect`' },
    { label: `the Worker entry passes requests through the guard (${file ?? 'main'})`, ok: entry, ...(source !== null && byHand(ts, cwd, file!, source) ? { repair: 'leave' as const } : {}), hint: main ? `run \`patchstack-connect protect\`; the Worker runs \`${main.value}\` (\`main\` in ${main.file})` : 'no Worker `main` found in the Vite or wrangler config' },
  ];
  return { wired: checks.every((c) => c.ok), checks };
}

export const vinextAdapter: Adapter = {
  name: 'vinext',
  label: 'vinext (Cloudflare Worker)',
  detect,
  wire,
  verify,
};
