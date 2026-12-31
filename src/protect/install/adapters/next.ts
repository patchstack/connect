import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { createRequire } from 'node:module';
import { bakeSiteUuid, hasDependency, read, log, templatesDir } from '../util.js';
import type { Adapter, WireOptions, WireResult, VerifyResult } from '../types.js';
import { copyProjectFileSync, ensureProjectDirectorySync, writeProjectFileSync } from '../../../safe-file.js';
import { composeNextMiddleware, composeNextRoute, nextCompiler, nextProbesScoped, nextRouteKeptWired, nextRouteStatic, nextRoutingKey, nextSourceWired, scopeNextProbes, standardNextRouting, unwrapStaticNextRoute, NEXT_MARKER, NEXT_PROXY_STUB, ROUTE_MARKER, type StaticByDefault } from './next-source.js';
import { installTemplate } from '../template-upgrade.js';
import { mendGuardImport, soundSource } from '../sound-source.js';
import { stripComments } from '../source-scope.js';
import { parsedSource } from '../syntax.js';
import { recordRulesFile } from '../rules-record.js';
import { buildsWithoutServer } from '../../../architecture.js';

function middlewareInfo(cwd: string) {
  const candidates = entryFiles(cwd);
  const name = (nextMajor(cwd) ?? 0) >= 16 ? 'proxy' : 'middleware';
  const relFile = candidates.find(rel => existsSync(join(cwd, rel)))
    ?? (existsSync(join(cwd, 'src')) ? `src/${name}.ts` : `${name}.ts`);
  return { relFile, relDir: dirname(relFile), exists: existsSync(join(cwd, relFile)) };
}

function nextMajor(cwd: string): number | null {
  try {
    const file = createRequire(join(cwd, 'package.json')).resolve('next/package.json');
    return Number(JSON.parse(read(file)).version.split('.')[0]);
  } catch {
    try {
      const pkg = JSON.parse(read(join(cwd, 'package.json')));
      const version = pkg.dependencies?.next ?? pkg.devDependencies?.next;
      const match = typeof version === 'string' && /^[~^]?(\d+)\./.exec(version);
      return match ? Number(match[1]) : null;
    } catch { return null; }
  }
}

function entryFiles(cwd: string): string[] {
  return ['middleware.ts', 'middleware.js', 'src/middleware.ts', 'src/middleware.js',
    'proxy.ts', 'proxy.js', 'src/proxy.ts', 'src/proxy.js'].filter(file => existsSync(join(cwd, file)));
}

function entryProblem(cwd: string): string | null {
  const files = entryFiles(cwd);
  if (files.length > 1) return `multiple Next.js middleware/proxy entries (${files.join(', ')}); select one manually`;
  if (files.some(file => /proxy\.[jt]s$/.test(file)) && (nextMajor(cwd) ?? 0) < 16) return `${files.join(', ')} requires a verified Next.js 16+ installation`;
  return null;
}

function paths(cwd: string) {
  const mw = middlewareInfo(cwd);
  const ext = mw.relFile.endsWith('.js') ? 'js' : 'ts';
  return { ...mw, rules: join(mw.relDir, 'patchstack.rules.json'), guard: join(mw.relDir, `patchstack.next.${ext}`) };
}

function importFrom(file: string, guard: string): string {
  const rel = relative(dirname(file), guard).replace(/\\/g, '/').replace(/\.ts$/, '');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

function routes(cwd: string): { files: string[]; incomplete: boolean } {
  const files: string[] = [];
  let incomplete = false;
  let visited = 0;
  const walk = (rel: string) => {
    if (++visited > 5000) { incomplete = true; return; }
    const full = join(cwd, rel);
    if (lstatSync(full).isSymbolicLink()) { incomplete = true; return; }
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      if (entry.name.startsWith('_') || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (entry.isSymbolicLink()) { incomplete = true; continue; }
      const child = join(rel, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && /^route\.(?:tsx?|jsx?)$/.test(entry.name)) files.push(child);
    }
  };
  for (const root of ['app', 'src/app']) {
    if (!existsSync(join(cwd, root))) continue;
    if (root.startsWith('src/') && lstatSync(join(cwd, 'src')).isSymbolicLink()) { incomplete = true; continue; }
    try { walk(root); } catch { incomplete = true; }
  }
  return { files: files.sort(), incomplete };
}

/** The App Router route handlers `protect` wires, wherever they are, with `/` separators. */
export function nextRouteFiles(cwd: string): string[] {
  return routes(cwd).files.map((file) => file.split(sep).join('/'));
}

/** Whether a GET that reads nothing of the request is static: before Next.js 15, with Cache Components, and in a static export. */
function staticByDefault(cwd: string): StaticByDefault {
  const configs = ['js', 'mjs', 'ts', 'cjs'].map((ext) => join(cwd, `next.config.${ext}`)).filter((file) => existsSync(file)).map((file) => read(file));
  if (configs.some((text) => /\boutput\b["']?\s*:\s*["'`]export["'`]/.test(text))) return 'export';
  return (nextMajor(cwd) ?? 0) < 15 || configs.some((text) => /\b(?:cacheComponents|dynamicIO)\b(?!["']?\s*:\s*false)/.test(text));
}

/** The route files that other source of the app imports (a test, a helper), read by their import paths alone. */
function importedRoutes(cwd: string, files: string[]): Set<string> {
  const known = new Map(files.map((file) => [file.replace(/\\/g, '/').replace(/\.[jt]sx?$/, ''), file]));
  const found = new Set<string>();
  let visited = 0;
  const walk = (rel: string) => {
    if (++visited > 5000) return;
    for (const entry of readdirSync(join(cwd, rel), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const child = join(rel, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) {
        for (const [, path] of read(join(cwd, child)).matchAll(/["']([^"'\n]*\/route)(?:\.[jt]sx?)?["']/g)) {
          // A path of its own folder, or behind an alias (`@/app/…`): the part after the alias names the file.
          const name = path!.startsWith('.') ? join(dirname(child), path!).replace(/\\/g, '/') : path!.replace(/^[^/]*\//, '');
          for (const [route, file] of known) if (route === name || (!path!.startsWith('.') && route.endsWith(`/${name}`))) found.add(file);
        }
      }
    }
  };
  if (known.size > 0) try { walk('.'); } catch { /* What was read so far. */ }
  return found;
}

/** The route handlers that carry our wrapper: it reads the request, which a static export refuses. */
export function wiredNextRoutes(cwd: string): string[] {
  return nextRouteFiles(cwd).filter((file) => read(join(cwd, file)).includes(ROUTE_MARKER));
}

/**
 * What the Next.js config says about routing, read without running it. `custom`: it names an option that
 * changes the paths middleware sees (URL-normalization overrides and custom routing need framework-specific
 * review before widening). `unreadable`: it names none, but is not a plain literal (a plugin wraps it, or
 * it takes values from elsewhere), so what it ends up with is not established. Null: a plain config.
 */
function nextRouting(cwd: string, ts: NonNullable<ReturnType<typeof nextCompiler>>): { kind: 'custom'; file: string; key: string } | { kind: 'unreadable'; file: string } | null {
  let unreadable: string | null = null;
  for (const ext of ['js', 'mjs', 'ts', 'cjs']) {
    const name = `next.config.${ext}`;
    const file = join(cwd, name);
    if (!existsSync(file)) continue;
    const source = read(file);
    if (standardNextRouting(ts, file, source)) continue;
    const key = nextRoutingKey(ts, file, source);
    if (key !== null) return { kind: 'custom', file: name, key };
    unreadable ??= name;
  }
  return unreadable === null ? null : { kind: 'unreadable', file: unreadable };
}

function customRouting(cwd: string, ts: NonNullable<ReturnType<typeof nextCompiler>>): boolean {
  return nextRouting(cwd, ts)?.kind === 'custom';
}

const routingReview = (file: string) =>
  `${file} is not a plain object this can read without running it (a plugin wraps it, or it takes values from elsewhere): check by hand that it does not set basePath, i18n, skipMiddlewareUrlNormalize, skipProxyUrlNormalize or pageExtensions, which change the paths the middleware sees`;

function sharedGuardPresent(file: string): boolean {
  if (!existsSync(file)) return false;
  const source = stripComments(read(file));
  return source.includes('export async function getPatchstackProtection')
    && source.includes('export async function screenPatchstackResponse')
    && source.includes('import { createProtection } from "@patchstack/connect/protect"');
}

/** The source with the generated import made whole (see `mendGuardImport`), where the helper has every name it uses. */
function mended(cwd: string, ts: NonNullable<ReturnType<typeof nextCompiler>>, file: string, source: string, guard: string): string {
  const out = mendGuardImport(ts, cwd, file, source, { names: GUARD_EXPORTS, specifier: importFrom(file, guard), guard: /patchstack\.next(?:\.js)?$/ });
  const helper = existsSync(join(cwd, guard)) ? read(join(cwd, guard)) : null;
  const added = GUARD_EXPORTS.filter((name) => out.split(name).length > source.split(name).length);
  return added.every((name) => helper === null || new RegExp(`export (?:async )?function ${name}\\b`).test(helper)) ? out : source;
}
const GUARD_EXPORTS = ['getPatchstackProtection', 'screenPatchstackRequest', 'screenPatchstackResponse', 'forwardPatchstackScreened'];

/** Whether only some of the wiring is left in a file: an import nothing uses or that finds nothing, or a use without the import. */
function halfWired(cwd: string, ts: NonNullable<ReturnType<typeof nextCompiler>>, file: string, source: string, guard: string): boolean {
  return GUARD_EXPORTS.some((name) => source.includes(name))
    && (soundSource(ts, file, source) === null || mended(cwd, ts, file, source, guard) !== source);
}

/** Whether the middleware `protect` writes as a whole file still screens every request: read from its code, not its comments. */
function generatedMiddleware(ts: ReturnType<typeof nextCompiler>, file: string, source: string): boolean {
  const tree = ts && parsedSource(ts, file, source);
  if (!ts || !tree) {
    const code = stripComments(source);
    return ['await protection.fetchGuard()(request)', 'if (blocked) return blocked', 'matcher: "/:path*"'].every((part) => code.includes(part));
  }
  const found = new Set<string>();
  const visit = (node: import('typescript').Node): void => {
    if (ts.isAwaitExpression(node) && node.getText(tree) === 'await protection.fetchGuard()(request)') found.add('screens');
    if (ts.isIfStatement(node) && /^if \(blocked\) return blocked\b/.test(node.getText(tree))) found.add('refuses');
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === 'matcher' && ts.isStringLiteral(node.initializer) && node.initializer.text === '/:path*') found.add('matches');
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found.size === 3;
}

function hasScreenedMarker(source: string): boolean {
  return /export (?:async )?function screenPatchstackRequest\b/.test(source) && /export function forwardPatchstackScreened\b/.test(source);
}

function wire(cwd: string, opts: WireOptions): WireResult {
  const problem = entryProblem(cwd);
  if (problem) {
    log(`Next.js entries left untouched: ${problem}. Do not add middleware alongside a proxy.`);
    return { ok: false, changed: [] };
  }
  const templates = templatesDir();
  const mw = paths(cwd);
  ensureProjectDirectorySync(cwd, join(cwd, mw.relDir));
  const changed: string[] = [];
  if (opts.demo || !existsSync(join(cwd, mw.rules))) {
    copyProjectFileSync(cwd, join(templates, opts.demo ? 'demo-rules.json' : 'rules.json'), join(cwd, mw.rules));
    recordRulesFile(cwd, join(cwd, mw.rules));
    changed.push(mw.rules);
  }
  const ts = nextCompiler(cwd);
  const guardPath = join(cwd, mw.guard);
  const guardConflict = existsSync(guardPath) && !sharedGuardPresent(guardPath);
  const ensureGuard = () => {
    if (existsSync(guardPath)) {
      if (mw.guard.endsWith('.ts') && installTemplate(cwd, mw.guard, 'next-guard.ts')) changed.push(mw.guard);
      return;
    }
    const source = read(join(templates, 'next-guard.ts'));
    writeProjectFileSync(cwd, guardPath, mw.guard.endsWith('.js')
      ? ts!.transpileModule(source, { compilerOptions: { target: ts!.ScriptTarget.ES2022, module: ts!.ModuleKind.ESNext } }).outputText
      : source);
    if (!opts.demo) bakeSiteUuid(cwd, mw.guard);
    changed.push(mw.guard);
  };

  // An unchanged older helper is upgraded first, so new wiring can use the screened marker. A customised
  // one keeps its exports, and new wiring then screens in both middleware and route handlers, as before.
  if (existsSync(guardPath) && !guardConflict && mw.guard.endsWith('.ts') && installTemplate(cwd, mw.guard, 'next-guard.ts')) changed.push(mw.guard);
  const marked = !existsSync(guardPath) || hasScreenedMarker(read(guardPath));
  const written = mw.exists ? read(join(cwd, mw.relFile)) : '';
  const existing = ts && mw.exists && !guardConflict ? mended(cwd, ts, mw.relFile, written, mw.guard) : written;
  if (!mw.exists) {
    if (/proxy\.[jt]s$/.test(mw.relFile)) {
      const composed = ts && !guardConflict && composeNextMiddleware(ts, mw.relFile, NEXT_PROXY_STUB, importFrom(mw.relFile, mw.guard), marked);
      if (!composed) return {ok:false,changed};
      ensureGuard();
      writeProjectFileSync(cwd, join(cwd, mw.relFile), composed);
    } else copyProjectFileSync(cwd, join(templates, 'next-middleware.ts'), join(cwd, mw.relFile));
    if (!opts.demo) bakeSiteUuid(cwd, mw.relFile);
    changed.push(mw.relFile);
    log(`scaffolded ${mw.relFile} (request-phase guard)`);
  } else if (existing.includes(NEXT_MARKER) || existing.includes('#region patchstack-next (')) {
    if (existing.includes('#region patchstack-next (') && installTemplate(cwd, mw.relFile, 'next-middleware.ts')) changed.push(mw.relFile);
    // Wired before its body ran as a probe request: now run as one, so a probe rule can block in it.
    const scoped = ts && !guardConflict && existing.includes(NEXT_MARKER) ? scopeNextProbes(ts, mw.relFile, existing, importFrom(mw.relFile, mw.guard), false) : null;
    if (scoped) {
      writeProjectFileSync(cwd, join(cwd, mw.relFile), scoped);
      changed.push(mw.relFile);
      log(`${mw.relFile}: the middleware now runs as a probe request`);
    } else if (existing !== written) {
      writeProjectFileSync(cwd, join(cwd, mw.relFile), existing);
      changed.push(mw.relFile);
      log(`${mw.relFile}: put the guard's import back`);
    } else log(`${mw.relFile} already has a Patchstack guard — left as-is`);
    if (ts && existing.includes(NEXT_MARKER)) ensureGuard();
  } else {
    const composed = ts && !guardConflict && !customRouting(cwd, ts) && composeNextMiddleware(ts, mw.relFile, existing, importFrom(mw.relFile, mw.guard), marked);
    if (composed) {
      ensureGuard();
      writeProjectFileSync(cwd, join(cwd, mw.relFile), composed);
      changed.push(mw.relFile);
      log(`composed ${mw.relFile}: request guard first; existing middleware keeps its original matcher scope`);
    } else {
      // Wired by hand around the helper, which is then all that can be missing.
      if (ts && !existsSync(guardPath) && /["']\.\/patchstack\.next(?:\.js)?["']/.test(written)) ensureGuard();
      log(`left ${mw.relFile} untouched: middleware/export/matcher shape needs manual integration${ts ? '' : ' (install typescript to enable source-aware composition)'}. Add a guard before application middleware and preserve its routing scope; protect --check reports this gap.`);
    }
  }

  const routing = ts ? nextRouting(cwd, ts) : null;
  if (routing?.kind === 'unreadable') log(`the guard's catch-all matcher assumes standard routing: ${routingReview(routing.file)}`);
  const inventory = routes(cwd);
  const byDefault = staticByDefault(cwd);
  const imported = importedRoutes(cwd, inventory.files);
  for (const file of inventory.files) {
    const text = read(join(cwd, file));
    const source = ts && !guardConflict ? mended(cwd, ts, file, text, mw.guard) : text;
    if (source.includes(ROUTE_MARKER)) {
      if (ts) ensureGuard();
      const freed = ts && !guardConflict && !opts.repair ? unwrapStaticNextRoute(ts, file, source, importFrom(file, mw.guard), marked, byDefault) : null;
      if (freed) {
        writeProjectFileSync(cwd, join(cwd, file), freed);
        changed.push(file);
        log(`${file}: took the guard off what Next.js serves as static, which it kept from being static`);
        continue;
      }
      const scoped = ts && !guardConflict ? scopeNextProbes(ts, file, source, importFrom(file, mw.guard), true, byDefault) : null;
      if (scoped) {
        writeProjectFileSync(cwd, join(cwd, file), scoped);
        changed.push(file);
        log(`${file}: the handler now runs as a probe request`);
      } else if (source !== text) {
        writeProjectFileSync(cwd, join(cwd, file), source);
        changed.push(file);
        log(`${file}: put the guard's import back`);
      }
      if (ts && nextRouteKeptWired(ts, file, scoped ?? source, byDefault)) {
        log(`${file} keeps its guard, and so runs on every request: if Next.js should serve it as static, add \`export const dynamic = "force-static"\` and run protect again`);
      }
      continue;
    }
    const composed = ts && !guardConflict && /\.(?:ts|js)$/.test(file)
      && composeNextRoute(ts, file, source, importFrom(file, mw.guard), marked, { staticByDefault: byDefault, imported: imported.has(file) });
    const still = ts && !composed ? nextRouteStatic(ts, file, source, byDefault) : null;
    if (still) {
      log(still === 'declared'
        ? `left ${file} as it is: Next.js serves it as static, which reading the request would end; the middleware screens its requests`
        : `left ${file} as it is: it may be static, which reading the request would end; the middleware screens its requests. If it runs on every request (something it calls reads cookies or headers), add \`export const dynamic = "force-dynamic"\` and run protect again to wire it`);
    } else if (composed) {
      ensureGuard();
      writeProjectFileSync(cwd, join(cwd, file), composed);
      changed.push(file);
      const uncached = /\bexport const revalidate\s*=\s*[1-9]/.test(source) ? '; it runs on every request, whatever its `revalidate` says' : '';
      log(`wired ${file} (request checks + response filtering)${uncached}`);
    } else {
      log(`left ${file} untouched: wrap its request and final Response manually; protect --check reports this response-filtering gap.`);
    }
  }
  if (guardConflict) log(`${mw.guard} already exists but is not a recognized helper — left untouched; resolve the filename conflict before integrating handlers.`);
  if (inventory.incomplete) log('App Router inventory was incomplete — review skipped paths manually.');
  log('Next middleware cannot inspect downstream response bodies. Route-handler filtering does not cover rendered pages, Server Actions, or Pages API routes. Keep Next.js patched: a middleware bypass also bypasses a middleware guard.');
  return { ok: true, changed: [...new Set(changed)] };
}

function verify(cwd: string): VerifyResult {
  const problem = entryProblem(cwd);
  if (problem) return {
    wired: false,
    checks: [{ label: 'Next.js request entry needs review', ok: false, hint: problem }],
  };
  const mw = paths(cwd);
  const ts = nextCompiler(cwd);
  const source = mw.exists ? read(join(cwd, mw.relFile)) : '';
  const shared = sharedGuardPresent(join(cwd, mw.guard));
  const legacy = source.includes('#region patchstack-next (') && generatedMiddleware(ts, mw.relFile, source);
  const code = stripComments(source);
  const routing = ts ? nextRouting(cwd, ts) : null;
  const composed = ts && shared && routing?.kind !== 'custom' && nextSourceWired(ts, mw.relFile, source, importFrom(mw.relFile, mw.guard));
  const present = !!(legacy || composed);
  const rulesPresent = existsSync(join(cwd, mw.rules));
  const inventory = routes(cwd);
  const byDefault = staticByDefault(cwd);
  const missing = inventory.files.filter(file => !(ts && shared
    && nextSourceWired(ts, file, read(join(cwd, file)), importFrom(file, mw.guard), true, byDefault)));
  const still = ts ? inventory.files.filter(file => !missing.includes(file) && nextRouteStatic(ts, file, read(join(cwd, file)), byDefault)) : [];
  const wrappedStatic = ts && shared ? inventory.files.filter(file => !still.includes(file)
    && unwrapStaticNextRoute(ts, file, read(join(cwd, file)), importFrom(file, mw.guard), hasScreenedMarker(read(join(cwd, mw.guard))), byDefault) !== null) : [];
  // What is left of the wiring in these is no gap to accept: a handler can fail, or answer unscreened.
  const partly = ts ? missing.filter(file => halfWired(cwd, ts, file, read(join(cwd, file)), mw.guard)) : [];
  // A wired handler whose body does not run as a probe request only reports a probe rule's match where no
  // Node server seam is around it (an edge route, the middleware).
  const unscoped = ts ? [...(composed ? [mw.relFile] : []), ...inventory.files.filter(file => !missing.includes(file))]
    .filter(file => !nextProbesScoped(ts, file, read(join(cwd, file)), file !== mw.relFile, byDefault)) : [];
  // The middleware screens every request; route files add response filtering on top. A route file this
  // could not compose is a gap in that extra coverage, reported, and not a reason to call the app unguarded.
  return {
    wired: present && rulesPresent,
    checks: [
      { label: 'Next middleware request guard has a catch-all matcher', ok: present,
        ...(mw.exists && (existsSync(join(cwd, mw.guard)) || !/patchstack\.next/.test(code)) && /patchstack\.next|@patchstack\/connect\/protect/.test(code)
          && !(ts && halfWired(cwd, ts, mw.relFile, source, mw.guard)) ? { repair: 'leave' as const } : {}),
        hint: routing?.kind === 'custom'
          ? `${routing.file} sets ${routing.key}, which changes the paths the middleware sees: wire the guard into ${mw.relFile} by hand for that routing`
          : mw.exists && !source.includes(NEXT_MARKER) && !source.includes('#region patchstack-next (')
            ? `${mw.relFile} has an export or matcher \`protect\` cannot compose, so running it again changes nothing: put the guard first in it by hand as AGENT-INSTALL.md's "Completing guard wiring" describes, with \`matcher: "/:path*"\` and the original matcher's scope as a test inside the function; or, where the matcher can be written as literal paths, \`/:path*\` or \`/((?!…).*)\`, write it so and run \`patchstack-connect protect\` again`
            : `run \`patchstack-connect protect\`; review any unsupported middleware shape in ${mw.relFile}` },
      ...(routing?.kind === 'unreadable'
        ? [{ label: 'Next.js config routing options read', ok: false, optional: true, hint: routingReview(routing.file) }]
        : []),
      { label: 'fallback rules co-located with the guard', ok: rulesPresent, hint: 'run `patchstack-connect protect`' },
      { label: `App Router request/response wiring: ${inventory.files.length - missing.length - still.length}/${inventory.files.length - still.length} route files${still.length ? `, and ${still.length} static, or that may be, left as they are` : ''}`,
        ok: missing.length === 0 && !inventory.incomplete, optional: true, repair: 'add',
        hint: `requests are screened by the middleware without it; run protect again after adding routes; manually integrate unsupported handlers: ${missing.join(', ') || 'inventory incomplete'}` },
      ...(wrappedStatic.length > 0 ? [{ label: 'static route handlers are left static', ok: false, optional: true,
        hint: `run \`patchstack-connect protect\` to take the guard off: ${wrappedStatic.join(', ')}` }] : []),
      ...(partly.length > 0
        ? [{ label: 'route handlers keep all of the guard they were given', ok: false, optional: true, repair: 'warn' as const,
          warning: `only part of the guard is left in ${partly.join(', ')}, which can fail or answer unscreened`,
          hint: `only part of the guard is left in ${partly.join(', ')}: put its import from patchstack.next back, or take out the rest of it, and run \`patchstack-connect protect\`` }]
        : []),
      { label: 'wired handlers run as probe requests, so a probe rule can block in them', ok: unscoped.length === 0, optional: true,
        hint: `run \`patchstack-connect protect\` to update: ${unscoped.join(', ')}` },
      { label: 'rendered pages, Server Actions and Pages API response filtering are not verified', ok: true, unverifiable: true,
        hint: 'middleware cannot screen the downstream response; use a supported server boundary or add response filtering to those handlers' },
      { label: 'live rule delivery and enforcement are not established by source inspection', ok: true, unverifiable: true,
        hint: 'inspect the running guard’s ruleSource and mode; a request reaching middleware does not prove rules were fetched, accepted, or enforced. Framework middleware bypasses require a patched Next.js or upstream protection.' },
    ],
  };
}

export const nextAdapter: Adapter = {
  name: 'nextjs', label: 'Next.js', detect: cwd => hasDependency(cwd, 'next') && !hasDependency(cwd, 'vinext') && buildsWithoutServer(cwd, 'nextjs') === null, wire, verify,
};
