import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ImportedPackage, ImportSite, TsModule } from './types.js';
import { npmPackageOf } from './bindings.js';
import { recognizedSinkKinds } from './sinks.js';

// The app's IMPORT inventory — "which packages does this code pull in", answered for every source file,
// not just the ones that hold an entry point.
//
// Why it is separate from sink collection: a sink is only recorded for the few API families the extractor
// models, and only inside a recognized handler. That makes sinks the wrong instrument for the question a
// vulnerability correlator actually asks — "does this app use package P at all?" — because P may be used
// heavily through an API we have no recognizer for, or from a file with no entry point in it. Answering
// that question from the sink list yields a confident "no", which is the worst possible wrong answer:
// it closes a real vulnerability as unreachable. So imports are collected on their own terms.
//
// Two fidelities, deliberately. Files with an entry-point signal are fully parsed anyway, so their imports
// come from the AST (specifiers AND bound names). The rest — most of a project — are only scanned for
// module specifiers, which is far cheaper than building a syntax tree for every file and is the half that
// matters for correlation. The mixed fidelity is reported per package as `namesComplete` rather than
// smoothed over.

/** A `compilerOptions.paths` entry: `"@/*"` is a prefix, `"foo"` matches only the specifier `foo`. */
export interface PathAlias {
  prefix: string;
  wildcard: boolean;
  inventoryOnly?: boolean;
  resolution?: { base: string; target: string };
}

function matchesAlias(specifier: string, alias: PathAlias): boolean {
  return alias.wildcard ? specifier.startsWith(alias.prefix) : specifier === alias.prefix;
}

/** One import edge as found in a single file. */
export interface RawImport {
  /** Module specifier exactly as written (`node:fs`, `lodash/merge`, `./db`). */
  specifier: string;
  /** Bound names: real named bindings, plus the markers `default`, `*`, `require`, `import()`. */
  names: string[];
  /** 1-based line of the import. */
  line?: number;
}

/** Cap per package: enough to point a reviewer at the usage, bounded so a big app can't bloat the map. */
const MAX_SITES = 5;

/**
 * A bare specifier that is a legal npm package name. Bare does NOT mean "package": every AI-built app
 * configures a path alias (`@/components` → `./src/components`), and those are the app's OWN code. Letting
 * them into the inventory is not cosmetic — each one lands in the "no recognized sink family" bucket and
 * inflates the count a reviewer reads as unanalysable dependencies.
 */
const NPM_NAME = /^(?:@[^/@\s~][^/@\s]*\/)?[^/@\s.~][^/@\s]*$/;
function isNpmPackageName(pkg: string): boolean {
  return pkg.startsWith('node:') || NPM_NAME.test(pkg);
}

/**
 * Path-alias prefixes declared in `tsconfig.json` / `jsconfig.json` (`compilerOptions.paths`). Best-effort
 * and deliberately shallow: `extends` chains and bundler-config aliases (a `vite.config.ts` `resolve.alias`
 * is code, not data) are not followed, so the name check above remains the backstop. Reads tolerantly —
 * these files routinely carry comments and trailing commas, which `JSON.parse` rejects.
 */
export function readPathAliases(cwd: string): PathAlias[] {
  const aliases: PathAlias[] = [];
  let primary = true;
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    let config: { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: Record<string, unknown> } };
    try {
      const raw = readFileSync(join(cwd, name), 'utf8');
      config = JSON.parse(stripJsonComments(raw));
    } catch {
      continue; // absent or unparseable: fall back to the name check
    }
    const baseUrl = config?.compilerOptions?.baseUrl;
    const base = typeof baseUrl === 'string' ? resolve(cwd, baseUrl)
      : baseUrl === undefined && config?.extends === undefined ? resolve(cwd) : undefined;
    for (const [key, paths] of Object.entries(config?.compilerOptions?.paths ?? {})) {
      if (key.startsWith('.')) continue; // a relative alias is already excluded as a non-package
      // The wildcard has to be carried, not flattened into a prefix: an alias `"foo"` covers the
      // specifier `foo` and nothing else, so prefix-matching it would also swallow the real npm
      // package `foobar`. Only `"foo/*"` is a prefix.
      const wildcard = key.endsWith('*');
      const prefix = wildcard ? key.slice(0, -1) : key;
      const alias: PathAlias = { prefix, wildcard, ...(!primary ? { inventoryOnly: true } : {}) };
      // A single explicit substitution is sufficient evidence to follow a handler into local source.
      if (primary && base && !prefix.includes('*') && Array.isArray(paths) && paths.length === 1
        && typeof paths[0] === 'string' && paths[0] !== '' && paths[0].split('*').length <= (wildcard ? 2 : 1)) {
        alias.resolution = { base, target: paths[0] };
      }
      aliases.push(alias);
    }
    primary = false;
  }
  return aliases;
}

export function resolvePathAlias(specifier: string, aliases: PathAlias[]): string | undefined {
  let best: PathAlias | undefined;
  for (const alias of aliases) {
    if (alias.inventoryOnly || !matchesAlias(specifier, alias)) continue;
    if (!alias.wildcard) { best = alias; break; }
    if (!best || alias.prefix.length > best.prefix.length) best = alias;
  }
  if (!best?.resolution) return undefined;
  const { base, target } = best.resolution;
  const suffix = specifier.slice(best.prefix.length);
  return resolve(base, target.replace('*', () => suffix));
}

function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') { out += next ?? ''; i++; continue; }
      if (c === quote) inString = false;
      continue;
    }
    if (c === '"' || c === "'") { inString = true; quote = c; out += c; continue; }
    if (c === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && next === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1'); // trailing commas
}

/**
 * Import edges from a parsed source file: `import`/`export … from`, `require(…)` and dynamic `import(…)`.
 * Relative specifiers are included here and filtered later — the caller decides what counts as a package,
 * and keeping the raw edge makes this function reusable and easy to test.
 */
export function collectFileImports(sf: any, ts: TsModule): RawImport[] {
  const found: RawImport[] = [];
  const lineOf = (node: any): number | undefined => {
    try {
      return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    } catch {
      return undefined;
    }
  };

  const visit = (node: any) => {
    // import x, { a as b }, * as ns from 'mod'   /   import 'mod'
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const names: string[] = [];
      const clause = node.importClause;
      if (clause?.name) names.push('default');
      const nb = clause?.namedBindings;
      if (nb) {
        if (ts.isNamespaceImport(nb)) names.push('*');
        else if (ts.isNamedImports(nb)) {
          // The EXPORTED name is what an advisory names; `import { merge as m }` is still `merge`.
          for (const el of nb.elements) names.push((el.propertyName ?? el.name).text);
        }
      }
      found.push({ specifier: node.moduleSpecifier.text, names, line: lineOf(node) });
    }
    // export { a } from 'mod' — an import edge that re-exports; the package is still pulled in.
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const names: string[] = [];
      const ec = node.exportClause;
      if (ec && ts.isNamedExports(ec)) for (const el of ec.elements) names.push((el.propertyName ?? el.name).text);
      else if (ec && ts.isNamespaceExport(ec)) names.push('*');
      else names.push('*'); // export * from 'mod'
      found.push({ specifier: node.moduleSpecifier.text, names, line: lineOf(node) });
    }
    // require('mod') and import('mod') — the call form carries no binding info at the call site, so the
    // marker name records HOW it was imported instead of inventing a binding.
    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isDynamic) && arg && ts.isStringLiteralLike(arg)) {
        found.push({ specifier: arg.text, names: [isRequire ? 'require' : 'import()'], line: lineOf(node) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * Module specifiers from raw text, without building a syntax tree — TypeScript's own pre-processor, the
 * same scan the compiler uses to discover a file's dependencies. Token-accurate (a specifier inside a
 * comment or string is not reported), and cheap enough to run over every file in a project.
 * Names are not recoverable this way; callers mark the result as name-incomplete.
 *
 * Returns **null** when the scan itself failed. That is deliberately distinct from an empty array: a file
 * we could not scan is not a file that imports nothing, and collapsing the two is what would let a server
 * conclude "package absent" from a gap in our own analysis.
 */
export function scanFileImports(text: string, ts: TsModule): RawImport[] | null {
  let refs: Array<{ fileName: string; pos: number }>;
  try {
    const pre = ts.preProcessFile(text, /* readImportFiles */ true, /* detectJavaScriptImports */ true);
    refs = pre.importedFiles ?? [];
  } catch {
    return null; // fail-open for the map, but the caller must record that the inventory is now partial
  }
  if (refs.length === 0) return [];
  const lineStarts = lineStartOffsets(text);
  return refs.map((r) => ({ specifier: r.fileName, names: [], line: lineAt(lineStarts, r.pos) }));
}

/**
 * Count imports whose module cannot be determined statically. Two shapes, one number — both feed
 * `coverage.importCoverageGaps.unresolvableImports`:
 *
 *   1. a COMPUTED specifier — `require(REGISTRY[kind])`, `import(name)`, `require("a" + b)`
 *   2. an ESCAPED loader — `const r = require`, `(require)(x)`, `module.exports = require`
 *
 * The second is reported at the escape rather than at the later call: once the loader is behind another
 * name, what it loads is unknowable here whether or not the argument is a literal.
 *
 * `scanFileImports` cannot see these. It reads `ts.preProcessFile(...).importedFiles`, which reports
 * resolved literal specifiers only — a computed specifier produces no entry at all, so the import is
 * not merely unrecorded, it is invisible. That matters because the inventory's contract says a
 * package's ABSENCE is evidence when `importsComplete` is true, and `require(REGISTRY[kind])` makes
 * absence unprovable while leaving every read-and-scan check satisfied.
 *
 * Tokenised rather than parsed: this runs on files deliberately kept out of the AST pass, so it must
 * stay at scanner cost. Tokenising (rather than a regex) is what keeps `// require(x)` in a comment
 * and `"require(y)"` in a string from counting — a text match would clear the completeness flag on
 * prose about `require`, which trades a false negative for a permanent false alarm.
 */
export function countUnresolvableImports(text: string, ts: TsModule): number {
  let scanner: any;
  try {
    scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ true, undefined, text);
  } catch {
    return 0; // fail-open: the caller already treats an unscannable file as incomplete
  }

  // `require` does NOT arrive as an identifier: TypeScript scans it as the contextual `RequireKeyword`
  // (it appears in `import x = require(…)`). Keying on the token TEXT with a kind allowlist covers both
  // spellings, and survives a TS version that classifies it differently — which is worth the small
  // looseness here, because the failure mode of a missed kind is a silent zero count, i.e. exactly the
  // false "complete" this function exists to prevent.
  const CALLEE_KINDS = new Set<number>([
    ts.SyntaxKind.Identifier,
    ts.SyntaxKind.RequireKeyword,
    ts.SyntaxKind.ImportKeyword,
  ].filter((k) => k !== undefined) as number[]);

  // Three tokens of history, because one is not enough to identify the callee. The token that decides
  // whether this is CommonJS `require` sits on a different side of the name in each form:
  //
  //   require(x)            callee is the previous token
  //   require?.(x)          `?.` sits BETWEEN the name and `(` — the callee is two back
  //   loader.require(x)     an app method that merely shares the name — `.` sits BEFORE the callee
  //   loader.require?.(x)   both at once, so the qualifier is three back
  //
  // Getting either direction wrong is a real failure, and they fail in opposite ways: missing the
  // optional form leaves `importsComplete` true over an unresolvable import, while counting a member
  // method makes it permanently false for an app that named a method `require` — which trains a reader
  // to ignore the field. Hence a qualifier check rather than a looser name match.
  const DOT_KINDS = new Set<number>([ts.SyntaxKind.DotToken, ts.SyntaxKind.QuestionDotToken]
    .filter((k) => k !== undefined) as number[]);

  interface Token { kind: number | undefined; text: string }
  const EMPTY: Token = { kind: undefined, text: '' };
  // Most recent first: history[0] is the token before the current one.
  const history: [Token, Token, Token] = [EMPTY, EMPTY, EMPTY];
  const remember = (kind: number, text: string): void => {
    history[2] = history[1];
    history[1] = history[0];
    history[0] = { kind, text };
  };

  /**
   * Did the token just before `next` leave a bare `require` unresolvable?
   *
   * Deliberately asked about `require` only. `import` is a keyword that legitimately appears without a
   * following paren in every ESM file (`import qs from "qs"`, `import.meta.url`), so the same rule there
   * would report a gap for ordinary static imports — the exact always-false flag the member-method guard
   * exists to prevent.
   */
  const escapedLoaderReference = (next: number): boolean => {
    const callee = history[0];
    const qualifier = history[1];

    if (callee.kind === undefined || !CALLEE_KINDS.has(callee.kind) || callee.text !== 'require') return false;
    // Someone's method named `require` — not the loader.
    if (qualifier.kind !== undefined && DOT_KINDS.has(qualifier.kind)) return false;

    // Called in place (`require(…)` / `require?.(…)`) is the resolvable form the rest of this function
    // judges, and `require.resolve` / `require.cache` reach a property of the loader without loading a
    // module at all. Anything else means the loader itself became a value.
    return next !== ts.SyntaxKind.OpenParenToken
      && next !== ts.SyntaxKind.QuestionDotToken
      && next !== ts.SyntaxKind.DotToken;
  };

  let count = 0;

  try {
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      const text = scanner.getTokenText();

      // `require` used as a VALUE rather than called in place: `const r = require`, `(require)(x)`,
      // `module.exports = require`. Once the loader is behind another name, resolving what it loads
      // needs dataflow this scan does not do — so the honest answer is that the inventory has a gap,
      // and the conservative one is the same answer. Counted at the ESCAPE, not at the later call:
      // whatever `r(…)` loads is unknowable from here, literal argument or not.
      if (escapedLoaderReference(token)) count++;

      if (token !== ts.SyntaxKind.OpenParenToken) {
        remember(token, text);
        continue;
      }

      // `?.` immediately before the paren shifts both the callee and its qualifier one place back.
      const optionalCall = history[0].kind === ts.SyntaxKind.QuestionDotToken;
      const callee = optionalCall ? history[1] : history[0];
      const qualifier = optionalCall ? history[2] : history[1];

      const isRequireCall = callee.kind !== undefined
        && CALLEE_KINDS.has(callee.kind)
        && (callee.text === 'require' || callee.text === 'import')
        // A dot before the name means it is a property of something else, so this is that object's
        // method and says nothing about module loading.
        && !(qualifier.kind !== undefined && DOT_KINDS.has(qualifier.kind));

      if (!isRequireCall) {
        remember(token, text);
        continue;
      }

      remember(token, text);

      const argument = scanner.scan();
      const argumentText = scanner.getTokenText();
      remember(argument, argumentText);

      const isLiteral = argument === ts.SyntaxKind.StringLiteral
        || argument === ts.SyntaxKind.NoSubstitutionTemplateLiteral;

      if (!isLiteral) {
        // A template WITH substitutions (`require(\`./\${name}\`)`) lands here too, correctly: its
        // value is not knowable statically either.
        count++;
        continue;
      }

      // Starting with a literal is not the same as BEING one: `require("node-" + pkg)` opens with a
      // string and is still computed. The literal is the whole specifier only if the argument ends
      // right here — a `)`, or a `,` for `import("./m", { with: … })`, where the literal is complete
      // and only import attributes follow. Anything else continues the expression.
      const following = scanner.scan();
      remember(following, scanner.getTokenText());

      const argumentEnded = following === ts.SyntaxKind.CloseParenToken
        || following === ts.SyntaxKind.CommaToken;

      if (!argumentEnded) count++;
    }

    // The loop exits on EOF without processing it, so a file ENDING in a bare `require`
    // (`module.exports = require`) would otherwise escape unnoticed.
    if (escapedLoaderReference(ts.SyntaxKind.EndOfFileToken)) count++;
  } catch {
    return count; // whatever was counted before the scanner gave up still clears the flag
  }

  return count;
}

/**
 * Aggregates per-file import edges into the per-package inventory. Order-independent: the output is
 * sorted, so two runs over the same tree produce byte-identical documents.
 */
export function createImportInventory(aliases: PathAlias[] = []) {
  interface Acc {
    specifiers: Set<string>;
    names: Set<string>;
    namesComplete: boolean;
    sites: ImportSite[];
    siteCount: number;
  }
  const byPackage = new Map<string, Acc>();

  return {
    /** @param parsed whether these edges came from a full parse (names are trustworthy) or the scan. */
    add(relFile: string, edges: RawImport[], parsed: boolean): void {
      for (const edge of edges) {
        const aliased = aliases.some((alias) => matchesAlias(edge.specifier, alias));
        if (aliased) continue;
        const pkg = npmPackageOf(edge.specifier);
        if (!pkg) continue; // relative/absolute path: app code, not a dependency
        if (!isNpmPackageName(pkg)) continue; // an unaliased-but-bare path (`@/x`, `~/lib`)
        let acc = byPackage.get(pkg);
        if (!acc) {
          acc = { specifiers: new Set(), names: new Set(), namesComplete: true, sites: [], siteCount: 0 };
          byPackage.set(pkg, acc);
        }
        acc.specifiers.add(edge.specifier);
        for (const n of edge.names) acc.names.add(n);
        // One unparsed site makes the whole package's name set a subset — say so rather than imply
        // completeness from the names that happen to be present.
        if (!parsed) acc.namesComplete = false;
        acc.siteCount++;
        if (acc.sites.length < MAX_SITES) acc.sites.push({ file: relFile, line: edge.line });
      }
    },

    list(): ImportedPackage[] {
      return [...byPackage.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([pkg, acc]) => {
          const names = [...acc.names].sort();
          const entry: ImportedPackage = {
            package: pkg,
            specifiers: [...acc.specifiers].sort(),
            namesComplete: acc.namesComplete,
            sites: acc.sites,
            siteCount: acc.siteCount,
            recognizedSinkKinds: recognizedSinkKinds(pkg),
          };
          if (names.length > 0) entry.names = names;
          return entry;
        });
    },
  };
}

function lineStartOffsets(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** 1-based line containing `pos`, by binary search over the line starts. */
function lineAt(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}
