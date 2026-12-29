// `patchstack-connect protect` also adds dormant probes to the app's build, unless `--no-probes`.
//
// Each app gets what reaches it without NODE_OPTIONS or a preload, which many hosts do not let an app set,
// and never the load-time hooks, which cost start-up time and memory:
//   - Vite, SvelteKit, React Router, TanStack Start, Nuxt: the build plugin or module.
//   - Next.js: the config wrapper (its server and edge builds), `probes instrument` with the Next.js
//     profile in the build script (Next.js's own server, which runs from node_modules), and
//     `instrumentation.ts`, which installs the request seam for Next.js's server and creates the guard in
//     the server's process so probe rules apply there.
//   - Servers without a bundler (Express, Fastify, NestJS, Hono, Koa, or any other with a guard), Astro,
//     React Router and SvelteKit: `probes instrument` in the build script, or in `postinstall` where there
//     is no build script.
// What `probes instrument` covers (`probeInclude`): on a Node server, every production dependency, the
// packages with published advisories and the framework's profile, so a dependency has probes before an
// advisory for it is published; for Next.js, its own server and the packages it leaves out of its build;
// anywhere the server may be an edge runtime, the advisory packages and the framework's profile only. The
// realtime profile is added where the app serves WebSockets or socket.io.
//
// Only a file whose shape is plain enough to read is edited, by inserting text at positions taken from
// its syntax tree; the rest of the file is kept byte for byte. What is already there is left alone, so
// running it again changes nothing, and `protect --remove-probes` takes out what this added. Anything
// else gets the line to add by hand.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type tsType from 'typescript';
import { writeProjectFileSync } from '../../safe-file.js';
import { parsedSource, sourceCompiler, type Compiler } from './syntax.js';
import { compiler, NO_COMPILER } from '../../probes/transform.js';
import { instrumentingApps, STEP_SCRIPTS } from '../../probes/workspace.js';
import { PROBE_MAP_FILE } from '../probes/core.js';
import { bakeSiteUuid, hasDependency, log, read, templatesDir } from './util.js';
import { workspacePackageDirs } from './workspaces.js';
import type { VerifyCheck } from './types.js';

const MODULE = '@patchstack/connect/probes';
const EXTENSIONS = ['ts', 'mts', 'js', 'mjs', 'cjs', 'cts'];

/**
 * The conventional Vite config names, in Vite's own lookup order (Vite 8's `DEFAULT_CONFIG_FILES`): with no
 * `--config`, Vite reads the first of these that exists in the project root and ignores the rest.
 */
export const VITE_CONFIG_FILES = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts'] as const;

/** Every conventional Vite config in `cwd`, in Vite's own lookup order. */
export function conventionalViteConfigs(cwd: string): string[] {
  return VITE_CONFIG_FILES.filter((name) => existsSync(join(cwd, name)));
}

/**
 * The manual step where more than one conventional Vite config sits in one folder: Vite reads only the
 * first in its own order, but a second one is often the one in use by hand or by a tool, so which file to
 * change is left to the hand rather than guessed.
 */
function severalViteConfigsReason(files: readonly string[], where = ''): string {
  return `more than one Vite config${where} (${files.join(', ')}), of which Vite reads ${files[0]}: which one the app means is left to the hand`;
}

export interface ProbeWiring {
  /** Repo-relative files changed. */
  changed: string[];
  /** What to do by hand, when the config could not be edited, or the stack has no build to add to. */
  hint: string | null;
}

type Kind = 'vite' | 'next' | 'nuxt';

const STACKS: Record<string, Kind> = {
  'tanstack-start': 'vite',
  'tanstack-supabase': 'vite',
  'react-router': 'vite',
  sveltekit: 'vite',
  nextjs: 'next',
  nuxt: 'nuxt',
};

const INSTRUMENT = 'patchstack-connect probes instrument';
/** What earlier versions wrote, recognised so `--remove-probes` still takes it out. */
const EARLIER_INCLUDES = ['*,profile:nextjs', '*,profile:react-router', '*,profile:sveltekit'];
/**
 * The framework profile each stack's server code needs on disk. Next.js runs its own server from
 * `node_modules`; React Router's runtime stays external to the server build; SvelteKit's adapter-node
 * bundles `@sveltejs/kit/node` (which turns each Node request into a `Request`) into `build/handler.js`
 * with its own bundler, after Vite; Astro's Node adapter keeps dependencies external; the servers without
 * a bundler run everything from `node_modules`, and so do a TanStack Start server's dependencies. Nuxt's
 * module instruments the dependencies Nitro copies beside its output itself.
 */
const STACK_PROFILE: Readonly<Record<string, string | null>> = {
  nextjs: 'nextjs',
  // TanStack Start's server build leaves its dependencies external (the Vite plugin no longer bundles
  // them by default), so they get their probes where they are installed.
  'tanstack-start': null,
  'tanstack-supabase': null,
  'react-router': 'react-router',
  sveltekit: 'sveltekit',
  astro: 'astro',
  express: 'express',
  fastify: 'fastify',
  nestjs: 'express',
  generic: null,
};
/** Packages that mean the app serves WebSockets or socket.io: `profile:realtime` is added for them. */
const REALTIME = ['ws', 'socket.io', 'engine.io', '@fastify/websocket', 'express-ws'];
/** Packages that mean the server may be built for an edge runtime (Workers), where every byte counts. */
const EDGE_DEPLOY = [
  'wrangler', '@cloudflare/vite-plugin', '@cloudflare/workers-types', '@astrojs/cloudflare', '@astrojs/vercel', '@astrojs/netlify',
  '@sveltejs/adapter-cloudflare', '@sveltejs/adapter-vercel', '@sveltejs/adapter-netlify', '@react-router/cloudflare', '@vercel/edge',
  '@netlify/edge-functions',
];
const EDGE_CONFIG = ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'];
/**
 * Where the stack's server runs on Node with its dependencies in node_modules, so on-disk probes cost
 * nothing in any bundle: the servers without a bundler, and the Vite and Astro stacks with their Node
 * adapter. Next.js bundles its server itself (the config wrapper instruments every package it bundles).
 */
const NODE_ADAPTERS: Readonly<Record<string, readonly string[] | true>> = {
  express: true,
  fastify: true,
  nestjs: true,
  generic: true,
  astro: ['@astrojs/node'],
  sveltekit: ['@sveltejs/adapter-node'],
  'react-router': ['@react-router/node', '@react-router/serve', '@react-router/express', '@remix-run/node'],
};

/** Whether the app at `cwd`, wired by `stack`, runs its server on Node from node_modules. */
function nodeServer(cwd: string, stack: string): boolean {
  const adapters = NODE_ADAPTERS[stack];
  if (adapters === undefined) return false;
  if (edgeTarget(cwd)) return false;
  // Hono runs anywhere: on Node only with its Node server.
  if (stack === 'generic' && hasDependency(cwd, 'hono') && !hasDependency(cwd, '@hono/node-server')) return false;
  return adapters === true || adapters.some((name) => hasDependency(cwd, name));
}

/** Whether the app at `cwd` may deploy to an edge runtime. */
function edgeTarget(cwd: string): boolean {
  return EDGE_DEPLOY.some((name) => hasDependency(cwd, name)) || EDGE_CONFIG.some((name) => existsSync(join(cwd, name)));
}

/**
 * Whether a Next.js app has Pages Router routes, which load their dependencies from `node_modules` at run
 * time rather than from the build.
 */
function pagesRouter(cwd: string): boolean {
  return ['pages', join('src', 'pages')].some((dir) => existsSync(join(cwd, dir)));
}

/**
 * The on-disk include for the app at `cwd` wired by `stack`:
 *   - on a Node server, every production dependency (`*`), the packages with published advisories and
 *     the stack's framework profile;
 *   - for Next.js, the packages with advisories, its server, the packages it loads from node_modules
 *     rather than bundling (`profile:next-externals`) and those the config names in
 *     `serverExternalPackages`; with Pages Router routes and no edge target, every production dependency
 *     (`*`) too;
 *   - elsewhere, the packages with advisories and the framework profile;
 * and the realtime profile where the app has a WebSocket or socket.io server. Null where the stack needs
 * nothing on disk.
 */
export function probeInclude(cwd: string, stack: string): string | null {
  let profile = STACK_PROFILE[stack];
  if (stack === 'nestjs' && hasDependency(cwd, '@nestjs/platform-fastify')) profile = 'fastify';
  if (stack === 'generic') {
    profile = hasDependency(cwd, 'hono') ? 'hono' : hasDependency(cwd, 'fastify') ? 'fastify' : hasDependency(cwd, 'express') ? 'express' : hasDependency(cwd, 'h3') ? 'nitro' : null;
  }
  const realtime = REALTIME.some((name) => hasDependency(cwd, name));
  if (profile === undefined && !realtime) return null;
  const node = nodeServer(cwd, stack) || (stack === 'nextjs' && pagesRouter(cwd) && !edgeTarget(cwd));
  return [
    ...(node ? ['*'] : []),
    'profile:advisories',
    ...(profile ? [`profile:${profile}`] : []),
    ...(stack === 'nextjs' ? ['profile:next-externals', ...configuredNextExternals(cwd)] : []),
    ...(realtime ? ['profile:realtime'] : []),
  ].join(',');
}

/**
 * The package names a Next.js config lists in `serverExternalPackages` (or, before Next.js 15,
 * `experimental.serverComponentsExternalPackages`) as string literals. Nothing where the config cannot be
 * read that way.
 */
function configuredNextExternals(cwd: string): string[] {
  const file = EXTENSIONS.map((ext) => `next.config.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = file ? sourceCompiler(cwd) : null;
  if (!file || !ts) return [];
  const tree = parsedSource(ts, file, read(join(cwd, file)));
  if (!tree) return [];
  const names = new Set<string>();
  const visit = (node: tsType.Node): void => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && /^(?:serverExternalPackages|serverComponentsExternalPackages)$/.test(node.name.text)) {
      const list = unwrap(ts, node.initializer);
      if (ts.isArrayLiteralExpression(list)) {
        for (const element of list.elements) {
          if (ts.isStringLiteral(element) && PACKAGE_NAME.test(element.text)) names.add(element.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return [...names].sort();
}

const PACKAGE_NAME = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i;

const RUNTIME_HINT =
  'dormant probes for a server without a build step: run `npx @patchstack/connect probes instrument` after each install ' +
  '(in the build script or postinstall), or start it with `node --import @patchstack/connect/probes/register`';

const MANUAL: Record<Kind, string> = {
  vite: `add \`patchstackProbes()\` from '${MODULE}' to the Vite config's plugins`,
  next: `wrap the Next.js config: \`export default withPatchstackProbes(config)\`, from '${MODULE}'`,
  nuxt: `add \`patchstackProbesNuxt()\` from '${MODULE}' to the Nuxt config's modules`,
};

/** Add dormant probes to the build of the app at `cwd`, which the adapter `stack` wired. */
export function wireProbes(cwd: string, stack: string): ProbeWiring {
  const kind = STACKS[stack];
  const include = probeInclude(cwd, stack);
  if (kind === undefined && include === null) {
    log(RUNTIME_HINT);
    return { changed: [], hint: RUNTIME_HINT };
  }
  const config = kind !== undefined ? wireConfig(cwd, kind) : null;
  // Before the build only where a Connect build plugin is in the config, which puts the originals back in
  // browser bundles; anywhere else after it, so no bundler of the app's reads an instrumented file.
  const plugin = config !== null && config.hint === null;
  const parts = [
    ...(config ? [config] : []),
    ...(include !== null ? [wireInstrumentScript(cwd, include, { beforeBuild: plugin })] : []),
    ...(kind === 'next' ? [wireNextInstrumentation(cwd)] : []),
  ];
  const hints = parts.map((p) => p.hint).filter((h): h is string => h !== null);
  return { changed: parts.flatMap((p) => p.changed), hint: hints.length > 0 ? hints.join('\n') : null };
}

function wireConfig(cwd: string, kind: Kind): ProbeWiring {
  const base = kind === 'vite' ? 'vite.config' : kind === 'next' ? 'next.config' : 'nuxt.config';
  const vite = kind === 'vite' ? conventionalViteConfigs(cwd) : [];
  const file = kind === 'vite' ? vite[0] : EXTENSIONS.map((ext) => `${base}.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = sourceCompiler(cwd);
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; ${MANUAL[kind]}`;
    log(hint);
    return { changed: [], hint };
  };
  if (!file) return manual(`no ${base} file`);
  if (!ts) return manual('no TypeScript parser to read the config with');
  const source = read(join(cwd, file));
  // Already there in the file the framework reads (for Vite, the first in its own order): nothing to do.
  if (/\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(source)) return { changed: [], hint: null };
  if (vite.length > 1) return manual(severalViteConfigsReason(vite));
  const tree = parsedSource(ts, file, source);
  if (!tree) return manual(`${file} does not parse`);
  const edits = kind === 'next' ? nextEdits(ts, tree, file) : arrayEdits(ts, tree, kind);
  if (!edits) return manual(`${file} is not in a shape this can edit`);
  let out = source;
  for (const edit of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, edit.at) + edit.text + out.slice(edit.at);
  writeProjectFileSync(cwd, file, out);
  log(`added dormant probes to ${file}`);
  return { changed: [file], hint: null };
}

interface Edit {
  at: number;
  text: string;
}

const unwrap = (ts: Compiler, node: tsType.Expression): tsType.Expression => {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
};

/**
 * The object a Vite or Nuxt config exports: the object itself, `defineConfig({...})`, or
 * `defineConfig(() => ({...}))`, an arrow that returns the object. Any other shape is null.
 */
function configObject(ts: Compiler, exported: tsType.Expression): tsType.ObjectLiteralExpression | null {
  let node = unwrap(ts, exported);
  if (ts.isCallExpression(node) && node.arguments.length === 1) node = unwrap(ts, node.arguments[0]!);
  if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) node = unwrap(ts, node.body);
  return ts.isObjectLiteralExpression(node) ? node : null;
}

/** A `plugins` or `modules` array: the literal, or the literal a `.filter(...)` call is made on. */
function configArray(ts: Compiler, initializer: tsType.Expression): tsType.ArrayLiteralExpression | null {
  let node = unwrap(ts, initializer);
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'filter') node = unwrap(ts, node.expression.expression);
  return ts.isArrayLiteralExpression(node) ? node : null;
}

/** The import line, after the last import (ES modules) or as a `require` at the top (CommonJS). */
function importEdit(ts: Compiler, tree: tsType.SourceFile, name: string, commonjs: boolean): Edit {
  if (commonjs) {
    // After the directive prologue ('use strict'), which must stay first to apply.
    const directives = tree.statements.filter((s, i) => tree.statements.slice(0, i + 1).every((d) => ts.isExpressionStatement(d) && ts.isStringLiteral(d.expression)));
    const last = directives[directives.length - 1];
    return last ? { at: last.end, text: `\nconst { ${name} } = require('${MODULE}');` } : { at: firstStatementStart(tree, ts), text: `const { ${name} } = require('${MODULE}');\n` };
  }
  const imports = tree.statements.filter(ts.isImportDeclaration);
  const last = imports[imports.length - 1];
  return last ? { at: last.end, text: `\nimport { ${name} } from '${MODULE}';` } : { at: firstStatementStart(tree, ts), text: `import { ${name} } from '${MODULE}';\n` };
}

/**
 * Where a line goes before the first statement: before a JSDoc comment on it (`/** @type … *\/`), which
 * annotates that statement and must stay next to it; after any other comment (a file header).
 */
function firstStatementStart(tree: tsType.SourceFile, ts?: Compiler): number {
  const first = tree.statements[0];
  if (!first) return 0;
  const doc = ts?.getLeadingCommentRanges(tree.text, first.pos)?.find((c) => tree.text.startsWith('/**', c.pos));
  return doc ? doc.pos : first.getStart(tree);
}

/** `export default X` or `module.exports = X`: the exported expression, and whether the file is CommonJS. */
function exported(ts: Compiler, tree: tsType.SourceFile): { node: tsType.Expression; commonjs: boolean } | null {
  const defaults = tree.statements.filter((s): s is tsType.ExportAssignment => ts.isExportAssignment(s) && !s.isExportEquals);
  const assigns = tree.statements.filter(
    (s): s is tsType.ExpressionStatement =>
      ts.isExpressionStatement(s) &&
      ts.isBinaryExpression(s.expression) &&
      s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      s.expression.left.getText(tree) === 'module.exports',
  );
  if (defaults.length + assigns.length !== 1) return null;
  if (defaults[0]) return { node: defaults[0].expression, commonjs: false };
  return { node: (assigns[0]!.expression as tsType.BinaryExpression).right, commonjs: true };
}

/**
 * Next.js: wrap the exported config, when it is an object literal or a name. Anything else (a call to
 * another wrapper, a re-export) is left for the hand, with the line to add.
 */
function nextEdits(ts: Compiler, tree: tsType.SourceFile, file: string): Edit[] | null {
  const found = exported(ts, tree);
  if (!found) return null;
  const commonjs = found.commonjs || file.endsWith('.cjs');
  const node = found.node;
  const inner = unwrap(ts, node);
  if (!ts.isObjectLiteralExpression(inner) && !ts.isIdentifier(inner)) return null;
  return [
    importEdit(ts, tree, 'withPatchstackProbes', commonjs),
    { at: node.getStart(tree), text: 'withPatchstackProbes(' },
    { at: node.end, text: ')' },
  ];
}

/** Vite and Nuxt: append to the `plugins` or `modules` array of the object the config exports. */
function arrayEdits(ts: Compiler, tree: tsType.SourceFile, kind: 'vite' | 'nuxt'): Edit[] | null {
  const found = exported(ts, tree);
  if (!found) return null;
  const node = configObject(ts, found.node);
  if (!node) return null;
  const key = kind === 'vite' ? 'plugins' : 'modules';
  const call = kind === 'vite' ? 'patchstackProbes()' : 'patchstackProbesNuxt()';
  const name = kind === 'vite' ? 'patchstackProbes' : 'patchstackProbesNuxt';
  const props = node.properties.filter(
    (p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key,
  );
  if (node.properties.some((p) => ts.isSpreadAssignment(p))) return null;
  const imp = importEdit(ts, tree, name, found.commonjs);
  if (props.length === 0) {
    const open = node.getStart(tree) + 1;
    return [imp, { at: open, text: ` ${key}: [${call}],` }];
  }
  const prop = props[0]!;
  if (props.length > 1 || !ts.isPropertyAssignment(prop)) return null;
  const array = configArray(ts, prop.initializer);
  if (!array) return null;
  const elements = array.elements;
  if (elements.length === 0) return [imp, { at: array.getStart(tree) + 1, text: call }];
  const last = elements[elements.length - 1]!;
  return [imp, { at: last.end, text: `, ${call}` }];
}


// --- `probes instrument` in the app's scripts ------------------------------------------------------------

const instrumentCommand = (include: string | null, bestEffort = true) =>
  `${INSTRUMENT}${include ? ` --include "${include}"` : ''}${bestEffort ? ' --best-effort' : ''}`;
const NAMES_INSTRUMENT = /\bpatchstack-connect probes instrument\b|@patchstack\/connect probes instrument\b/;

/**
 * The applications whose scripts run `probes instrument` for the node_modules at `root`: the root's own
 * application and every workspace package under it that does (see `instrumentingApps`). Each build puts
 * every original there back before it runs, so its bundler reads none instrumented, and then instruments
 * what all of these need, not only its own: one app's build never undoes another's.
 */
export function instrumentingWorkspaceApps(root: string): string[] {
  return instrumentingApps(root);
}

interface PackageJson {
  text: string;
  data: { scripts?: Record<string, unknown>; [key: string]: unknown };
  indent: string;
}

function readPackageJson(cwd: string): PackageJson | null {
  const file = join(cwd, 'package.json');
  if (!existsSync(file)) return null;
  const text = read(file);
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.scripts !== undefined && (typeof data.scripts !== 'object' || data.scripts === null || Array.isArray(data.scripts))) return null;
    const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? '  ';
    return { text, data, indent };
  } catch {
    return null;
  }
}

function writePackageJson(cwd: string, pkg: PackageJson): void {
  let out = JSON.stringify(pkg.data, null, pkg.indent) + (pkg.text.endsWith('\n') ? '\n' : '');
  // Line endings as the file had them, so a Windows checkout sees only the changed line.
  if (pkg.text.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
  writeProjectFileSync(cwd, 'package.json', out);
}

/**
 * `probes instrument` in the build script: before the build where a Connect build plugin puts the
 * originals back in browser bundles (so what the server build bundles carries probes), after it anywhere
 * else; or after install where there is no build script. Either way it runs where the deployment's
 * node_modules is made, and nothing needs to be set when the app starts. The command never fails the
 * build or the install (`--best-effort`).
 */
/** The script that runs a `probes instrument` step, of those it counts in; undefined where none does. */
function instrumentStepScript(scripts: Record<string, unknown>): string | undefined {
  return STEP_SCRIPTS.find((name) => typeof scripts[name] === 'string' && NAMES_INSTRUMENT.test(scripts[name] as string));
}

export function wireInstrumentScript(cwd: string, include: string | null, options: { beforeBuild?: boolean } = {}): ProbeWiring {
  const base = instrumentCommand(include);
  let command = base;
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; run \`${command}\` after each install, before the app starts`;
    log(hint);
    return { changed: [], hint };
  };
  const pkg = readPackageJson(cwd);
  if (!pkg) return manual('no package.json this can read');
  const scripts = (pkg.data.scripts ?? {}) as Record<string, unknown>;
  const declared = (field: string) => {
    const deps = pkg.data[field];
    return deps !== null && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, CONNECT);
  };
  if (declared('devDependencies') && !declared('dependencies')) {
    log(`${CONNECT} is a devDependency: the guard imports it when the app runs, and a production install (\`npm ci --omit=dev\`) leaves it out. Move it to dependencies (\`npm install ${CONNECT}\`).`);
  }
  // After install, a missing command (an install without devDependencies, `npm ci --omit=dev`) must not
  // fail the install: the step says so and the install goes on. Where the step is the whole postinstall
  // script it ends in `|| echo`; in a chain it is grouped, `(… || echo …)`, so the `||` covers only it
  // and a failure of the app's own steps still fails the install. Both forms run in sh and in cmd.
  // A step this installer wrote after install, from before the app had a build script, moves to the build:
  // the originals put back before it and the step after it, so a browser bundle never reads probes.
  if (typeof scripts.build === 'string' && scripts.build.trim() !== '' && !NAMES_INSTRUMENT.test(scripts.build) && typeof scripts.postinstall === 'string') {
    const parts = scripts.postinstall.split(' && ');
    const kept = parts.filter((part) => !WRITTEN_STEP.test(part.trim()));
    if (kept.length !== parts.length && !kept.some((part) => NAMES_INSTRUMENT.test(part))) {
      if (kept.length === 0) delete scripts.postinstall;
      else scripts.postinstall = kept.join(' && ');
    }
  }
  const existingName = instrumentStepScript(scripts);
  const inPostinstall = existingName === 'postinstall' || (existingName === undefined && scripts.build === undefined);
  const alone = existingName === 'postinstall'
    ? !(scripts.postinstall as string).includes(' && ')
    : existingName === undefined && scripts.build === undefined && scripts.postinstall === undefined;
  if (inPostinstall) command = alone ? `${base}${MISSING_COMMAND}` : `(${base}${MISSING_COMMAND})`;
  if (existingName !== undefined) {
    // A step exactly as this installer, or an earlier version of it, wrote it becomes today's, where it
    // stands in the chain; one written or changed by hand is kept, with a note where it differs.
    const parts = (scripts[existingName] as string).split(' && ');
    const at = parts.findIndex((part) => NAMES_INSTRUMENT.test(part));
    const step = at === -1 ? '' : parts[at]!.trim();
    let edited = false;
    if (step !== command && at !== -1 && UPGRADABLE_STEP.test(step)) {
      parts[at] = command;
      edited = true;
      log(`updated the \`probes instrument\` step in package.json ${existingName} script to \`${command}\``);
    } else if (step !== command && include !== null && !step.includes(include)) {
      log(`dormant probes: a \`probes instrument\` step is already in package.json and is kept; the installer would now use \`--include "${include}"\``);
    }
    // A step this or an earlier version wrote before the build, where no build plugin now gives a browser
    // bundle the originals, moves after it.
    if (options.beforeBuild !== true && existingName === 'build' && at === 0 && parts.length > 1 && WRITTEN_STEP.test(parts[0]!.trim())) {
      parts.push(parts.shift()!);
      edited = true;
      log('moved the `probes instrument` step after the build in package.json build script, so the build reads the original files');
    }
    const after = parts.findIndex((part) => NAMES_INSTRUMENT.test(part));
    // A step after the build, however it was written, gets the originals put back before the build.
    if (existingName === 'build' && after > 0 && !parts.slice(0, after).some((part) => RESTORE_STEP.test(part.trim()))) {
      parts.unshift(RESTORE);
      edited = true;
      log(`added \`${RESTORE}\` before the build in package.json build script, so the build reads the original files`);
    }
    if (!edited) return { changed: [], hint: null };
    scripts[existingName] = parts.join(' && ');
    pkg.data.scripts = scripts;
    writePackageJson(cwd, pkg);
    return { changed: ['package.json'], hint: null };
  }
  const build = scripts.build;
  const postinstall = scripts.postinstall;
  if (typeof build === 'string' && build.trim() !== '') {
    // After the build, the files instrumented by the last build are put back before this one, so no bundler
    // without the Connect build plugin reads them: a browser bundle never carries probes, however often
    // the app is built with the same node_modules, and whether or not PATCHSTACK_PROBES is on.
    scripts.build = options.beforeBuild === true ? `${command} && ${build}` : `${RESTORE} && ${build} && ${command}`;
  } else if (build === undefined) {
    if (postinstall !== undefined && (typeof postinstall !== 'string' || postinstall.trim() === '')) return manual('the postinstall script is not a command this can extend');
    scripts.postinstall = typeof postinstall === 'string' ? `${postinstall} && ${command}` : command;
  } else {
    return manual('the build script is not a command this can extend');
  }
  pkg.data.scripts = scripts;
  writePackageJson(cwd, pkg);
  log(`added \`${command}\` to package.json ${typeof build === 'string' ? 'build' : 'postinstall'} script`);
  return { changed: ['package.json'], hint: null };
}

const CONNECT = '@patchstack/connect';
/** What a postinstall step adds, so an install without the command (no devDependencies) goes on. */
const MISSING_COMMAND = ' || echo "patchstack-connect not installed: dependencies not instrumented"';
const MISSING_COMMAND_PATTERN = ' \\|\\| echo "patchstack-connect not installed: dependencies not instrumented"';
/** The step bare, with `|| echo` after it, or grouped with it in parentheses. */
const stepForms = (step: string) => new RegExp(`^(?:${step}(?:${MISSING_COMMAND_PATTERN})?|\\(${step}${MISSING_COMMAND_PATTERN}\\))$`);

/**
 * A step as this or an earlier version wrote it from profiles alone, which a re-run brings up to
 * today's include. Not one naming packages, which may be the application's own.
 */
const UPGRADABLE_STEP = stepForms('patchstack-connect probes instrument(?: --include "(?:(?:\\*,)?profile:advisories(?:,profile:[a-z-]+)*|\\*,profile:(?:nextjs|react-router|sveltekit))")?(?: --best-effort)?');

/** A part of a script chain that this, or an earlier version, wrote. */
const WRITTEN_STEP = stepForms('patchstack-connect probes instrument(?: --include "(?:(?:\\*,)?profile:advisories(?:,profile:[a-z-]+)*(?:,(?:@[a-zA-Z0-9._~-]+\\/)?[a-zA-Z0-9._~-]+)*(?:,profile:realtime)?|\\*,profile:(?:nextjs|react-router|sveltekit))")?(?: --best-effort)?');

/**
 * Put back what `probes instrument` changed, before a build that a post-build step instruments after. It
 * never fails the build (`--best-effort`). A restore already there counts, with or without the flag, and
 * through `npx @patchstack/connect` too, so one written by hand is not doubled.
 */
const RESTORE = 'patchstack-connect probes restore --best-effort';
const RESTORE_STEP = /^(?:patchstack-connect|npx @patchstack\/connect) probes restore(?: --best-effort)?$/;
/** A restore this, or an earlier version, wrote: what `--remove-probes` takes out with its step. */
const WRITTEN_RESTORE = /^patchstack-connect probes restore(?: --best-effort)?$/;

function unwireInstrumentScript(cwd: string): string[] {
  const pkg = readPackageJson(cwd);
  const scripts = pkg?.data.scripts as Record<string, unknown> | undefined;
  if (!pkg || !scripts) return [];
  let changed = false;
  for (const name of ['build', 'postinstall']) {
    const value = scripts[name];
    if (typeof value !== 'string') continue;
    // Wherever it now stands in the chain: setup puts its own steps around it. The command has no `&&`.
    const parts = value.split(' && ');
    let kept = parts.filter((part) => !WRITTEN_STEP.test(part.trim()));
    // The restore before the build goes with the last instrument step it was there for.
    if (!kept.some((part) => NAMES_INSTRUMENT.test(part))) kept = kept.filter((part) => !WRITTEN_RESTORE.test(part.trim()));
    if (kept.length === parts.length) continue;
    if (kept.length === 0) delete scripts[name];
    else scripts[name] = kept.join(' && ');
    changed = true;
  }
  if (!changed) return [];
  writePackageJson(cwd, pkg);
  return ['package.json'];
}

// --- what `protect --check` says about probes --------------------------------------------------------------

/** A dormant probes line of `protect --check`, with what `protect` says of it when it fails (`said`). */
export type ProbeCheck = VerifyCheck & { said?: string };

/**
 * Whether the nearest yarn.lock above `cwd` is Yarn 1's: an install that changes nothing ("Already
 * up-to-date") runs no lifecycle scripts there, postinstall included.
 */
function yarnClassic(cwd: string): boolean {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const lock = join(dir, 'yarn.lock');
    if (existsSync(lock)) return /^# yarn lockfile v1/m.test(read(lock).slice(0, 200));
    if (existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'pnpm-lock.yaml')) || dirname(dir) === dir) return false;
  }
}

/**
 * The dormant probes lines of `protect --check`: whether the app's build adds them, whether its
 * `node_modules` carries them now, and whether this shell switches them off. None decides the verdict.
 */
export function probeChecks(cwd: string, instrumented: boolean): ProbeCheck[] {
  const pkg = readPackageJson(cwd);
  const scripts = (pkg?.data.scripts ?? {}) as Record<string, unknown>;
  const stepIn = instrumentStepScript(scripts);
  const step = stepIn !== undefined;
  const plugin = [...EXTENSIONS.flatMap((ext) => [`vite.config.${ext}`, `next.config.${ext}`, `nuxt.config.${ext}`])]
    .some((file) => existsSync(join(cwd, file)) && read(join(cwd, file)).includes(MODULE));
  const off = /^(0|off|false|no)$/i.test((process.env.PATCHSTACK_PROBES ?? '').trim());
  // Yarn Plug'n'Play keeps packages in zip archives: an on-disk step there changes nothing.
  const pnp = existsSync(join(cwd, '.pnp.cjs')) || existsSync(join(cwd, '.pnp.js'));
  // Dormant probes are optional: a project that never set them up is told how to, and nothing fails.
  if (!step && !plugin && !instrumented) {
    return [{ group: 'probes', label: 'dormant probes are optional and not set up', ok: true, info: true,
      hint: 'to add them, run `npx @patchstack/connect protect` again (it adds them to the build), or `npx @patchstack/connect probes instrument` after each install' }];
  }
  const now = 'Run `npx @patchstack/connect probes instrument` to add them now.';
  // When the probes get into node_modules, as `protect` says it once it has set them up.
  const added = () => plugin
    ? 'set up. The next build adds them (the Connect build plugin in the build config).'
    : stepIn === 'postinstall'
      ? yarnClassic(cwd)
        ? `set up. Yarn 1 runs postinstall only on an install that changes something, so run \`npx @patchstack/connect probes instrument\` now; later installs that change node_modules add them again.`
        : `set up. They are added to your dependencies on the next install (postinstall runs \`probes instrument\`). ${now}`
      : stepIn === 'build'
        ? `set up. They are added to your dependencies on the next build (the build script runs \`probes instrument\`). ${now}`
        : `set up. They are added to your dependencies when the \`${stepIn}\` script runs. ${now}`;
  return [
    pnp && !plugin
      ? { group: 'probes' as const, label: 'the build or install adds dormant probes', ok: false,
        hint: "Yarn Plug'n'Play keeps packages in zip archives, which `probes instrument` cannot change: use a Connect build plugin, or `nodeLinker: node-modules` in .yarnrc.yml",
        said: "not added: Yarn Plug'n'Play keeps packages in zip archives, which `probes instrument` cannot change. Use a Connect build plugin, or `nodeLinker: node-modules` in .yarnrc.yml." }
      : { group: 'probes' as const, label: 'the build or install adds dormant probes', ok: step || plugin,
        hint: 'run `npx @patchstack/connect protect` again, or add `npx @patchstack/connect probes instrument` after install and after any build',
        said: 'node_modules carries them now, but nothing in the build or install adds them again after the next install. Run `npx @patchstack/connect protect` again, or add `npx @patchstack/connect probes instrument` after install and after any build.' },
    ...(appNextMajor(cwd) < 15 && plugin && !nextHookEnabled(cwd)
      ? [{ group: 'probes' as const, label: 'Next.js runs instrumentation.ts from the first request', ok: false,
        hint: 'before Next.js 15, add `experimental: { instrumentationHook: true }` to next.config, or the first request after a start is not checked',
        said: 'before Next.js 15, add `experimental: { instrumentationHook: true }` to next.config, or the first request after a start is not checked.' }]
      : []),
    { group: 'probes', label: 'node_modules carries probes now', ok: instrumented || (plugin && builtWithProbes(cwd)), optional: true,
      hint: plugin
        ? 'not yet: the next build adds them (a build with the plugin writes patchstack-probes.json beside its output)'
        : stepIn === 'postinstall' && yarnClassic(cwd)
          ? 'Yarn 1 runs postinstall only on an install that changes something: run `npx @patchstack/connect probes instrument` now'
          : 'they are added by the next install or build; run `npx @patchstack/connect probes instrument` to add them now',
      // Said only where the build or install adds them: where nothing does, the line above says so.
      said: plugin || (step && !pnp) ? added() : undefined },
    ...(off ? [{ group: 'probes' as const, label: 'PATCHSTACK_PROBES switches probes off in this shell', ok: false, optional: true, hint: 'unset it where the app runs for probe rules to apply',
      said: 'PATCHSTACK_PROBES switches them off in this shell. Unset it where the app runs for probe rules to apply.' }] : []),
    { group: 'probes', label: 'a TypeScript compiler the probe transform can use', ok: compiler() !== null, hint: NO_COMPILER,
      said: NO_COMPILER.replace(/^dormant probes are off: /, 'off: ') },
  ];
}

/**
 * What `protect` says about dormant probes once it has run: one line for each thing still to happen, in
 * the state it is in, or that they are ready. Nothing where they are not set up.
 */
export function probeSetupLines(cwd: string, instrumented: boolean): string[] {
  const checks = probeChecks(cwd, instrumented);
  if (checks.some((c) => c.info)) return [];
  const failing = checks.filter((c) => !c.ok && c.said !== undefined);
  if (failing.length === 0) return ['dormant probes: ready. Your dependencies carry them now.'];
  return failing.map((c) => `dormant probes: ${c.said}`);
}

/** Folders a build writes its output to, where a build with a Connect plugin leaves its probe map. */
const BUILD_OUTPUTS = ['.next', '.output', 'dist', 'build', '.svelte-kit', 'out', 'server'];

/**
 * Whether a build with a Connect plugin has run: its probe map (`patchstack-probes.json`) is in the build
 * output, read at most a few folders deep and a bounded number of entries, never through node_modules.
 */
function builtWithProbes(cwd: string): boolean {
  let left = 5000;
  const walk = (dir: string, depth: number): boolean => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (--left < 0) return false;
      if (entry.isFile() && entry.name === PROBE_MAP_FILE) return true;
    }
    if (depth >= 4) return false;
    for (const entry of entries) {
      if (left < 0) return false;
      if (entry.isDirectory() && entry.name !== 'node_modules' && walk(join(dir, entry.name), depth + 1)) return true;
    }
    return false;
  };
  return BUILD_OUTPUTS.some((dir) => walk(join(cwd, dir), 0));
}

// --- Next.js `instrumentation.ts` ------------------------------------------------------------------------

const HOOK_START = '  // Patchstack dormant probes (added by patchstack-connect protect).';
/** The start marker earlier versions wrote, still recognised. */
const EARLIER_HOOK_START = '  // Patchstack dormant probes (added by patchstack-connect protect --probes).';
/** The start marker where this also made `register()` async: removal takes the `async` out again. */
const ASYNC_HOOK_START = '  // Patchstack dormant probes (added by patchstack-connect protect, which made register() async).';
const HOOK_END = '  // End of Patchstack dormant probes.';

/**
 * The block `register()` runs: in Next.js's Node server (not the edge runtime, and not while building),
 * install the request seam, so probe blocks inside Next.js are answered 403, and create the guard in this
 * process, where Next.js's own instrumented files run, so probe rules apply to them. The guard is not
 * awaited: the server does not wait for its first rule fetch. Nothing here can stop the server starting.
 * A `register()` that is not `async` is made so, and Next.js awaits it, so the seam is in place before the
 * first request; the start marker records that. Where a return type that is not a Promise rules `async`
 * out (`: void`), the block runs in an `async` arrow it starts instead, and the declaration stays as written.
 */
function hookBlock(guard: string, inArrow = false, eol = '\n', madeAsync = false): string {
  const body = [
    'try {',
    '  (await import("@patchstack/connect/probes/next-server")).installNodeServerSeam();',
    `  void (await import("${guard}")).getPatchstackProtection().catch(() => {});`,
    '} catch (error) {',
    '  console.warn("[patchstack] dormant probes not started:", error);',
    '}',
  ];
  return [
    madeAsync ? ASYNC_HOOK_START : HOOK_START,
    '  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {',
    ...(inArrow ? ['    void (async () => {', ...body.map((line) => `      ${line}`), '    })();'] : body.map((line) => `    ${line}`)),
    '  }',
    HOOK_END,
    '',
  ].join(eol);
}

/**
 * The Node guard the hook starts, where the app has none: `protect` scaffolds only the edge middleware for
 * a new app. Written beside the fallback rules the middleware uses, as TypeScript where the app has a
 * tsconfig.json, else as JavaScript.
 */
function scaffoldNextGuard(cwd: string): string | null {
  const dir = existsSync(join(cwd, 'src', 'patchstack.rules.json')) ? 'src/' : existsSync(join(cwd, 'patchstack.rules.json')) ? '' : null;
  if (dir === null) return null;
  const typescript = existsSync(join(cwd, 'tsconfig.json'));
  const file = `${dir}patchstack.next.${typescript ? 'ts' : 'js'}`;
  const source = read(join(templatesDir(), 'next-guard.ts'));
  let text = source;
  if (!typescript) {
    const ts = sourceCompiler(cwd);
    if (!ts) return null;
    text = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  }
  writeProjectFileSync(cwd, join(cwd, file), text);
  bakeSiteUuid(cwd, file);
  log(`added ${file} (the guard in Next.js's Node server, which dormant probes need)`);
  return file;
}

const GUARDS = ['patchstack.next.ts', 'patchstack.next.js', 'src/patchstack.next.ts', 'src/patchstack.next.js'];
const HOOKS = ['ts', 'js', 'mjs'].flatMap((ext) => [`instrumentation.${ext}`, `src/instrumentation.${ext}`]);

export function wireNextInstrumentation(cwd: string): ProbeWiring {
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; in instrumentation.ts, call \`installNodeServerSeam()\` from '@patchstack/connect/probes/next-server' in \`register()\` when \`process.env.NEXT_RUNTIME === "nodejs"\``;
    log(hint);
    return { changed: [], hint };
  };
  const scaffolded: string[] = [];
  let guard = GUARDS.find((name) => existsSync(join(cwd, name)));
  if (!guard) {
    guard = scaffoldNextGuard(cwd) ?? undefined;
    if (!guard) return manual('no Patchstack guard for Next.js (patchstack.next.ts) found, and no patchstack.rules.json to create one beside');
    scaffolded.push(guard);
  }
  const dir = guard.startsWith('src/') ? 'src/' : '';
  const existing = HOOKS.filter((name) => existsSync(join(cwd, name)));
  if (existing.length > 1) return manual(`more than one instrumentation file (${existing.join(', ')})`);
  const file = existing[0] ?? `${dir}instrumentation.${guard.endsWith('.js') ? 'js' : 'ts'}`;
  if (existing[0] && (existing[0].startsWith('src/') ? 'src/' : '') !== dir) return manual(`${existing[0]} is not beside ${guard}`);
  const block = hookBlock('./patchstack.next');
  if (!existsSync(join(cwd, file))) {
    writeProjectFileSync(cwd, file, `// Next.js instrumentation.\nexport async function register() {\n${block}}\n`);
    log(`added ${file}`);
    return { changed: [...scaffolded, file], hint: instrumentationHookHint(cwd) };
  }
  const source = read(join(cwd, file));
  if (source.includes(HOOK_START) || source.includes(ASYNC_HOOK_START) || source.includes(EARLIER_HOOK_START) || /\binstall(?:Next|Node)ServerSeam\b/.test(source)) return { changed: scaffolded, hint: null };
  const ts = sourceCompiler(cwd);
  if (!ts) return manual('no TypeScript parser to read instrumentation with');
  const tree = parsedSource(ts, file, source);
  if (!tree) return manual(`${file} does not parse`);
  const exportsRegister = (node: tsType.Node) =>
    (ts.isFunctionDeclaration(node) && node.name?.text === 'register') ||
    (ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'register')) ||
    (ts.isExportDeclaration(node) && /\bregister\b/.test(node.getText(tree)));
  const found = tree.statements.filter(exportsRegister);
  let out: string;
  if (found.length === 0) {
    if (/\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(source)) return manual(`${file} is CommonJS`);
    out = `${source}${source.endsWith('\n') ? '' : '\n'}\nexport async function register() {\n${block}}\n`;
  } else {
    const fn = found[0]!;
    const exported = ts.isFunctionDeclaration(fn) && fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (found.length > 1 || !ts.isFunctionDeclaration(fn) || !exported || !fn.body || fn.asteriskToken) return manual(`${file} declares register() in a shape this cannot extend`);
    const isAsync = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) === true;
    const open = fn.body.getStart(tree) + 1;
    // Line endings as the file has them, so a Windows checkout sees only the added lines.
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    // `async` where it type-checks: no return type, or a Promise one. Any other return type keeps the arrow.
    const promiseType = fn.type !== undefined && ts.isTypeReferenceNode(fn.type) && ts.isIdentifier(fn.type.typeName) && /^(?:Promise|PromiseLike)$/.test(fn.type.typeName.text);
    const makeAsync = !isAsync && (fn.type === undefined || promiseType);
    out = `${source.slice(0, open)}${eol}${hookBlock('./patchstack.next', !isAsync && !makeAsync, eol, makeAsync)}${source.slice(open).replace(/^\r?\n/, '')}`;
    if (makeAsync) {
      const at = fn.getStart(tree) + source.slice(fn.getStart(tree)).indexOf('function');
      out = `${out.slice(0, at)}async ${out.slice(at)}`;
    }
  }
  writeProjectFileSync(cwd, file, out);
  log(`added the Next.js server seam to ${file}`);
  return { changed: [...scaffolded, file], hint: instrumentationHookHint(cwd) };
}

/** The major version of the Next.js the app at `cwd` has installed, or declares; NaN where neither reads. */
function appNextMajor(cwd: string): number {
  let version: string | undefined;
  try {
    version = JSON.parse(read(join(cwd, 'node_modules', 'next', 'package.json'))).version;
  } catch {
    try {
      const pkg = JSON.parse(read(join(cwd, 'package.json')));
      version = pkg.dependencies?.next ?? pkg.devDependencies?.next;
    } catch {
      version = undefined;
    }
  }
  return typeof version === 'string' ? Number(/(\d+)\./.exec(version)?.[1]) : NaN;
}

/** Whether a next.config of the app at `cwd` turns on `instrumentationHook`. */
function nextHookEnabled(cwd: string): boolean {
  return EXTENSIONS.some((ext) => existsSync(join(cwd, `next.config.${ext}`)) && /\binstrumentationHook\s*:\s*true\b/.test(read(join(cwd, `next.config.${ext}`))));
}

/** Next.js before 15 runs instrumentation.ts only with `experimental.instrumentationHook`. */
function instrumentationHookHint(cwd: string): string | null {
  if (!(appNextMajor(cwd) < 15)) return null;
  const hint = 'dormant probes: Next.js before 15 runs instrumentation.ts only with `experimental: { instrumentationHook: true }` in next.config; add it there';
  log(hint);
  return hint;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function unwireNextInstrumentation(cwd: string): string[] {
  const changed: string[] = [];
  for (const file of HOOKS) {
    if (!existsSync(join(cwd, file))) continue;
    const source = read(join(cwd, file));
    // The marker lines, however a formatter indented them: from the start of the first to the end of the last.
    const startLine = new RegExp(`^[ \\t]*(?:${escape(HOOK_START.trim())}|${escape(ASYNC_HOOK_START.trim())}|${escape(EARLIER_HOOK_START.trim())})[ \\t]*\\r?$`, 'm').exec(source);
    if (!startLine) continue;
    const endLine = new RegExp(`^[ \\t]*${escape(HOOK_END.trim())}[ \\t]*\\r?\\n?`, 'm').exec(source.slice(startLine.index));
    if (!endLine) continue;
    let rest = source.slice(0, startLine.index) + source.slice(startLine.index + endLine.index + endLine[0].length);
    // The `async` this added to the app's register(), and only that one.
    if (startLine[0].includes(ASYNC_HOOK_START.trim())) rest = rest.replace(/(\bexport\s+)async (function\s+register\b)/, '$1$2');
    const created = `// Next.js instrumentation.\nexport async function register() {\n}\n`;
    // A file this created, whatever line endings a checkout gave it since.
    if (rest.replace(/\r\n/g, '\n') === created) {
      rmSync(join(cwd, file));
    } else {
      writeProjectFileSync(cwd, file, rest);
    }
    changed.push(file);
  }
  return changed;
}

/**
 * Where `unwireProbes` works for `cwd`: the app there, and each workspace package under it. Removal puts
 * back the node_modules `probes instrument` works on for every one of them (`reconcileAfterRemoval`).
 */
export function probeWiringDirs(cwd: string): string[] {
  return [cwd, ...workspacePackageDirs(cwd)];
}

/**
 * Take out what `protect` added for probes: the instrument step, the Next.js hook and wrapper, and the
 * Vite plugin or Nuxt module, in the app at `cwd` and in each workspace package under it.
 */
export function unwireProbes(cwd: string): ProbeWiring {
  const results = probeWiringDirs(cwd).map((dir) => {
    const one = unwireOne(dir);
    const rel = relative(cwd, dir).split(sep).join('/');
    return { changed: one.changed.map((file) => (rel ? `${rel}/${file}` : file)), hint: one.hint };
  });
  const hints = results.map((r) => r.hint).filter((h): h is string => h !== null);
  return { changed: results.flatMap((r) => r.changed), hint: hints.length > 0 ? hints.join('\n') : null };
}

function unwireOne(cwd: string): ProbeWiring {
  const changed = [...unwireInstrumentScript(cwd), ...unwireNextInstrumentation(cwd), ...unwrapNextConfig(cwd), ...unwireArrayConfig(cwd)];
  // Whatever is still there after that is in a shape this did not write: say where, never "nothing found".
  const configs = ['vite.config', 'nuxt.config', 'next.config'].flatMap((base) => EXTENSIONS.map((ext) => `${base}.${ext}`));
  const remaining = [...configs, ...HOOKS, 'package.json'].filter((name) => {
    if (!existsSync(join(cwd, name))) return false;
    return /\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes|installNextServerSeam|installNodeServerSeam)\b|probes instrument/.test(read(join(cwd, name)));
  });
  const hint = remaining.length > 0 ? `dormant probes: remove what remains in ${remaining.join(', ')} by hand` : null;
  if (hint) log(hint);
  for (const file of changed) log(`removed dormant probes from ${file}`);
  return { changed, hint };
}

function unwrapNextConfig(cwd: string): string[] {
  const file = EXTENSIONS.map((ext) => `next.config.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = sourceCompiler(cwd);
  if (!file || !ts) return [];
  const source = read(join(cwd, file));
  if (!source.includes('withPatchstackProbes')) return [];
  const tree = parsedSource(ts, file, source);
  const found = tree && exported(ts, tree);
  if (!tree || !found) return [];
  const call = found.node;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== 'withPatchstackProbes' || call.arguments.length !== 1) return [];
  let out = source.slice(0, call.getStart(tree)) + call.arguments[0]!.getText(tree) + source.slice(call.end);
  for (const line of [
    "\nimport { withPatchstackProbes } from '@patchstack/connect/probes';",
    "\nconst { withPatchstackProbes } = require('@patchstack/connect/probes');",
    "import { withPatchstackProbes } from '@patchstack/connect/probes';\n",
    "const { withPatchstackProbes } = require('@patchstack/connect/probes');\n",
  ]) {
    if (out.includes(line)) {
      out = out.replace(line, '');
      break;
    }
  }
  if (out.includes('withPatchstackProbes')) return [];
  writeProjectFileSync(cwd, file, out);
  return [file];
}

/**
 * The Vite plugin or Nuxt module `arrayEdits` added: the call, with no arguments, as an element of the
 * `plugins` or `modules` array of the exported config (the whole property where it is the only element),
 * and its import. Found in the syntax tree, never by text, so nothing else in the file can change; any
 * other shape is left, with a hint.
 */
function unwireArrayConfig(cwd: string): string[] {
  const ts = sourceCompiler(cwd);
  if (!ts) return [];
  const changed: string[] = [];
  // Vite: every conventional config that carries the plugin, wherever it sits in Vite's order, since any
  // of them may be the one wired (by an earlier version, or by hand after a manual step).
  const files = (base: string): string[] => {
    if (base === 'vite.config') return conventionalViteConfigs(cwd);
    const file = EXTENSIONS.map((ext) => `${base}.${ext}`).find((f) => existsSync(join(cwd, f)));
    return file ? [file] : [];
  };
  const plugins = [['vite.config', 'patchstackProbes', 'vite'], ['nuxt.config', 'patchstackProbesNuxt', 'nuxt']] as const;
  for (const [file, name, kind] of plugins.flatMap(([base, name, kind]) => files(base).map((file) => [file, name, kind] as const))) {
    const source = read(join(cwd, file));
    if (!source.includes(name)) continue;
    const tree = parsedSource(ts, file, source);
    const found = tree && exported(ts, tree);
    if (!tree || !found) continue;
    const node = configObject(ts, found.node);
    if (!node) continue;
    const key = kind === 'vite' ? 'plugins' : 'modules';
    const prop = node.properties.find((p): p is tsType.PropertyAssignment => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key);
    const array = prop && configArray(ts, prop.initializer);
    if (!prop || !array) continue;
    const elements = array.elements;
    const index = elements.findIndex((e) => ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === name && e.arguments.length === 0);
    if (index === -1) continue;
    const element = elements[index]!;
    let from: number;
    let to: number;
    if (elements.length === 1) {
      // The property this added to an object without one, ` plugins: [patchstackProbes()],`, goes whole;
      // an array the config already had is left empty.
      const after = source.slice(prop.end, prop.end + 1) === ',' ? prop.end + 1 : prop.end;
      const added = source.slice(prop.getFullStart(), after) === ` ${key}: [${name}()],`;
      [from, to] = added ? [prop.getFullStart(), after] : [element.getStart(tree), element.end];
    } else if (index > 0) {
      [from, to] = [elements[index - 1]!.end, element.end];
    } else {
      [from, to] = [element.getStart(tree), elements[1]!.getStart(tree)];
    }
    let out = source.slice(0, from) + source.slice(to);
    for (const line of [
      `\nimport { ${name} } from '${MODULE}';`,
      `\nconst { ${name} } = require('${MODULE}');`,
      `import { ${name} } from '${MODULE}';\n`,
      `const { ${name} } = require('${MODULE}');\n`,
    ]) {
      if (out.includes(line)) {
        out = out.replace(line, '');
        break;
      }
    }
    // Only a file that still parses and no longer names the plugin is written.
    if (out.includes(name) || !parsedSource(ts, file, out)) continue;
    writeProjectFileSync(cwd, file, out);
    changed.push(file);
  }
  return changed;
}
