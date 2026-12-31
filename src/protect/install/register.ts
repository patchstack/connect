// Shared "register-into-app" wiring for adapters whose framework exposes a mutable app instance you
// hook a guard onto (Express `app.use`, Fastify `app.register`, NestJS `app.use` on main.ts). Scaffold
// the guard, then register it after a parsed app-initialization or body-parser statement.

import { existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { read, log } from './util.js';
import { nodeRunsTypeScript } from './node-typescript.js';
import { nodeLoadsRules } from './json-imports.js';
import { missingRules } from './seam.js';
import { genericDir, guardIsImported, scaffoldGeneric } from './generic.js';
import { findAppInstance, importSpecifier, type AppInstance } from './find-app.js';
import {
  isTopLevelLine,
  inSameBlockAfter,
  parses,
  stripComments,
  maskStringContents,
  moduleKindOf,
  resolvesToGuardModule,
} from './source-scope.js';
import type { WireOptions, WireResult, VerifyResult } from './types.js';
import { writeProjectFileSync } from '../../safe-file.js';
import { parsedSource, sourceCompiler, statementPosition, type Compiler } from './syntax.js';
import { followGuard, soundSource } from './sound-source.js';
import { matchesGuardTemplate, usesConnect } from './template-match.js';
import { guardInsertLine, hoistGuardBinding, loadsBeforeGuard } from './guard-first.js';
import { guardInstallsHooks } from './probes.js';
import { instrumentedOnDisk } from '../../probes/disk.js';

/**
 * A route or router registration — `app.get(...)`, `app.post(...)`, `app.use('/path', router)`.
 *
 * Used to answer the question verification was not asking: not "is the guard after the body parser" but
 * "is it before every route". A route registered above the guard is served without it, and the guard being
 * correctly placed relative to the parser says nothing about that.
 */
const routeRegistration = (appVar: string) =>
  new RegExp(
    `^\\s*${appVar}\\.(?:get|post|put|patch|delete|head|options|all|route)\\(|` +
      `^\\s*${appVar}\\.use\\(\\s*(?:['"\`]|[\\w$]+(?:\\.[\\w$]+)*\\s*[,\\)])`,
    'm',
  );

/**
 * Route lines that come before `guardIndex`, if any.
 *
 * Both prefixed and bare router mounts count. An identifier passed to `app.use` can be a router, so it
 * cannot safely be treated as a non-terminating middleware merely because the prefix is absent. A
 * statement that matches `anchor` (a path-scoped body parser, `app.use('/api', express.json())`) is not a
 * route: it registers no handler. Neither is `app.use(name)` or `app.use('/path', name)` for a name in
 * `passThrough`: a function known to hand every request on, or a rate limiter.
 */
export function routesBefore(
  source: string,
  appVar: string,
  guardIndex: number,
  anchor?: RegExp,
  passThrough?: ReadonlySet<string>,
): number[] {
  if (guardIndex < 0) return [];
  const pattern = routeRegistration(appVar);
  const bareUse = new RegExp(`^\\s*${appVar}\\.use\\(\\s*(?:(['"\`])[^'"\`]*\\1\\s*,\\s*)?([A-Za-z_$][\\w$]*)\\s*\\)`);
  const lines = source.split('\n');

  return lines
    .map((line, index) => ({ line, index }))
    .filter(({ line, index }) => index < guardIndex && pattern.test(line) && !(anchor && anchoredAt(lines, index, anchor)))
    .filter(({ line }) => !passThrough?.has(bareUse.exec(line)?.[2] ?? ''))
    .map(({ index }) => index + 1); // 1-based, for a message a person reads
}

/** The spec's pass-through middleware names for this file; none when no parser is available to prove any. */
function passThroughIn(cwd: string, spec: RegisterSpec, fileRel: string, source: string): ReadonlySet<string> {
  const compiler = spec.passThrough ? sourceCompiler(cwd) : null;
  return compiler && spec.passThrough ? spec.passThrough(compiler, fileRel, source) : new Set();
}

/** How far below a statement's first line an anchor may still be matched: one `app.use(...)` call. */
const ANCHOR_SPAN = 40;

/**
 * Does the statement starting on line `index` match `anchor`? Read from that line onwards, so a call that
 * spans several lines is matched whole; the anchor itself decides where the call ends.
 */
function anchoredAt(lines: string[], index: number, anchor: RegExp): boolean {
  return anchor.test(lines.slice(index, index + ANCHOR_SPAN).join('\n'));
}

/** Where a route or middleware sits above the guard: the same advice is right for both. */
function earlyRouteAdvice(lines: number[], call: string): string {
  const one = lines.length === 1;
  return `the guard must be registered before line${one ? '' : 's'} ${lines.join(', ')}: move \`${call}\` and your body parser above ${one ? 'it' : 'them'}, or move ${one ? 'it' : 'them'} below the guard`;
}

export interface RegisterSpec {
  appRe: RegExp; // matches the app-instance line; MUST capture the app var in group 1
  guardTemplate: string; // guard template scaffolded as src/patchstack/guard.ts
  /** Optional JavaScript templates for apps that execute their source files directly. */
  guardTemplateEsm?: string;
  guardTemplateCjs?: string;
  importName: string; // named export the entry imports from the guard
  call: (appVar: string) => string; // the registration statement, e.g. `${v}.use(patchstackMiddleware);`
  /** Prefer a registration anchor after app creation, such as Express's JSON body parser. */
  callAfter?: (appVar: string) => RegExp;
  /** Scaffold but leave the app untouched when the preferred anchor is absent. */
  requireCallAfter?: boolean;
  /**
   * The source (comments removed) registers nothing the anchor stands for, so there is nothing to wait
   * for: the registration goes straight after the app instance, and counts as ordered there.
   */
  withoutAnchor?: (code: string, cwd: string) => boolean;
  /**
   * Rewrite the source so the anchor stands in a statement of its own, when it shares one with handlers
   * the guard must come before. Returns null when there is nothing it can safely rewrite.
   */
  isolateAnchor?: (compiler: Compiler, file: string, source: string, appVar: string) => string | null;
  /** Names declared in the file that hand every request on, so registering one above the guard is no route. */
  passThrough?: (compiler: Compiler, file: string, source: string) => ReadonlySet<string>;
  label: string; // human label for logs / verify checks, e.g. 'Express app'
  manualHint: string; // guidance when no app-instance site is found
  /** The entry to wire, where it is not the file `findAppInstance` picks by `appRe`. */
  find?: (cwd: string) => AppInstance | null;
  /**
   * The `appRe` line opens a function whose first parameter is the app (a plugin the framework's own CLI
   * loads): the registration goes first in that function's body, not after the line.
   */
  callInside?: boolean;
}

const REGION = '// #region patchstack (managed by patchstack-connect protect — do not edit)';

interface GuardTarget {
  template: string;
  file: string;
  importLine: (name: string, specifier: string) => string;
  preserveExtension: boolean;
}

function guardTarget(cwd: string, entryRel: string, spec: RegisterSpec): GuardTarget {
  if (/\.cjs$/.test(entryRel) || (/\.js$/.test(entryRel) && packageType(cwd) !== 'module')) {
    if (spec.guardTemplateCjs) {
      return {
        template: spec.guardTemplateCjs,
        file: 'guard.cjs',
        importLine: (name, target) => `const { ${name} } = require("${target}");`,
        preserveExtension: true,
      };
    }
  } else if (/\.(?:js|mjs)$/.test(entryRel) && spec.guardTemplateEsm) {
    return {
      template: spec.guardTemplateEsm,
      file: entryRel.endsWith('.mjs') ? 'guard.mjs' : 'guard.js',
      importLine: (name, target) => `import { ${name} } from "${target}";`,
      preserveExtension: true,
    };
  }

  // An ES module package resolves an import only with its extension: `.js`, which TypeScript, tsx, ts-node and
  // Bun map to the `.ts` guard, or `.ts` where Node runs the TypeScript itself (a script runs `node x.ts`) or
  // the entry's own relative imports name it.
  const esm = packageType(cwd) === 'module';
  const nodeTs = nodeRunsTypeScript(cwd, entryRel);
  const tsImports = nodeTs || (esm && /\bfrom\s+["']\.{1,2}\/[^"']+\.ts["']/.test(read(join(cwd, entryRel))));
  return {
    template: spec.guardTemplate,
    file: 'guard.ts',
    importLine: (name, target) => `import { ${name} } from "${esm && !tsImports ? target.replace(/\.ts$/, '.js') : target}";`,
    preserveExtension: esm || nodeTs,
  };
}

function packageType(cwd: string): string | undefined {
  try {
    return JSON.parse(read(join(cwd, 'package.json'))).type;
  } catch {
    return undefined;
  }
}

/**
 * Whether this entry file really has the guard wired, and which half is missing if not.
 *
 * Answered on comment-stripped source, because a comment is the cheapest way to put a name in a file
 * without running anything — and the name being present is what made an unwired file read as wired, both
 * to the installer (which then declined to edit it) and to `--check` (which then reported protection).
 *
 * The two halves have different scope rules. The IMPORT must be at module scope, or the name is undefined
 * where the registration runs. The REGISTRATION must be in the same block as the app instance — not at
 * module scope, because some frameworks only have an app inside an async bootstrap function.
 */
interface WiringState {
  importAtTopLevel: boolean;
  callInAppScope: boolean;
  /** The registration is after the anchor the guard needs (a body parser), when the spec names one. */
  ordered: boolean;
  callIndex: number;
  appIndex: number;
}

/** Where the guard was scaffolded, and which file is being asked about — needed to resolve a specifier. */
interface GuardLocation {
  cwd: string;
  /** Repo-relative directory holding the scaffolded guard, e.g. `src/patchstack`. */
  guardDir: string;
}

function wiringState(
  source: string,
  spec: RegisterSpec,
  appVar: string,
  fileRel: string,
  guard: GuardLocation,
): WiringState {
  const code = stripComments(source); // newline-preserving, so these indices are the file's own
  // Same length as `code`, so the two split into matching lines. Strings are blanked because a literal is
  // a place to put code-shaped text that never runs, and the checks below search text.
  const masked = maskStringContents(code);
  const lines = code.split('\n');
  const maskedLines = masked.split('\n');
  const call = spec.call(appVar);

  const callIndex = maskedLines.findIndex((line) => line.includes(call));
  const importIndex = maskedLines.findIndex((line, index) =>
    bindsGuard(lines[index] ?? '', line, spec.importName, call, fileRel, guard),
  );
  const appIndex = maskedLines.findIndex((line) => spec.appRe.test(line));
  const anchor = spec.callAfter ? spec.callAfter(appVar) : null;
  const anchorIndex = anchor ? maskedLines.reduce((last, _line, index) => anchoredAt(maskedLines, index, anchor) ? index : last, -1) : -1;

  return {
    importAtTopLevel: (importIndex !== -1 && isTopLevelLine(code, importIndex)) || importsGuard(source, spec.importName, fileRel, guard),
    callInAppScope: callIndex !== -1 && (spec.callInside
      ? appIndex !== -1 && (callIndex === appIndex + 1 || inSameBlockAfter(code, appIndex + 1, callIndex))
      : inSameBlockAfter(code, appIndex, callIndex)),
    ordered: anchor && !(anchorIndex === -1 && spec.withoutAnchor?.(code, guard.cwd)) ? anchorIndex !== -1 && callIndex > anchorIndex : callIndex !== -1,
    callIndex,
    appIndex,
  };
}

/** Whether a top-level statement binds the guard's name from the guard module, whatever shares its line or splits it over several. */
function importsGuard(source: string, importName: string, fileRel: string, guard: GuardLocation): boolean {
  if (!source.includes(importName)) return false;
  const ts = sourceCompiler(guard.cwd);
  const tree = ts && parsedSource(ts, fileRel, source);
  if (!ts || !tree) return false;
  return tree.statements.some((node) => {
    if (ts.isImportDeclaration(node)) {
      const names = node.importClause?.namedBindings;
      return !node.importClause?.isTypeOnly && !!names && ts.isNamedImports(names)
        && names.elements.some((element) => !element.isTypeOnly && element.name.text === importName)
        && ts.isStringLiteral(node.moduleSpecifier) && namesGuardModule(node.moduleSpecifier.text, fileRel, guard);
    }
    return ts.isVariableStatement(node) && node.declarationList.declarations.some(({ name, initializer }) =>
      ts.isObjectBindingPattern(name) && name.elements.some((element) => ts.isIdentifier(element.name) && element.name.text === importName)
      && !!initializer && ts.isCallExpression(initializer) && initializer.expression.getText(tree) === 'require'
      && !!initializer.arguments[0] && ts.isStringLiteralLike(initializer.arguments[0]) && namesGuardModule(initializer.arguments[0].text, fileRel, guard));
  });
}

/**
 * Does this line bind the guard's name FROM the guard module?
 *
 * Three things have to hold, and each of them was a way to pass without a guard.
 *
 * The DECLARATION has to create a local binding. `export { patchstackMiddleware } from './guard'` names the
 * symbol and re-exports it; it binds nothing in this module, so the registration below it throws on the
 * first request while the text reads as wired.
 *
 * The name alone is not the module: a local file that happens to export `patchstackMiddleware` binds the
 * same identifier and screens nothing. So the specifier is resolved against the file being edited.
 *
 * And the module has to be a guard, not merely something inside the guard's directory —
 * `./patchstack/rules.json` resolves in there and exports no middleware. It has to be one of the files the
 * scaffolder writes, and that file has to exist: which extension the guard got depends on the entry's
 * module format, and a second server in this project may not share it, so all four are candidates and the
 * filesystem decides which one is really there.
 *
 * `maskedLine` is what the shape is matched against, so a string cannot look like a declaration; `line` is
 * the real text, which is where the specifier is read from.
 */
function bindsGuard(
  line: string,
  maskedLine: string,
  importName: string,
  call: string,
  fileRel: string,
  guard: GuardLocation,
): boolean {
  if (!maskedLine.includes(importName) || maskedLine.includes(call)) return false;
  // `export ... from` re-exports the symbol and binds nothing here, so the registration below it would
  // throw on the first request. `export const x = require(...)` does bind, and is accepted.
  if (/^\s*export\b[^=]*\bfrom\b/.test(maskedLine)) return false;
  if (!/^\s*(?:import\b|(?:export\s+)?(?:const|let|var)\s+[^=]+=\s*require\()/.test(maskedLine)) return false;

  const specifier = /(['"`])([^'"`]*)\1/.exec(line)?.[2];
  if (specifier === undefined || specifier === '') return false;

  return namesGuardModule(specifier, fileRel, guard);
}

/**
 * Does this specifier name the guard, and would this file's own loader find it there?
 *
 * Strict about extensions here, unlike the generic scaffold: the register-based adapters write a specifier
 * matched to the entry's module format, so anything else in the file is a hand-edit — and a hand-edit that
 * names something the loader will not look for is a `MODULE_NOT_FOUND` at boot, not a wired guard.
 */
function namesGuardModule(specifier: string, fileRel: string, guard: GuardLocation): boolean {
  const kind = moduleKindOf(fileRel, packageType(guard.cwd) === 'module');
  return resolvesToGuardModule(specifier, {
    fromFile: join(guard.cwd, fileRel),
    guardDir: resolve(join(guard.cwd, guard.guardDir)),
    // Node running the TypeScript itself resolves as it does for JavaScript: the file named, nothing guessed.
    kind: kind === 'ts' && nodeRunsTypeScript(guard.cwd, fileRel) ? 'esm' : kind,
    strictExtensions: true,
  });
}

/**
 * Where Node runs the TypeScript itself, an import of the `.ts` guard as `guard.js` or `guard` (as an earlier
 * version wrote it) cannot load, and the app stops at start. Such a specifier is made to name `guard.ts`.
 */
function nameTsGuard(cwd: string, fileRel: string, source: string, guardDir: string): string {
  if (!/\.(?:ts|mts)$/.test(fileRel) || !nodeRunsTypeScript(cwd, fileRel)) return source;
  const guard = resolve(join(cwd, guardDir, 'guard'));
  if (!existsSync(`${guard}.ts`) || existsSync(`${guard}.js`)) return source;
  const from = dirname(join(cwd, fileRel));
  return source.replace(/(\bfrom\s*|\bimport\s*\(\s*)(["'])([^"'\n]+)\2/g, (whole, lead: string, quote: string, specifier: string) => {
    if (!specifier.startsWith('.')) return whole;
    const target = resolve(from, specifier);
    if (target !== guard && target !== `${guard}.js`) return whole;
    return `${lead}${quote}${specifier.replace(/\.js$/, '')}.ts${quote}`;
  });
}

export function wireRegister(cwd: string, opts: WireOptions, spec: RegisterSpec): WireResult {
  const entry = spec.find ? spec.find(cwd) : findAppInstance(cwd, spec.appRe);
  if (!entry) {
    const { changed } = scaffoldGeneric(cwd, opts, spec.guardTemplate);
    log(`${spec.label} not located — scaffolded guard; ${spec.manualHint}`);
    return { ok: true, changed };
  }

  if (entry.others.length > 0) {
    log(
      `${entry.others.map((other) => other.relPath).join(', ')} also start${entry.others.length === 1 ? 's' : ''} a server — wired ${entry.relPath} only; ${spec.manualHint} there too`,
    );
  }

  const target = guardTarget(cwd, entry.relPath, spec);
  const { changed, dir } = scaffoldGeneric(cwd, opts, target.template, target.file, entry.relPath);

  if (!matchesGuardTemplate(cwd, `${dir}/${target.file}`, target.template)) {
    log(`${dir}/${target.file} needs manual review; the existing helper and ${entry.relPath} were left untouched.`);
    return { ok: false, changed };
  }

  const p = join(cwd, entry.relPath);
  let s = read(p);
  const compiler = sourceCompiler(cwd);
  if (!compiler || !parsedSource(compiler, entry.relPath, s)) {
    log(`${entry.relPath} left untouched: a working TypeScript parser is required for source edits; ${spec.manualHint}`);
    return { ok: false, changed };
  }
  const named = nameTsGuard(cwd, entry.relPath, s, dir);
  if (named !== s && parsedSource(compiler, entry.relPath, named)) {
    writeProjectFileSync(cwd, p, named, { encoding: 'utf8' });
    s = named;
    changed.push(entry.relPath);
    log(`${entry.relPath}: the guard's import now names guard.ts, the file Node loads when it runs the TypeScript itself`);
  }
  const importLine = target.importLine(
    spec.importName,
    importSpecifier(entry.relPath, `${dir}/${target.file}`, target.preserveExtension),
  );
  // An entry moved to another folder keeps an import that names the guard from the old one.
  const followed = followGuard(compiler, cwd, entry.relPath, s, { names: [spec.importName], specifier: /["']([^"']+)["']/.exec(importLine)![1]!, guard: /patchstack\/guard(?:\.[cm]?[jt]s)?$/ });
  if (followed !== s && soundSource(compiler, entry.relPath, followed, s)) {
    writeProjectFileSync(cwd, p, followed, { encoding: 'utf8' });
    s = followed;
    changed.push(entry.relPath);
    log(`${entry.relPath}: the guard's import now names ${dir}/${target.file} from where the file is`);
  }
  const state = wiringState(s, spec, entry.appVar, entry.relPath, { cwd, guardDir: dir });
  const isGuard = (specifier: string): boolean => namesGuardModule(specifier, entry.relPath, { cwd, guardDir: dir });
  if (state.importAtTopLevel && state.callInAppScope) {
    // An entry wired before the guard went first, or by hand, carries its binding below other imports. It
    // is moved up, alone; the registration and everything else stay where they are.
    const hoisted = hoistGuardBinding(compiler, entry.relPath, s, isGuard);
    if (hoisted.kind === 'moved') {
      writeProjectFileSync(cwd, p, hoisted.source, { encoding: 'utf8' });
      if (parses(p) === false) {
        writeProjectFileSync(cwd, p, s, { encoding: 'utf8' });
        log(`${entry.relPath}: moving the guard's import to the top would not parse — left as it was`);
      } else {
        changed.push(entry.relPath);
        log(`${entry.relPath}: moved the guard's import above the app's other imports`);
      }
    } else if (hoisted.kind === 'unmovable') {
      log(`${entry.relPath}: the guard's import could not be moved safely — move it above the app's other imports by hand`);
    }
    // Wired, but not necessarily in the right place. The guard reads a parsed body, so a registration above
    // the parser screens an empty one — and there is no safe automatic repair for a line somebody else may
    // have written, so it is named rather than moved, and not called wired.
    log(
      state.ordered
        ? `${entry.relPath} already wired`
        : `${entry.relPath} has the guard registered before the body parser, where it cannot read the body — move \`${spec.call(entry.appVar).trim()}\` below the parser`,
    );
    return { ok: true, changed };
  }
  // Half of the wiring present is not wiring. It happens: an interrupted install, a hand-edit that moved
  // one line, a merge that kept one side. Treating the name as proof of the whole thing is what let setup
  // decline to finish the job while reporting success, so the missing half is added and the other left alone.
  if (state.importAtTopLevel || state.callInAppScope) {
    log(
      `${entry.relPath} has the guard ${state.importAtTopLevel ? 'imported but not registered' : 'registered but not imported'} — completing it`,
    );
  }

  const requiredAnchor = spec.callAfter?.(entry.appVar);
  const anchored = (text: string): boolean => {
    const textLines = text.split('\n');
    const appIdx = textLines.findIndex((line) => spec.appRe.test(line));
    return !requiredAnchor || textLines.some((_line, index) => index > appIdx && anchoredAt(textLines, index, requiredAnchor));
  };
  // `source` is what gets patched: the file as written, or with the anchor moved into its own statement.
  let source = s;
  const anchorless = !anchored(source) && spec.withoutAnchor?.(stripComments(source), cwd) === true;
  if (spec.requireCallAfter && !anchored(source) && !anchorless) {
    const isolated = state.callInAppScope ? null : spec.isolateAnchor?.(compiler, entry.relPath, source, entry.appVar);
    if (!isolated || !anchored(isolated) || !parsedSource(compiler, entry.relPath, isolated)) {
      log(`${entry.relPath} body-parser anchor not found — scaffolded guard; ${spec.manualHint}`);
      return { ok: true, changed };
    }
    source = isolated;
  }

  const lines = source.split('\n');

  // The guard binding has to land at MODULE scope. A `require()` inside a helper reads the same as one at
  // the top of the file, and a binding placed after it exists only inside that helper — while the
  // registration statement below stays top level and refers to a name that is not there.
  //
  // And it goes FIRST, above the app's other imports: the guard applies its probe rules as it loads, and a
  // package loaded above it has run its load-time code before they apply (see guard-first.ts).
  if (!state.importAtTopLevel) {
    const tree = parsedSource(compiler, entry.relPath, source);
    if (!tree) return { ok: false, changed };
    lines.splice(guardInsertLine(compiler, tree), 0, importLine);
  } else {
    const hoisted = hoistGuardBinding(compiler, entry.relPath, source, isGuard);
    if (hoisted.kind === 'moved') lines.splice(0, lines.length, ...hoisted.source.split('\n'));
  }

  // Recomputed after the insert, because the import line shifted everything below it.
  const appIdx = lines.findIndex((l) => spec.appRe.test(l));
  if (appIdx !== -1 && !state.callInAppScope && spec.callInside) {
    lines.splice(appIdx + 1, 0, `  ${REGION}`, `  ${spec.call(entry.appVar)}`, '  // #endregion patchstack');
  } else if (appIdx !== -1 && !state.callInAppScope) {
    const preferred = spec.callAfter?.(entry.appVar);
    const preferredIdx = preferred
      ? lines.reduce((last, _line, index) => index > appIdx && anchoredAt(lines, index, preferred)
        && inSameBlockAfter(lines.join('\n'), appIdx, index) ? index : last, -1)
      : -1;
    const callIdx = preferredIdx === -1 ? appIdx : preferredIdx;
    if (spec.requireCallAfter && preferredIdx === -1 && !anchorless) return { ok: false, changed };
    const current = lines.join('\n');
    const statement = statementPosition(compiler, entry.relPath, current, callIdx, preferredIdx === -1 ? spec.appRe : preferred!);
    if (statement === null) return { ok: false, changed };
    const { start, end } = statement;
    const tail = current.slice(end);
    const trailingComment = /^[ \t]*\/\//.test(tail);
    const insertion = trailingComment ? current.indexOf('\n', end) : end;
    const position = insertion === -1 ? current.length : insertion;
    // End the statement explicitly before inserting; a following `(` must not trigger ASI continuation.
    const separator = current.slice(0, end).trimEnd().endsWith(';') ? '' : ';';
    const prefix = current.slice(current.lastIndexOf('\n', start - 1) + 1, start).trim();
    const updated = current.slice(0, start) + (prefix ? '\n' : '') + current.slice(start, end) + separator + current.slice(end, position)
      + '\n' + REGION + '\n' + spec.call(entry.appVar) + '\n// #endregion patchstack\n' + current.slice(position);
    lines.splice(0, lines.length, ...updated.split('\n'));
  }

  const patched = lines.join('\n');
  if (!soundSource(compiler, entry.relPath, patched, s)) {
    log(`${entry.relPath} would not parse after patching, or uses a name this adds — left untouched; ${spec.manualHint}`);
    return { ok: false, changed };
  }
  writeProjectFileSync(cwd, p, patched, { encoding: 'utf8' });

  // Said at install time, because this is the moment somebody is looking. The guard goes after the body
  // parser — it reads the parsed body — so a route registered above that parser cannot be covered by moving
  // the guard, only by moving the route.
  if (spec.callAfter) {
    const guardIndex = lines.findIndex((line) => line.includes(spec.call(entry.appVar)));
    const early = routesBefore(
      patched,
      entry.appVar,
      guardIndex,
      spec.callAfter(entry.appVar),
      passThroughIn(cwd, spec, entry.relPath, patched),
    );
    if (early.length > 0) {
      log(
        `${entry.relPath}: ${early.length} route or middleware registration${early.length === 1 ? '' : 's'} run before the guard ` +
          `and ${early.length === 1 ? 'is' : 'are'} not screened — ${earlyRouteAdvice(early, spec.call(entry.appVar).trim())}.`,
      );
    }
  }

  // Then check the file we just wrote. An edit that leaves an entry point unparseable takes the whole app
  // down, and it is our edit — so it is reverted and reported rather than left for the next `npm start`.
  const parsed = parses(p);
  if (parsed === false) {
    writeProjectFileSync(cwd, p, s, { encoding: 'utf8' });
    log(`${entry.relPath} would not parse after patching — reverted; ${spec.manualHint}`);
    return { ok: true, changed };
  }

  changed.push(entry.relPath);
  log(`patched ${entry.relPath} (${spec.call(entry.appVar).trim()})`);
  return { ok: true, changed: [...new Set(changed)] };
}

/**
 * Is this server fully guarded — bound from the guard module, registered on its own app, in the right
 * order, with no route above it?
 *
 * The same question for a second server as for the wired one. Answering it from a filename alone was the
 * gap: an import with no registration under it satisfied a check that could only look for a binding.
 */
function serverIsGuarded(
  cwd: string,
  spec: RegisterSpec,
  server: { relPath: string; appVar: string },
  guardDir: string,
): boolean {
  const target = guardTarget(cwd, server.relPath, spec);
  if (!matchesGuardTemplate(cwd, `${guardDir}/${target.file}`, target.template)) return false;
  const source = read(join(cwd, server.relPath));
  const state = wiringState(source, spec, server.appVar, server.relPath, { cwd, guardDir });
  if (!state.importAtTopLevel || !state.callInAppScope || !state.ordered) return false;

  if (!spec.callAfter) return true;
  const passThrough = passThroughIn(cwd, spec, server.relPath, source);

  return routesBefore(source, server.appVar, state.callIndex, spec.callAfter(server.appVar), passThrough).length === 0;
}

export function verifyRegister(cwd: string, spec: RegisterSpec): VerifyResult {
  const dir = genericDir(cwd);
  const entry = spec.find ? spec.find(cwd) : findAppInstance(cwd, spec.appRe);
  const target = entry ? guardTarget(cwd, entry.relPath, spec) : null;
  const scaffolded = target ? existsSync(join(cwd, dir, target.file)) : false;
  const helperVerified = !!target && matchesGuardTemplate(cwd, `${dir}/${target.file}`, target.template);
  const entrySource = entry ? read(join(cwd, entry.relPath)) : '';
  const state = entry
    ? wiringState(entrySource, spec, entry.appVar, entry.relPath, { cwd, guardDir: dir })
    : { importAtTopLevel: false, callInAppScope: false, ordered: false, callIndex: -1, appIndex: -1 };
  const wired = state.importAtTopLevel && state.callInAppScope && state.ordered;
  const rulesLoad = target?.file === 'guard.ts' ? nodeLoadsRules(cwd, `${dir}/${target.file}`, entry?.relPath) : null;

  // "After the parser" was the only ordering checked, and it is only half the question. A route registered
  // above the guard is served without it, so reporting the app fully wired would name protection that this
  // route does not have.
  const early = spec.callAfter && entry
    ? routesBefore(entrySource, entry.appVar, state.callIndex, spec.callAfter(entry.appVar), passThroughIn(cwd, spec, entry.relPath, entrySource))
    : [];
  const noEarlyRoutes = early.length === 0;

  // A project can start more than one server, and a guard on one is not a guard on the other. Each is asked
  // the whole question, so a second server that imports the guard without registering it is not counted.
  const unguarded = (entry?.others ?? [])
    .filter((other) => !serverIsGuarded(cwd, spec, other, dir))
    .map((other) => other.relPath);

  // Wired in another file or by hand, the guard is not for `protect` to add a second time. A file that starts
  // a server of its own guards that one, not this; one that only creates an app may be mounted here.
  const guardPath = target ? join(cwd, dir, target.file) : '';
  const others = new Set((entry?.others ?? []).map((other) => join(cwd, other.relPath)));
  const importedOutside = (skip: (file: string, source: string) => boolean) => guardIsImported(cwd, guardPath, spec.importName, skip);
  const byHand = scaffolded && !(state.importAtTopLevel && state.callInAppScope) && importedOutside((file) => others.has(file));
  const onAnotherApp = byHand && entry !== null && !importedOutside((file, source) => file !== join(cwd, entry.relPath) && spec.appRe.test(source));
  // The guard's load-time hooks add probes only to what runs after them: a package the entry requires or
  // imports above the guard runs without any where no install or build step added them (in an ES module
  // entry, a CommonJS package imported below the guard is compiled after it). Only where the hooks run
  // (probes set up, nothing instrumented on disk).
  const compiler = entry && state.importAtTopLevel && guardInstallsHooks(cwd) && !instrumentedOnDisk(cwd)
    ? sourceCompiler(cwd)
    : null;
  const notFirst = compiler !== null && entry !== null
    && loadsBeforeGuard(compiler, entry.relPath, entrySource, (specifier) => namesGuardModule(specifier, entry.relPath, { cwd, guardDir: dir }));

  return {
    wired: scaffolded && helperVerified && wired && noEarlyRoutes && unguarded.length === 0 && rulesLoad?.ok !== false,
    checks: [
      { label: `${spec.label} guard scaffolded`, ok: scaffolded, hint: 'run `patchstack-connect protect`' },
      { label: 'guard helper implementation verified', ok: helperVerified, ...(scaffolded && usesConnect(guardPath) ? { repair: 'leave' as const } : {}), hint: 'preserved custom helpers require manual review of their exports and request/response screening' },
      ...(rulesLoad ? [rulesLoad] : []),
      ...(scaffolded ? missingRules(cwd, `${dir}/rules.json`) : []),
      { label: `guard registered on the ${spec.label}`, ok: wired, ...(onAnotherApp ? { repair: 'warn' as const } : byHand ? { repair: 'leave' as const } : state.importAtTopLevel && state.callInAppScope ? { repair: 'warn' as const } : {}), hint: onAnotherApp ? `${entry.relPath} creates an app without the guard — ${spec.manualHint}` : spec.manualHint },
      ...(entry && entry.others.length > 0
        ? [
            {
              label: 'every server in this project has a guard',
              ok: unguarded.length === 0,
              repair: 'warn' as const,
              hint:
                unguarded.length === 0
                  ? 'nothing to do'
                  : `${unguarded.join(', ')} start${unguarded.length === 1 ? 's' : ''} a server without one — ${spec.manualHint} there`,
            },
          ]
        : []),
      ...(spec.callAfter
        ? [
            {
              label: 'every route registered after the guard',
              ok: noEarlyRoutes,
              repair: 'warn' as const,
              warning: `routes registered above the guard in ${entry?.relPath} are not covered`,
              hint: noEarlyRoutes
                ? 'nothing to do'
                : earlyRouteAdvice(early, entry ? spec.call(entry.appVar).trim() : ''),
            },
          ]
        : []),
      ...(notFirst && entry
        ? [{
          group: 'probes' as const,
          label: `the guard is the first import in ${entry.relPath}`,
          ok: false,
          deploy: true as const,
          hint: `packages ${entry.relPath} loads above the guard get no probes from its load-time hooks; run \`npx @patchstack/connect protect\`, which moves the guard's import first`,
        }]
        : []),
    ],
  };
}
