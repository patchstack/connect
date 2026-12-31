import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize, relative } from 'node:path';
import { stripComments } from '../protect/install/source-scope.js';
import { PACKAGE_CHANGE_SCRIPT } from '../own-scripts.js';
import { SITE_BUILD_SCRIPT } from '../site-build.js';
import type { DeploymentShape, ServerSurface, SurfaceSignal, TsModule } from './types.js';

// Does this app have a server side at all?
//
// The question is worth answering because the answer changes what protection MEANS: an app with no server
// runtime cannot run a request guard, so its advisories are dependency and bundle hygiene rather than
// request-path risk. Told plainly, that is useful. Told wrongly, it is the worst output this analysis can
// produce — "nothing to protect here" on an app we simply failed to read.
//
// So the classification is built from POSITIVE signals on both sides, and the honest answer is usually
// neither:
//
//   server-runtime-detected  a recognized endpoint, or an artifact that SERVES (a worker entry, a provider
//                            function directory with source)
//   static-build-detected    a static generator identified AND nothing suggesting a server surface
//   unknown                  everything else — including "we found nothing and cannot say why"
//
// A deployment CONFIG is not in that first list, and that is the correction that matters most here: a static
// site on Netlify has a `netlify.toml`, a static Vercel project has a `vercel.json`, and a Pages project
// serving only assets has a `wrangler.toml`. Reading those as a runtime would have classified a large share
// of purely static apps as having a server. They stay visible in the evidence and they still rule out a
// confident static claim — a project that deploys somewhere is not one this analysis can call server-free —
// but the answer with nothing else behind it is `unknown`.
//
// Three rules keep `static-build-detected` from becoming the default for an unrecognised stack:
//
//   1. It needs a static generator NAMED. Absence of server signals is not evidence; `endpoints: []` is
//      what an unparsed framework looks like, and entry-point recognition has no completeness flag. The
//      one stand-in is a hand-written HTML site (`plainHtmlSite`): there the claim rests on reading every
//      script file in the project, not on what the entry-point recognizer happened to find.
//   2. A server-framework dependency blocks it. An app with `express` installed and no endpoint we could
//      read is a parsing gap, not a static site.
//   3. Any deployment shape blocks it — config and `layout` included. A root `api/` folder holding source
//      may be a front-end helper or a pile of platform functions, and from here they are the same folder.
//      That ambiguity belongs in `unknown`, not in a claim either way.
//
// Even `static-build-detected` is not deployment attestation: it says the source describes a static build,
// not that nothing server-side is deployed. Only build or platform metadata can carry that, and this
// analysis never sees it.

/** Dependencies that build a static bundle and, on their own, no server. */
export const STATIC_GENERATORS: Array<{ dep: string; label: string }> = [
  { dep: 'vite', label: 'vite' },
  { dep: 'react-scripts', label: 'create-react-app' },
  { dep: 'gatsby', label: 'gatsby' },
  { dep: 'parcel', label: 'parcel' },
  { dep: '@sveltejs/adapter-static', label: 'sveltekit-static-adapter' },
  { dep: '@11ty/eleventy', label: 'eleventy' },
  { dep: '@docusaurus/core', label: 'docusaurus' },
  { dep: 'vitepress', label: 'vitepress' },
];

/**
 * Build tools that turn a static bundler into an SSR stack.
 *
 * Vite is the awkward one: it is the default bundler for client-only apps AND the foundation of several
 * server frameworks, so `vite` in a manifest is not by itself a static build. Anything here vetoes the
 * static reading and leaves the app `unknown`, which is the conservative direction for a state whose product
 * meaning is "no request-path protection needed".
 */
export const SSR_COMPANIONS = ['vike', 'vite-plugin-ssr', '@react-router/node', '@react-router/serve', 'vite-plugin-node'];

/**
 * Dependencies that mean a server, so a static claim is off the table.
 *
 * Deliberately wider than the framework detector: this list only has to answer "might this app serve
 * requests", and over-answering yes costs a claim we would rather not make anyway.
 */
export const SERVER_DEPENDENCIES = [
  'express', 'fastify', 'hono', 'koa', '@nestjs/core', '@hapi/hapi', 'h3', 'polka', 'restify',
  '@tanstack/react-start', '@tanstack/start', '@tanstack/solid-start', 'nuxt', 'remix', 'vinext',
  '@remix-run/node', '@remix-run/server-runtime', 'nitro', 'nitropack', '@adonisjs/core', 'directus',
];

const KIT_CONFIGS = ['svelte.config.js', 'svelte.config.mjs', 'svelte.config.ts'];
const VITE_CONFIGS = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.mts'];

/**
 * Whether a SvelteKit app is built by `@sveltejs/adapter-static` and nothing else.
 *
 * The dependency alone does not say so: an app can choose between it and a server adapter when it builds, so
 * the config has to name it and no other adapter. A leftover dependency on another (`adapter-auto`, from the
 * template) says nothing, so only the config is asked. With no config here, the dependency decides.
 */
export function svelteKitStatic(cwd: string, deps: Record<string, string>): boolean {
  if (deps['@sveltejs/kit'] === undefined || deps['@sveltejs/adapter-static'] === undefined) return false;
  const code = (files: string[]) => files.map((file) => {
    try { return stripComments(readFileSync(join(cwd, file), 'utf8')); } catch { return ''; }
  }).join('\n');
  const adapters = (text: string) => [...text.matchAll(/(['"`])([^'"`\n]*adapter[^'"`\n]*)\1/gi)].map((match) => match[2]!);
  const kit = code(KIT_CONFIGS);
  const named = [...adapters(kit), ...adapters(code(VITE_CONFIGS))];
  return (kit.trim() === '' || named.length > 0) && named.every((name) => name === '@sveltejs/adapter-static');
}

/**
 * Packages a hand-written HTML site may carry and still be one: this package, and type checking.
 * Anything else may be a bundler, a generator, or a server this check does not know, so it is not one.
 */
const PLAIN_SITE_PACKAGES = /^(?:@patchstack\/connect|typescript|@types\/.+)$/;

/** A script that runs only this package's own commands, as `setup` wires them. */
const OWN_SCRIPT = /^\s*(?:npx\s+)?(?:patchstack-connect|@patchstack\/connect)\b[^;&|]*(?:(?:&&|;)\s*(?:npx\s+)?(?:patchstack-connect|@patchstack\/connect)\b[^;&|]*)*$/;

/** Whether `setup` wrote this whole script, alone or chained with this package's other commands. */
function isOwnScript(script: string): boolean {
  // These two have shell syntax `OWN_SCRIPT` does not read, so each stands in as one plain command.
  return OWN_SCRIPT.test(script.replace(SITE_BUILD_SCRIPT, 'patchstack-connect').replace(PACKAGE_CHANGE_SCRIPT, 'patchstack-connect'));
}

/** Platform configs that can declare a server runtime for a folder of files. */
const RUNTIME_CONFIGS = ['sf.json', 'sf.jsonc'];

/**
 * Source that receives requests. Textual and deliberately broad, since a miss here withholds protection:
 * a listening server, a `serve()` call, or a module whose default export is a fetch handler, which is how
 * worker runtimes are written and which needs no import that would show up elsewhere.
 */
const SERVES_REQUESTS = /\b(?:createServer|createSecureServer|Bun\.serve|Deno\.serve|serve\s*\(|\.listen\s*\(|express\s*\(|fastify\s*\(|new\s+(?:Hono|Koa|Elysia)\b|onRequest\b)|\bexport\s+default\s*\{[\s\S]{0,400}?\bfetch\b|addEventListener\(\s*['"]fetch['"]/;

const SCRIPT_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const PLAIN_SITE_MAX_FILES = 2000;
const PLAIN_SITE_MAX_BYTES = 2 * 1024 * 1024;

/** Source that takes requests through an exported handler, not a call that serves: AWS Lambda, Netlify functions, route handlers. */
const EXPORTS_HANDLER = /\b(?:module\.)?exports\.handler\b|\bexport\s+(?:const|let|var|async\s+function|function)\s+(?:handler|GET|POST|PUT|PATCH|DELETE)\b/;

/**
 * Whether every script file in the project was read and none serves requests or exports a request
 * handler, and none is named as server code: a queue worker, a script, a CLI. The guard helper this package writes is read without its
 * comments, which show how to wire it into a server.
 */
export function noSourceTakesRequests(cwd: string): boolean {
  return noSourceServes(cwd, { alsoRefuse: EXPORTS_HANDLER, refuseName: SERVER_NAME, commentsIgnoredIn: GUARD_HELPERS });
}

/** What `noSourceServes` reads past, and what it refuses on top of a file that serves. */
interface SourceReadOptions {
  /** Further text that means the project is not a static one. */
  alsoRefuse?: RegExp;
  /** A file or directory name that means the same, whatever the file holds. */
  refuseName?: RegExp;
  /** A top-level directory that is this project's own build output, so not source. */
  buildOutput?: string;
  /** Project-relative files whose comments are not read: helpers this package writes, with example calls in them. */
  commentsIgnoredIn?: string[];
  /** Project-relative directories deployed apart from this build, on a runtime of their own: not walked. */
  separate?: string[];
}

/**
 * Whether every script file in the project was read and none of them serves. Only `node_modules`, `.git`,
 * a named build output and the directories named `separate` are not walked; a file too large to read, a
 * tree too large to finish, or an unreadable entry answers no.
 */
function noSourceServes(cwd: string, options: SourceReadOptions = {}): boolean {
  const pending = [cwd];
  let files = 0;

  while (pending.length > 0) {
    const dir = pending.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }

    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      if (dir === cwd && entry.name === options.buildOutput) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory() && options.separate?.includes(relative(cwd, full).replace(/\\/g, '/'))) continue;
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        if (options.refuseName?.test(entry.name)) return false;
        pending.push(full);
        continue;
      }
      if (!entry.isFile() || !SCRIPT_FILE.test(entry.name)) continue;
      if (options.refuseName?.test(entry.name)) return false;

      if (++files > PLAIN_SITE_MAX_FILES) return false;
      try {
        if (statSync(full).size > PLAIN_SITE_MAX_BYTES) return false;
        const raw = readFileSync(full, 'utf8');
        const text = options.commentsIgnoredIn?.includes(relative(cwd, full).replace(/\\/g, '/')) ? stripComments(raw) : raw;
        if (SERVES_REQUESTS.test(text) || options.alsoRefuse?.test(text)) return false;
      } catch {
        return false;
      }
    }
  }

  return true;
}

/**
 * A hand-written static site: an `index.html` at the project root, no build tooling, no package beyond
 * this one and type checking, no scripts beyond the ones `setup` wires or writes (its copy-to-`dist/`
 * build step included), no runtime config, and no script file anywhere in the project that serves a request. Such a project is uploaded to a host as-is, so its
 * own files are the whole deployment, and the check reads all of them.
 */
export const PLAIN_HTML_LABEL = 'plain HTML (index.html, no build step)';

export function plainHtmlSite(cwd: string): boolean {
  if (!existsSync(join(cwd, 'index.html'))) return false;
  if (RUNTIME_CONFIGS.some((file) => existsSync(join(cwd, file)))) return false;

  const manifest = readManifest(cwd);
  if (manifest !== null) {
    const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    if (!deps.every((dep) => PLAIN_SITE_PACKAGES.test(dep))) return false;
    const scripts = Object.values(manifest.scripts ?? {});
    if (!scripts.every(isOwnScript)) return false;
  }

  return noSourceServes(cwd);
}

/**
 * Bundlers that build a client app from an `index.html`, and equally sit under server frameworks. Naming
 * one says a bundle is built, not that nothing serves beside it.
 */
export const CLIENT_BUNDLERS: Array<{ dep: string; label: string }> = [
  { dep: 'vite', label: 'vite' },
  { dep: 'parcel', label: 'parcel' },
];

/**
 * Toolkits that put a server under a bundler without the project's own source ever calling one: routes
 * and server functions are files the toolkit serves. With one installed, reading the source for a call
 * that serves proves nothing.
 */
const BUNDLER_SERVER_TOOLKITS = [
  'vinxi', 'nitro', 'nitropack', '@solidjs/start', '@analogjs/platform', 'waku', '@builder.io/qwik-city',
  '@react-router/dev', '@remix-run/dev', '@redwoodjs/core', 'rakkas', '@hono/vite-dev-server',
];

/** Whether the page loads a module script from the project itself, which is the entry a bundler builds from. */
function loadsLocalModuleScript(html: string): boolean {
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    if (!/\btype\s*=\s*["']?module\b/i.test(tag)) continue;
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const value = src?.[1] ?? src?.[2] ?? src?.[3] ?? '';
    if (value !== '' && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return true;
  }

  return false;
}

/** Source that renders on a server, or declares code that only runs on one. */
const RENDERS_ON_SERVER = /\b(?:renderToString|renderToStaticMarkup|renderToPipeableStream|renderToReadableStream|renderToNodeStream|ssrLoadModule|createServerFn|createServerFileRoute)\b|["']use server["']|\bssr\s*:/;

/**
 * Where the generic guard helper is scaffolded. Its comments show how to wire it into a fetch handler, and
 * a helper nothing calls serves nothing, so only its code is read.
 */
const GUARD_HELPERS = ['src/patchstack', 'server/patchstack', 'patchstack'].flatMap((dir) => ['guard.ts', 'guard.js', 'guard.cjs'].map((file) => `${dir}/${file}`));

/** `server.ts`, `entry-server.tsx`, `data.server.ts`, a `server/` folder: names server code is kept under. */
const SERVER_NAME = /(?:^|[._-])server(?:[._-]|$)/i;

/**
 * A single-page app that runs only in the browser: a bundler, a root `index.html` that loads a module
 * script from the project, and no script file anywhere in the project that serves a request, renders on
 * a server, or is named as server code. Returns the label to report it under, or null.
 *
 * The `index.html` entry is the positive half: it is what a bundler builds a client app from, and the
 * server frameworks built on the same bundler do not have one. Reading every script file is the other
 * half, as it is for a hand-written site. A project that fails either is not called static here.
 */
export function clientOnlyBundle(cwd: string, options: { separate?: string[] } = {}): string | null {
  if (RUNTIME_CONFIGS.some((file) => existsSync(join(cwd, file)))) return null;

  const manifest = readManifest(cwd);
  if (manifest === null) return null;

  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  const bundler = CLIENT_BUNDLERS.find((candidate) => deps[candidate.dep] !== undefined);
  if (bundler === undefined) return null;
  if (BUNDLER_SERVER_TOOLKITS.some((dep) => deps[dep] !== undefined)) return null;
  if (Object.values(manifest.scripts ?? {}).some((script) => /--ssr\b/.test(script))) return null;

  let shell: string;
  try {
    shell = readFileSync(join(cwd, 'index.html'), 'utf8');
  } catch {
    return null;
  }
  if (!loadsLocalModuleScript(shell)) return null;

  // `dist/` is the bundle built from the files read here, once it holds the built copy of the shell.
  const built = existsSync(join(cwd, 'dist', 'index.html')) ? 'dist' : undefined;
  const read = { alsoRefuse: RENDERS_ON_SERVER, refuseName: SERVER_NAME, buildOutput: built, commentsIgnoredIn: GUARD_HELPERS, separate: options.separate };
  if (!noSourceServes(cwd, read)) return null;

  return `${bundler.label} single-page app (index.html entry, no server code)`;
}

/** Astro and Next ship both modes, so the adapter or the output setting decides. */
export const SSR_ADAPTERS = ['@astrojs/node', '@astrojs/vercel', '@astrojs/cloudflare', '@astrojs/netlify', '@astrojs/deno'];

/**
 * Where a hand-written server usually lives. The same list the generic installer's wiring plan reads, so
 * the file this rules on is the file that plan would have told the reader to wire.
 */
export const SERVER_ENTRY_CANDIDATES = [
  'server.ts', 'server.js', 'server.mjs', 'server.cjs',
  'src/server.ts', 'src/server.js', 'src/server.mjs',
  'index.ts', 'index.js', 'index.mjs', 'index.cjs',
  'src/index.ts', 'src/index.js', 'src/index.mjs',
  'app.ts', 'app.js', 'app.mjs',
  'src/app.ts', 'src/app.js', 'src/app.mjs',
  'src/main.ts', 'src/main.js',
];

/** A module that brings in Node's built-in HTTP server, whichever way the file loads it. */
const NODE_HTTP_IMPORT = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*)(['"])(?:node:)?(?:https?|http2)\1/;
/** A call that creates the server: `createServer(...)`, bare or as a member. */
const NODE_HTTP_CREATE = /\bcreate(?:Secure)?Server\s*\(/;
const MAX_ENTRY_BYTES = 256 * 1024;

/**
 * Hand-written servers built on Node's own `http`, `https` or `http2`, which no framework dependency or
 * parsed endpoint gives away. Both the import and the call are required, so a file that merely names
 * `createServer` does not count. Returns the entry files that serve, project-relative.
 */
export function nodeHttpServerEntries(cwd: string): string[] {
  const manifest = readManifest(cwd);
  const candidates = new Set(SERVER_ENTRY_CANDIDATES);
  const main = manifest?.main;
  if (typeof main === 'string' && main !== '' && !isAbsolute(main) && !normalize(main).startsWith('..')) {
    candidates.add(normalize(main));
  }

  const found: string[] = [];
  for (const relative of candidates) {
    try {
      const file = join(cwd, relative);
      if (!existsSync(file) || !statSync(file).isFile()) continue;
      const code = stripComments(readFileSync(file, 'utf8').slice(0, MAX_ENTRY_BYTES));
      if (NODE_HTTP_IMPORT.test(code) && NODE_HTTP_CREATE.test(code)) found.push(relative);
    } catch {
      // Unreadable is not evidence either way.
    }
  }

  return found;
}

/** How each deployment-evidence level appears in the surface evidence list. */
const SHAPE_SIGNAL: Record<DeploymentShape['evidence'], SurfaceSignal['signal']> = {
  'runtime-entry': 'runtime-entry',
  'deployment-config': 'deployment-config',
  layout: 'ambiguous-layout',
};

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  main?: unknown;
}

function readManifest(cwd: string): Manifest | null {
  try {
    const parsed = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));

    return typeof parsed === 'object' && parsed !== null ? parsed as Manifest : null;
  } catch {
    return null; // no manifest, or unreadable — either way nothing is identified from it
  }
}

/**
 * Whether a Next project is configured to emit a static export rather than run a server.
 *
 * The config is PARSED, not pattern-matched. A regex over the file text accepts
 * `// output: 'export'`, the same words inside a string, and an example block nobody exports — and each of
 * those would have reclassified an ordinary server-mode Next app as static, which is the direction that
 * loses protection. Parsing is also not the same as executing: the AST is read, the config never runs.
 *
 * Only a value reachable from the module's export counts, so dead code declaring `output: 'export'` is
 * ignored too. The wrapper form (`withPlugins(config)`, `withMDX({...})`) is followed one level, since it
 * is how most real Next configs are written.
 */
function nextExportsStatically(cwd: string, manifest: Manifest, ts: TsModule | undefined): string | null {
  const scripts = Object.values(manifest.scripts ?? {}).join(' ');
  // Scripts are JSON strings — no comments to be fooled by.
  if (/\bnext\s+export\b/.test(scripts)) return 'next export (build script)';

  return nextExportConfig(cwd, ts);
}

const NEXT_CONFIGS = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs'];
const REACT_ROUTER_CONFIGS = ['react-router.config.ts', 'react-router.config.mts', 'react-router.config.js', 'react-router.config.mjs'];

/** A Next.js static export: middleware never runs, and a route handler that reads its request fails the build. */
export const nextExportConfig = (cwd: string, ts: TsModule | undefined): string | null =>
  configSets(cwd, ts, NEXT_CONFIGS, 'output', (value) => ts!.isStringLiteralLike(value) && value.text === 'export', "output: 'export'");

/** React Router's SPA mode: the build has no server, and fails on a `middleware` export in the root route. */
export const reactRouterSpaConfig = (cwd: string, ts: TsModule | undefined): string | null =>
  configSets(cwd, ts, REACT_ROUTER_CONFIGS, 'ssr', (value) => value.kind === ts!.SyntaxKind.FalseKeyword, 'ssr: false');

/** `label` and the file, where the object one of `files` exports sets `key` to a value `matches` accepts. */
function configSets(cwd: string, ts: TsModule | undefined, files: string[], key: string, matches: (value: any) => boolean, label: string): string | null {
  if (ts === undefined) return null; // no compiler available: nothing is claimed from the config

  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(cwd, file), 'utf8');
    } catch {
      continue;
    }

    try {
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      if (exportedConfigSets(sf, ts, key, matches)) return `${label} (${file})`;
    } catch { /* unparseable config claims nothing */ }
  }

  return null;
}

/**
 * `key` with a value `matches` accepts, on the object this module actually exports.
 *
 * Alias following is cycle-safe by construction. `const a = b; const b = a; export default a` would
 * otherwise recurse until the stack gave out, and while the surrounding catch turns that into a
 * conservative `unknown`, a malformed config should be an ordinary answer rather than an exception used as
 * control flow — a thrown RangeError also discards any signal found before it.
 *
 * No, wherever the file may set another value later: in doubt an app has a server.
 */
function exportedConfigSets(sf: any, ts: TsModule, wanted: string, matches: (value: any) => boolean): boolean {
  const objects: any[] = [];
  const followed = new Set<string>();
  let doubt = false;

  const collectFrom = (expr: any): void => {
    // `{...} satisfies Config`, `({...} as Config)`
    while (expr && (ts.isSatisfiesExpression(expr) || ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr))) expr = expr.expression;
    if (!expr) return;
    if (ts.isObjectLiteralExpression(expr)) { objects.push(expr); return; }
    // `export default withPlugins({...})` / `module.exports = withMDX(config)`
    if (ts.isCallExpression(expr)) { for (const arg of expr.arguments) collectFrom(arg); return; }
    // `const nextConfig = {...}; export default nextConfig`
    if (ts.isIdentifier(expr)) {
      const name = expr.text;
      if (followed.has(name)) return; // already resolved, or part of a cycle
      followed.add(name);
      let declared = 0;
      const visit = (node: any): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
          if (++declared > 1) doubt = true;
          collectFrom(node.initializer);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  };

  const findExports = (node: any): void => {
    // `export default X`
    if (ts.isExportAssignment(node)) collectFrom(node.expression);
    // `module.exports = X`
    if (ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left)
      && node.left.name.text === 'exports') {
      collectFrom(node.right);
    }
    ts.forEachChild(node, findExports);
  };
  findExports(sf);

  // `config.output = …`, `delete config.output`, `config = …`
  const changes = (target: any): boolean =>
    (ts.isPropertyAccessExpression(target) && target.name.text === wanted)
    || (ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) && target.argumentExpression.text === wanted)
    || (ts.isIdentifier(target) && followed.has(target.text));
  const findChanges = (node: any): void => {
    if (ts.isDeleteExpression(node) ? changes(node.expression)
      : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && changes(node.left)) doubt = true;
    ts.forEachChild(node, findChanges);
  };
  findChanges(sf);
  if (doubt) return false;

  let set = false;
  for (const object of objects) {
    let here = false;
    for (const property of object.properties) {
      if (ts.isSpreadAssignment(property)) {
        if (here) return false;
        continue;
      }
      const key = property.name;
      if (!key || !(ts.isIdentifier(key) || ts.isStringLiteralLike(key)) || key.text !== wanted) continue;
      if (!ts.isPropertyAssignment(property) || !matches(property.initializer)) return false;
      here = true;
    }
    set ||= here;
  }

  return set;
}

/**
 * Static generators this project positively identifies, each with the dependency or setting that named it.
 *
 * Astro and Next are conditional: both ship a server mode, so `astro` alone says nothing and an SSR adapter
 * rules the static reading out entirely.
 */
function staticSignals(cwd: string, ts: TsModule | undefined): SurfaceSignal[] {
  if (plainHtmlSite(cwd)) return [{ signal: 'static-generator', source: PLAIN_HTML_LABEL }];

  const manifest = readManifest(cwd);
  if (manifest === null) return [];

  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  const signals: SurfaceSignal[] = [];

  for (const generator of STATIC_GENERATORS) {
    if (deps[generator.dep] !== undefined) {
      signals.push({ signal: 'static-generator', source: generator.label });
    }
  }

  if (deps['astro'] !== undefined && !SSR_ADAPTERS.some((adapter) => deps[adapter] !== undefined)) {
    signals.push({ signal: 'static-generator', source: 'astro (no SSR adapter)' });
  }

  if (deps['next'] !== undefined) {
    const exported = nextExportsStatically(cwd, manifest, ts);
    if (exported !== null) signals.push({ signal: 'static-generator', source: `next: ${exported}` });
  }

  return signals;
}

/** Server-framework dependencies present, each named — they block a static conclusion. */
function serverDependencySignals(cwd: string, ts: TsModule | undefined): SurfaceSignal[] {
  const manifest = readManifest(cwd);
  if (manifest === null) return [];

  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  const found = SERVER_DEPENDENCIES.filter((dep) => deps[dep] !== undefined);

  if (deps['@sveltejs/kit'] !== undefined && !svelteKitStatic(cwd, deps)) found.push('@sveltejs/kit');

  // An SSR companion turns a static bundler into a server stack, so it vetoes the static reading the same
  // way a server framework does. `vite` alone is not a static build.
  for (const companion of SSR_COMPANIONS) if (deps[companion] !== undefined) found.push(companion);

  // `next` counts as a server dependency UNLESS the project exports statically, which `staticSignals`
  // establishes from the same manifest.
  if (deps['next'] !== undefined && nextExportsStatically(cwd, manifest, ts) === null) found.push('next');
  if (deps['astro'] !== undefined) {
    for (const adapter of SSR_ADAPTERS) if (deps[adapter] !== undefined) found.push(adapter);
  }

  return found.map((dep) => ({ signal: 'server-dependency', source: dep }));
}

/**
 * Classify the app's server surface from what was positively found.
 *
 * `endpointCount` and `deploymentShapes` come from the analysis that already ran; the manifest signals are
 * read here. Nothing in this function infers from absence except the final fall-through to `unknown`,
 * which is the one honest thing absence supports.
 */
export function classifyServerSurface(
  cwd: string,
  endpointCount: number,
  deploymentShapes: DeploymentShape[],
  ts?: TsModule,
): ServerSurface {
  const evidence: SurfaceSignal[] = [];

  if (endpointCount > 0) {
    evidence.push({ signal: 'endpoint', source: `${endpointCount} recognized entry point(s)` });
  }
  for (const shape of deploymentShapes) {
    evidence.push({
      signal: SHAPE_SIGNAL[shape.evidence],
      source: `${shape.shape} (${shape.source})`,
    });
  }

  const servers = serverDependencySignals(cwd, ts);
  const statics = staticSignals(cwd, ts);

  // Only code that SERVES settles this: a recognized endpoint, a worker entry, or a provider function
  // directory with source in it. A deployment config does not — a static site on Netlify has a
  // `netlify.toml` and no server — and a `layout` folder does not either, since `api/client.ts` is an
  // ordinary front-end helper. Both remain in the evidence, and both still block a static claim below.
  const servesRequests = deploymentShapes.some((shape) => shape.evidence === 'runtime-entry');
  const nodeHttp = nodeHttpServerEntries(cwd);
  for (const entry of nodeHttp) evidence.push({ signal: 'runtime-entry', source: `node-http (${entry})` });
  if (endpointCount > 0 || servesRequests || nodeHttp.length > 0) {
    return { state: 'server-runtime-detected', evidence };
  }

  evidence.push(...servers, ...statics);

  const blocked = servers.length > 0 || deploymentShapes.length > 0;
  if (statics.length > 0 && !blocked) {
    return { state: 'static-build-detected', evidence };
  }

  return { state: 'unknown', evidence };
}

/** The sentence that goes with each state, so a consumer states the same limits the analysis does. */
export function surfaceNote(surface: ServerSurface): string {
  if (surface.state === 'server-runtime-detected') {
    // "Applicable", not "applies". Recognizing code that serves requests establishes which KIND of
    // protection is relevant to these paths; it establishes nothing about whether a guard is installed,
    // fetching rules or enforcing them — none of which a build-time map can see. The previous wording
    // ("Request-path protection applies to this app") read as a protection status, and since this note is
    // rendered verbatim by consumers, it put that claim on a dashboard.
    return 'serverSurface: a server runtime was recognized in the analysed source (see its evidence). Request-path shielding is APPLICABLE to these paths — this is not a statement that a guard is installed, fetching rules, or enforcing them.';
  }

  if (surface.state === 'static-build-detected') {
    return 'serverSurface: a static build was identified and no server runtime was recognized in the analysed source. This is NOT deployment attestation — it describes the source, not what is deployed, and a serverless function added at the platform level would not appear here. Advisories against this app are dependency and bundle concerns rather than request-path risk.';
  }

  return 'serverSurface is UNKNOWN: neither a server runtime nor a static build could be positively identified. This is the honest answer for an unrecognised stack, and it must not be read as "no server side" — an unparsed framework produces no endpoints, and entry-point recognition has no completeness flag.';
}
