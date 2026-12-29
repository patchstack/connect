// Adapter: Express (Node). Scaffolds a guard that matches the entry file's module format, then
// registers the WAF middleware after the app's body parser and before its routes — the guard reads
// the express-parsed req.body, so it must run once the body is populated.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasDependency } from '../util.js';
import { stripComments } from '../source-scope.js';
import { findAppInstance } from '../find-app.js';
import { wireRegister, verifyRegister, type RegisterSpec } from '../register.js';
import { passThroughMiddleware, splitParserFromHandlers } from '../use-call.js';
import type { Adapter } from '../types.js';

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
// Only call expressions (`cors()`) may follow it: a bare identifier or inline handler after the parser can
// be a router the parser feeds, which the guard cannot be registered after — `isolateAnchor` splits such a
// call first. Matched from the start of the text, so callers pass the source from the line being asked
// about onwards.
const bodyParserRe = (appVar: string) =>
  new RegExp(
    `^\\s*${appVar}\\.use\\(\\s*(?:${BALANCED},\\s*)?(?:[A-Za-z_$][\\w$]*\\.)?(?:json|urlencoded|text|raw)\\(${BALANCED}\\)` +
      `(?:\\s*,\\s*${CALL})*\\s*,?\\s*\\)`,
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
 * Whether any of the project's own source files reads a request body, as `BODY_READER` matches it, comments
 * left out. A project with more source files than this reads is judged on its entry file alone.
 */
function projectReadsBody(cwd: string): boolean {
  let seen = 0;
  const visit = (dir: string, depth: number): boolean => {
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
        if (depth < 8 && visit(full, depth + 1)) return true;
      } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
        if (++seen > 2000) return false;
        try {
          if (BODY_READER.test(stripComments(readFileSync(full, 'utf8')))) return true;
        } catch {
          return true;
        }
      }
    }
    return false;
  };
  return visit(cwd, 0);
}

const SPEC: RegisterSpec = {
  appRe: /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*express\(\)/,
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
  verify: (cwd) => verifyRegister(cwd, SPEC),
};
