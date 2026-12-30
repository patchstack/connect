// Adapter: Express (Node). Scaffolds a guard that matches the entry file's module format, then
// registers the WAF middleware after the app's body parser and before its routes — the guard reads
// the express-parsed req.body, so it must run once the body is populated.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { hasDependency } from '../util.js';
import { stripComments } from '../source-scope.js';
import { findAppInstance } from '../find-app.js';
import { wireRegister, verifyRegister, type RegisterSpec } from '../register.js';
import { passThroughMiddleware, splitParserFromHandlers } from '../use-call.js';
import type { Adapter, VerifyResult } from '../types.js';

// Balanced parentheses up to three levels deep, so a parser's options (`verify: (req, res, buf) => ...`)
// and the arguments around it are read as whole arguments and never run past the `app.use(` call.
const NESTED = '\\((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*\\)';
const BALANCED = `(?:[^()]|${NESTED})*`;
const CALL = `[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*\\(${BALANCED}\\)`;

// A body parser that populates req.body, in any of the shapes AI builders emit: express.json() /
// express.urlencoded() / express.text() / express.raw(), body-parser's bodyParser.json() / .urlencoded() /
// .text() / .raw(), an aliased parser (any `x.json(`, `x.urlencoded(`, `x.text(` or `x.raw(`), or a
// destructured `json(` / `urlencoded(` / `text(` / `raw(`.
//
// The parser may follow a mount path or other middleware in the same call, and the call may span lines.
// Only call expressions (`cors()`) may follow it, and only where the call has no mount path: a bare
// identifier or inline handler after the parser can be a router the parser feeds, and on a mounted call a
// call after it can be the handler (Apollo's `app.use('/graphql', cors(), express.json(),
// expressMiddleware(server))`), which the guard cannot be registered after — `isolateAnchor` splits such a
// call first. Matched from the start of the text, so callers pass the source from the line being asked
// about onwards.
const PARSER = `(?<![\\w$.])(?:[A-Za-z_$][\\w$]*\\.)?(?:json|urlencoded|text|raw)\\(${BALANCED}\\)`;
const bodyParserRe = (appVar: string) =>
  new RegExp(
    `^\\s*${appVar}\\.use\\(\\s*(?:` +
      // Mounted on a path: the parser ends the call.
      `(?=['"\`\\[/])${BALANCED},\\s*${PARSER}\\s*,?\\s*\\)` +
      // Unmounted: middleware calls may follow the parser.
      `|(?!['"\`\\[/])(?:${BALANCED},\\s*)?${PARSER}(?:\\s*,\\s*${CALL})*\\s*,?\\s*\\)` +
      `)`,
  );

// Anything that reads a request body: a parser call in an `app.use(...)`/`router.use(...)`, Express's own
// parsers anywhere (on a route, in a router file, held in a variable), one of the body-parsing packages by
// name, or a handler reading `req.body`. Without one anywhere in the project's source the app reads no
// body, and the guard (which screens the query, headers and path, and a body only once it is parsed) goes
// straight after `express()`.
const BODY_READER = /\.use\((?:[^()]|\([^()]*\))*?\b(?:json|urlencoded|text|raw)\s*\(|\bexpress\s*\.\s*(?:json|urlencoded|text|raw)\b|\{[^}]*\b(?:json|urlencoded|text|raw)\b[^}]*\}\s*=\s*(?:require\(\s*['"]express['"]\s*\)|express\b)|\bimport\s*\{[^}]*\b(?:json|urlencoded|text|raw)\b[^}]*\}\s*from\s*['"]express['"]|\bbody-?[pP]arser\b|\bmulter\b|\bbusboy\b|\bformidable\b|express-fileupload|\breq\s*\.\s*body\b/;

const SOURCE_FILE = /(?<!\.d)\.(?:[cm]?[jt]s)$/;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', '.svelte-kit', 'vendor']);

/**
 * Visits the project's own source files, comments left out, until `visit` returns true. A file that
 * cannot be read is passed as null. Returns true where `visit` did, and null past the first 2000 files.
 */
function someSourceFile(cwd: string, visit: (path: string, code: string | null) => boolean): boolean | null {
  let seen = 0;
  const walk = (dir: string, depth: number): boolean | null => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = depth < 8 ? walk(full, depth + 1) : false;
        if (found !== false) return found;
      } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
        if (++seen > 2000) return null;
        let code: string | null;
        try {
          code = stripComments(readFileSync(full, 'utf8'));
        } catch {
          code = null;
        }
        if (visit(full, code)) return true;
      }
    }
    return false;
  };
  return walk(cwd, 0);
}

/**
 * Whether any of the project's own source files reads a request body, as `BODY_READER` matches it. A
 * project with more source files than this reads is judged on its entry file alone.
 */
function projectReadsBody(cwd: string): boolean {
  return someSourceFile(cwd, (_path, code) => code === null || BODY_READER.test(code)) === true;
}

// Handlers that read the request body themselves. The guard screens a body only once a parser has put it
// on `req.body`, so where one of these runs with no parser in front, its bodies are not screened.
//
// tRPC's adapter and graphql-http's use a body a parser already read; better-auth's handler has, in some
// versions, waited forever on one, and a handler reading the stream gets nothing once a parser has read it.

// A route or mount registration at the start of a line: `app.post('/x', ...)`, `router.use(handler)`.
const REGISTRATION = /^[ \t]*[A-Za-z_$][\w$]*\s*\.\s*(?:use|all|get|post|put|patch|delete)\s*\(\s*(?:(['"`])([^'"`]*)\1\s*,\s*)?/gm;
// Arguments before the handler, within the call: a mount path, middleware calls.
const LEADING = String.raw`^(?:[^,;{}]*,\s*)*`;
const MOUNTS: Array<{ name: string; call: RegExp; needs?: RegExp; advice: string | null }> = [
  { name: 'tRPC', call: /\bcreateExpressMiddleware\s*\(/, advice: 'add `app.use(express.json())` above the guard: tRPC reads the parsed body' },
  { name: 'graphql-http', call: /\bcreateHandler\s*\(/, needs: /['"]graphql-http\/lib\/use\/express['"]/, advice: 'add `app.use(express.json())` above the guard: graphql-http reads the parsed body' },
  { name: 'better-auth', call: /\btoNodeHandler\s*\(/, advice: null },
];
const STREAM_READ = (param: string) =>
  new RegExp(
    String.raw`\b${param}\s*\.\s*(?:on|once|addListener)\s*\(\s*['"](?:data|readable)['"]|\b${param}\s*\.\s*(?:pipe|read|setEncoding)\s*\(|` +
      String.raw`\bfor\s+await\s*\([^)]*\bof\s+${param}\s*\)|\b(?:pipeline|getRawBody|rawBody)\s*\(\s*${param}\s*[,)]`,
  );

interface UnscreenedRoute {
  where: string;
  route: string;
  library: string | null;
  advice: string | null;
}

/**
 * The routes whose request bodies reach a handler that reads them itself, past a guard that cannot see
 * them: a tRPC, graphql-http or better-auth handler where no body parser runs before the guard, and any
 * handler reading the request stream. A stream read outside an inline route handler is named by its line.
 */
function unscreenedBodies(cwd: string, parsed: boolean): UnscreenedRoute[] {
  const found: UnscreenedRoute[] = [];
  someSourceFile(cwd, (path, code) => {
    if (code === null) return false;
    const rel = relative(cwd, path).split('\\').join('/');
    const lineOf = (index: number) => code.slice(0, index).split('\n').length;
    const registrations = [...code.matchAll(REGISTRATION)];
    let streamRoutes = 0;
    registrations.forEach((match, i) => {
      const handlers = code.slice(match.index + match[0].length, registrations[i + 1]?.index ?? code.length);
      const route = match[2] ?? '/';
      const where = `${rel}:${lineOf(match.index + match[0].length)}`;
      const mount = parsed ? undefined : MOUNTS.find((m) => new RegExp(LEADING + m.call.source).test(handlers) && (!m.needs || m.needs.test(code)));
      if (mount) {
        found.push({ where, route, library: mount.name, advice: mount.advice });
        return;
      }
      const param = new RegExp(String.raw`${LEADING}(?:async\s*)?(?:function\s*[\w$]*\s*)?\(\s*([A-Za-z_$][\w$]*)|${LEADING}(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>`).exec(handlers);
      const name = param?.[1] ?? param?.[2];
      if (name && STREAM_READ(name).test(handlers)) {
        streamRoutes += 1;
        found.push({ where, route, library: null, advice: null });
      }
    });
    const loose = streamRoutes === 0 ? STREAM_READ('(?:req|request)').exec(code) : null;
    if (loose) found.push({ where: `${rel}:${lineOf(loose.index)}`, route: 'a handler', library: null, advice: null });
    return false;
  });
  return found;
}

/** Where the entry runs a body parser through `app.use(...)`. */
const PARSER_USE = /\.use\((?:[^()]|\([^()]*\))*?\b(?:json|urlencoded|text|raw)\s*\(|\bbody-?[pP]arser\b/;

function bodiesCheck(cwd: string, entryCode: string): VerifyResult['checks'][number] | null {
  const routes = unscreenedBodies(cwd, PARSER_USE.test(entryCode));
  if (routes.length === 0) return null;
  const named = routes.map((r) => `${r.route} (${r.where}${r.library ? `, ${r.library}` : ''})`).join(', ');
  const advice = [...new Set(routes.map((r) => r.advice).filter((a): a is string => a !== null))];
  const unadvised = routes.some((r) => r.advice === null);
  return {
    label: 'request bodies screened on every route',
    ok: false,
    hint:
      `the guard does not see the request bodies of ${named}: ${routes.length === 1 ? 'its handler reads' : 'their handlers read'} the body itself` +
      (advice.length > 0 ? `; ${advice.join('; ')}` : '') +
      (unadvised ? '; where a handler reads the request stream, those bodies stay unscreened (the query, headers and path still are)' : ''),
  };
}

function verify(cwd: string): VerifyResult {
  const result = verifyRegister(cwd, SPEC);
  const entry = findAppInstance(cwd, SPEC.appRe);
  let entryCode = '';
  try {
    entryCode = entry ? stripComments(readFileSync(join(cwd, entry.relPath), 'utf8')) : '';
  } catch {
    // judged as an entry with no parser
  }
  const bodies = entry ? bodiesCheck(cwd, entryCode) : null;
  return bodies ? { wired: false, checks: [...result.checks, bodies] } : result;
}

const SPEC: RegisterSpec = {
  appRe: /(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=;\n]+?)?\s*=\s*express\(\)/,
  guardTemplate: 'express-guard.ts',
  guardTemplateEsm: 'express-guard.js',
  guardTemplateCjs: 'express-guard.cjs',
  importName: 'patchstackMiddleware',
  call: (v) => `${v}.use(patchstackMiddleware);`,
  callAfter: bodyParserRe,
  requireCallAfter: true,
  withoutAnchor: (code, cwd) => !BODY_READER.test(code) && !projectReadsBody(cwd),
  isolateAnchor: splitParserFromHandlers,
  passThrough: passThroughMiddleware,
  label: 'Express app',
  manualHint:
    'add `app.use(patchstackMiddleware)` after your body parser (express.json/urlencoded/text/raw or body-parser) and before the routes; ' +
    'if the parser and a router share one `app.use(...)` call, give the parser its own `app.use` above the guard',
};

export const expressAdapter: Adapter = {
  name: 'express',
  label: 'Express (Node)',
  detect: (cwd) => hasDependency(cwd, 'express') && findAppInstance(cwd, SPEC.appRe) !== null,
  wire: (cwd, opts) => wireRegister(cwd, opts, SPEC),
  verify,
};
