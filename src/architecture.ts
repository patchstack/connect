import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { detectDeploymentShapes } from './map/sources.js';
import {
  CLIENT_BUNDLERS,
  clientOnlyBundle,
  CONDITIONAL_SERVER_DEPENDENCIES,
  nextExportConfig,
  nodeHttpServerEntries,
  noSourceTakesRequests,
  PLAIN_HTML_LABEL,
  plainHtmlSite,
  reactRouterSpaConfig,
  SERVER_DEPENDENCIES,
  SERVER_ENTRY_CANDIDATES,
  SSR_ADAPTERS,
  SSR_COMPANIONS,
  STATIC_GENERATORS,
} from './map/surface.js';
import { sourceCompiler } from './protect/install/syntax.js';

/**
 * Is there a request path in this project for a runtime guard to attach to?
 *
 * The guard screens requests as they arrive, so it needs something that receives one. A project that only
 * emits files at build time never does, and every artifact protection would install there — a guard module,
 * a rules file, a `--check` that can never pass — is inert. Scaffolding it anyway costs more than nothing:
 * it puts security-shaped files in a repository that no request will ever reach, and leaves a permanently
 * red check that teaches the reader to ignore the command.
 *
 * `none` is the dangerous answer, because it withholds protection, so it is only given on positive
 * static-only evidence: a static site GENERATOR is named, or every script file in the project was read and
 * none serves — a hand-written HTML site (`plainHtmlSite`), or a single-page app a bundler builds from its
 * `index.html` (`clientOnlyBundle`) — and nothing else in the project could serve. A bundler is not a
 * generator — `vite` and its kin build client apps and server apps alike — so a bundler's name alone never
 * supports `none`; only that read of the source does. And a generator beside a `server.mjs` that calls
 * `createServer` is not a static site, so the usual server entry files are read for the calls that serve.
 * Any of these turns the answer to `unknown`, which scaffolds the generic guard and leaves its wiring to
 * be finished, exactly as an unrecognised project always has.
 *
 * This asks a NARROWER question than `map`'s `serverSurface`, and the two differ deliberately on one
 * signal. `serverSurface` describes the app, so a platform config (`netlify.toml`, `vercel.json`) blocks it
 * from calling anything static — the project deploys somewhere, and that is not a thing the analysis can
 * claim to have looked behind. A guard does not need to know where the app deploys; it needs somewhere to
 * be invoked from. A config file is not that, so it does not block the verdict here.
 */
export type RequestPath =
  /** Something in this project receives requests, so a guard has a seam. */
  | 'server'
  /** The project is positively a static build and nothing here receives a request. */
  | 'none'
  /**
   * The project's own build is positively a client bundle, and only function directories deployed apart
   * from it, on a runtime of their own, receive requests. Nothing this build makes or installs runs there.
   */
  | 'elsewhere'
  /** Neither could be established. Never to be read as "no server side". */
  | 'unknown';

export interface ArchitectureVerdict {
  requestPath: RequestPath;
  /** The signals behind the verdict, each named, so a reader can disagree with it. */
  evidence: string[];
  /** One sentence a caller can print verbatim. */
  note: string;
  /** With `elsewhere`: the project-relative directories whose functions receive the requests. */
  separate?: string[];
}

interface Manifest {
  main?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * Function directories deployed apart from the project's build, on a runtime of their own. Supabase edge
 * functions run on Deno: the Supabase CLI deploys each from its own source and imports (`npm:`, `jsr:`,
 * URLs), never from this build's output or its node_modules, so a guard or probes added to the build do
 * not reach them. A builder platform's functions folder (`PLATFORM_FUNCTIONS_DIR`) is deployed on Deno the same way.
 */
const SEPARATE_RUNTIME_SHAPES = new Set(['supabase-functions', 'platform-functions']);

/** What may stand before a script's command: a package runner, its flags, an environment assignment. */
const SCRIPT_RUNNER = /^(?:npx|pnpx|bunx|pnpm|yarn|bun|npm|node|exec|run|x|dlx|cross-env|--yes|-y|--|[A-Za-z_][A-Za-z0-9_]*=\S*)$/;

/**
 * The command one step of a script runs, past any package runner (`npx vite build`, `pnpm exec vite build`,
 * `yarn vite`, `bunx vite`, `cross-env NODE_ENV=production vite build`, `node node_modules/.bin/vite`): the
 * tool's name and its arguments, quotes taken off. Null for a step with no command.
 */
export function scriptCommand(step: string): { tool: string; args: string[] } | null {
  const words = [...step.trim().matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
  let at = 0;
  while (at < words.length && SCRIPT_RUNNER.test(words[at]!)) at++;
  const head = words[at];
  if (head === undefined) return null;
  // A scoped package keeps its name; a path to a bin is the bin's.
  const tool = head.startsWith('@') ? head : head.replace(/^.*[\\/]/, '').replace(/\.[cm]?js$/, '');
  return { tool, args: words.slice(at + 1) };
}

/** What a shell would expand in a word before the command sees it: a variable, a glob, `~`, a substitution. */
const SHELL_WORD = /[$`*?[\]{}]|^~/;

/** One token of a script: a run of command text, or an operator between commands. */
type ChainToken =
  | { kind: 'text'; start: number; end: number; depth: number }
  | { kind: 'op'; op: '&&' | '||' | ';' | '|' | '&'; start: number; end: number; depth: number }
  | { kind: 'open' | 'close'; start: number; end: number; depth: number };

/**
 * A script read as a shell reads its control operators: the commands, the `&&`, `||`, `;`, `|` and `&`
 * between them, and the `( … )` groups they run in, at the depth of each. Quotes, `$( … )` and backticks
 * keep what is inside them in one command.
 */
function chainTokens(script: string): ChainToken[] {
  const tokens: ChainToken[] = [];
  let depth = 0;
  let textStart = -1;
  const flush = (at: number) => {
    if (textStart !== -1 && script.slice(textStart, at).trim() !== '') tokens.push({ kind: 'text', start: textStart, end: at, depth });
    textStart = -1;
  };
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    if (c === "'" || c === '"' || c === '`') {
      if (textStart === -1) textStart = i;
      const close = script.indexOf(c, i + 1);
      i = close === -1 ? script.length : close;
      continue;
    }
    if (c === '$' && script[i + 1] === '(') {
      if (textStart === -1) textStart = i;
      let level = 0;
      for (i++; i < script.length; i++) {
        if (script[i] === '(') level++;
        else if (script[i] === ')' && --level === 0) break;
      }
      continue;
    }
    if (c === '\\') {
      if (textStart === -1) textStart = i;
      i++;
      continue;
    }
    const two = script.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      flush(i);
      tokens.push({ kind: 'op', op: two, start: i, end: i + 2, depth });
      i++;
      continue;
    }
    // `2>&1`, `>&2` and `&>` redirect: no operator there.
    if (c === '&' && (script[i - 1] === '>' || script[i + 1] === '>')) {
      if (textStart === -1) textStart = i;
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '\n') {
      flush(i);
      tokens.push({ kind: 'op', op: c === '\n' ? ';' : (c as ';' | '|' | '&'), start: i, end: i + 1, depth });
      continue;
    }
    if (c === '(' && textStart === -1) {
      tokens.push({ kind: 'open', start: i, end: i + 1, depth });
      depth++;
      continue;
    }
    if (c === ')' && depth > 0) {
      flush(i);
      depth--;
      tokens.push({ kind: 'close', start: i, end: i + 1, depth });
      continue;
    }
    if (textStart === -1 && !/\s/.test(c)) textStart = i;
  }
  flush(script.length);
  return tokens;
}

/**
 * The steps of a script a shell runs one after the other in its own folder: split at `&&` and `;` outside
 * quotes and groups. What a step joins with `||` or `|`, or groups in parentheses, stays one step.
 */
export function sequentialSteps(script: string): string[] {
  const cuts = chainTokens(script).filter((t) => t.kind === 'op' && t.depth === 0 && (t.op === '&&' || t.op === ';'));
  const steps: string[] = [];
  let from = 0;
  for (const cut of cuts) {
    steps.push(script.slice(from, cut.start));
    from = cut.end;
  }
  steps.push(script.slice(from));
  return steps.map((step) => step.trim()).filter((step) => step !== '');
}

/** One command of a script, and the folder it runs in: relative to the script's own, null where not known. */
export interface ChainStep {
  text: string;
  /** The folder, `/`-separated and relative to where the script starts (`.`); null where it cannot be known. */
  dir: string | null;
  /** Where `dir` is null: the `cd` that made it so. */
  why: string | null;
}

/** The commands that change the shell's folder. */
const FOLDER_COMMANDS = new Set(['cd', 'pushd', 'popd']);

/**
 * Each command a script runs, with the folder it runs in, following each literal `cd` (and `pushd`,
 * `popd`) as the shell does: a group in parentheses is a subshell, whose `cd` ends with it. A `cd` whose
 * folder is not known here leaves every command after it in an unknown folder: one to a variable, a glob,
 * `~`, `-` or home; one a `||`, `|` or `&` makes conditional or puts in a subshell of its own.
 */
export function scriptChain(script: string): { steps: ChainStep[]; end: string | null; endWhy: string | null } {
  const tokens = chainTokens(script);
  const steps: ChainStep[] = [];
  let dir: string | null = '.';
  let why: string | null = null;
  let pushed: Array<string | null> = [];
  const groups: Array<{ dir: string | null; why: string | null; pushed: Array<string | null> }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === 'open') {
      groups.push({ dir, why, pushed: [...pushed] });
      continue;
    }
    if (token.kind === 'close') {
      const saved = groups.pop();
      if (saved !== undefined) ({ dir, why, pushed } = saved);
      continue;
    }
    if (token.kind !== 'text') continue;
    const text = script.slice(token.start, token.end).trim();
    const words = [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
    const name = words[0] ?? '';
    if (!FOLDER_COMMANDS.has(name)) {
      steps.push({ text, dir, why: dir === null ? why : null });
      continue;
    }
    const before = tokens[i - 1];
    const after = tokens[i + 1];
    const conditional = [before, after].some((t) => t?.kind === 'op' && (t.op === '||' || t.op === '|' || t.op === '&'));
    const targets = words.slice(1).filter((word) => !/^-[LPe@]+$/.test(word));
    let next: string | null = null;
    if (!conditional && name === 'popd') next = targets.length === 0 && pushed.length > 0 ? pushed.pop()! : null;
    else if (!conditional && targets.length === 1 && targets[0] !== '-' && !/^[+-]\d+$/.test(targets[0]!) && !SHELL_WORD.test(targets[0]!) && dir !== null) {
      next = path.posix.normalize(path.posix.isAbsolute(targets[0]!) ? targets[0]! : path.posix.join(dir, targets[0]!)).replace(/\/$/, '') || '/';
      if (name === 'pushd') pushed.push(dir);
    }
    if (next === null) {
      if (dir !== null) why = text;
      dir = null;
    } else {
      dir = next;
    }
  }
  return { steps, end: dir, endWhy: dir === null ? why : null };
}

/** Whether a step of a script is a client bundler's build (`vite build`, `parcel build`), however it is run. */
export function clientBundlerBuild(step: string): boolean {
  const command = scriptCommand(step);
  return command !== null && (command.tool === 'vite' || command.tool === 'parcel') && command.args[0] === 'build';
}

/** One plain command, with nothing a shell would run beside it. */
const PLAIN_STEP = /^[^;|&<>`$()]*$/;
/**
 * One command whose arguments the shell may expand (`$APP_DIR`, `${DIR}`, a glob) but that runs nothing
 * else: no command substitution, chain, pipe or redirect. The command itself is still the word it reads.
 */
const EXPANDED_ARGS_STEP = /^[^;|&<>`()]*$/;

/**
 * A client bundler's command (build, dev server or preview) whose arguments the shell expands: still that
 * bundler's, with a project root or config that is not known here. The installer wires what it can and
 * lists that config as a step to do by hand.
 */
function expandedClientBundlerStep(step: string, build: boolean): boolean {
  if (PLAIN_STEP.test(step) || !EXPANDED_ARGS_STEP.test(step)) return false;
  const tool = scriptCommand(step)?.tool;
  // A `cd` to a folder the shell expands only moves where the bundler runs: its config is left to the hand.
  if (tool !== undefined && FOLDER_COMMANDS.has(tool)) return true;
  return build ? clientBundlerBuild(step) : tool === 'vite' || tool === 'parcel';
}

/** A client bundler's build, a type check, or a step of this package's own: what a client-only build runs. */
function clientBuildStep(step: string): boolean {
  if (!PLAIN_STEP.test(step)) return expandedClientBundlerStep(step, true);
  const tool = scriptCommand(step)?.tool;
  return clientBundlerBuild(step) || tool === 'tsc' || tool === 'vue-tsc' || tool === 'patchstack-connect' || tool === '@patchstack/connect' || (tool !== undefined && FOLDER_COMMANDS.has(tool));
}
/**
 * This package's own step as its installer writes it after install: `… || echo "…"`, or grouped in a chain,
 * `(… || echo "…")`, so an install without the command goes on. The echo only prints a quoted message.
 */
const CONNECT_STEP_WITH_FALLBACK = /^(\()?((?:npx\s+)?(?:patchstack-connect|@patchstack\/connect)\b[^;|&<>`$()]*?)\s*\|\|\s*echo\s+"[^"`$\\]*"(\))?$/;

/** A step with this package's own fallback taken off, so it reads as the step it guards. */
function withoutConnectFallback(step: string): string {
  const m = CONNECT_STEP_WITH_FALLBACK.exec(step);
  return m !== null && (m[1] === undefined) === (m[3] === undefined) ? (m[2] ?? step).trim() : step;
}

/** A client bundler's dev server or preview, which serves the bundle while it is worked on. */
function clientServeStep(step: string): boolean {
  if (!PLAIN_STEP.test(step)) return expandedClientBundlerStep(step, false);
  const tool = scriptCommand(step)?.tool;
  return tool === 'vite' || tool === 'parcel' || (tool !== undefined && FOLDER_COMMANDS.has(tool));
}
/** Scripts a deployment runs: each must be absent, or a client bundler's own step. */
const DEPLOY_SCRIPTS = ['prebuild', 'build', 'postbuild', 'postinstall', 'prestart', 'start', 'serve', 'server'];

/**
 * Whether the project's scripts only run a client bundler: a `build` script whose every step is a client
 * bundler's build, a type check or this package's own step, and nothing else a deployment runs (`start`,
 * `postinstall`) beyond a client bundler. Anything else, or no build script, answers no.
 */
export function scriptsOnlyBuildClient(scripts: Record<string, unknown> | undefined): boolean {
  if (scripts === undefined || typeof scripts.build !== 'string') return false;
  if (!sequentialSteps(scripts.build).some((step) => clientBundlerBuild(step))) return false;
  for (const name of DEPLOY_SCRIPTS) {
    const script = scripts[name];
    if (script === undefined) continue;
    if (typeof script !== 'string') return false;
    const steps = sequentialSteps(script).map((step) => withoutConnectFallback(step));
    const fits = name === 'start' || name === 'serve' || name === 'server' ? clientServeStep : clientBuildStep;
    if (steps.some((step) => !fits(step))) return false;
  }
  return true;
}

/**
 * Bundlers appear in the static-generator registry because a plain client app is built with them, but
 * their names say nothing about whether a server sits beside that app. Never enough on their own.
 */
const BUNDLERS_NOT_GENERATORS = new Set(CLIENT_BUNDLERS.map((bundler) => bundler.dep));

/**
 * Tooling that builds for an edge runtime, which serves requests without any of the server frameworks
 * appearing in the manifest. The same toolchain also publishes purely static Pages projects, so this rules
 * out `none` without establishing `server`.
 */
const EDGE_RUNTIME_TOOLING = ['wrangler', '@cloudflare/workers-types', 'miniflare'];

/** Deployment shapes that could be hiding a runtime, so a `none` verdict may not be claimed over them. */
const RUNTIME_AMBIGUOUS_SHAPES = new Set(['cloudflare-workers']);


/** Calls that mean a request is received. Textual, and deliberately broad: a miss here withholds protection. */
const SERVING_CALL = /\b(?:createServer|createSecureServer|Bun\.serve|Deno\.serve|serve\s*\(|\.listen\s*\(|express\s*\(|fastify\s*\(|new\s+(?:Hono|Koa|Elysia)\b)/;

const MAX_ENTRY_BYTES = 256 * 1024;

function readManifest(cwd: string): Manifest {
  try {
    const parsed = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Manifest) : {};
  } catch {
    return {};
  }
}

/** Server-framework dependencies present, each named. Any one of them means a request can arrive. */
function serverDependencies(deps: Record<string, string>): string[] {
  const found = SERVER_DEPENDENCIES.filter((dep) => deps[dep] !== undefined);

  // Both-mode frameworks: only a server dependency when the project does not also install the
  // dependency that makes it static.
  for (const conditional of CONDITIONAL_SERVER_DEPENDENCIES) {
    if (deps[conditional.dep] !== undefined && deps[conditional.staticWhen] === undefined) {
      found.push(conditional.dep);
    }
  }

  for (const companion of SSR_COMPANIONS) {
    if (deps[companion] !== undefined) found.push(companion);
  }

  // `next` and `astro` ship both modes. Read conservatively here: an SSR adapter is positive evidence of a
  // server, and bare `next` is treated as one because its default mode serves.
  if (deps['next'] !== undefined) found.push('next');
  if (deps['astro'] !== undefined) {
    for (const adapter of SSR_ADAPTERS) if (deps[adapter] !== undefined) found.push(adapter);
  }

  return [...new Set(found)];
}

/** Static site generators this project positively names. Bundlers are excluded — see the header. */
function staticGenerators(deps: Record<string, string>): string[] {
  return STATIC_GENERATORS.filter(
    (generator) => deps[generator.dep] !== undefined && !BUNDLERS_NOT_GENERATORS.has(generator.dep),
  ).map((generator) => generator.label);
}

/**
 * Hand-written server entries: the usual file names, plus whatever `package.json#main` points at, each
 * read for a call that serves. Project-relative names only, so a `main` pointing outside the project is
 * not followed.
 */
function serverEntries(cwd: string, manifest: Manifest): string[] {
  const candidates = new Set(SERVER_ENTRY_CANDIDATES);
  if (typeof manifest.main === 'string' && manifest.main !== '' && !path.isAbsolute(manifest.main)) {
    const main = path.normalize(manifest.main);
    if (!main.startsWith('..')) candidates.add(main);
  }

  const found: string[] = [];
  for (const relative of candidates) {
    const file = path.join(cwd, relative);
    try {
      if (!existsSync(file) || !statSync(file).isFile()) continue;
      const text = readFileSync(file, 'utf8').slice(0, MAX_ENTRY_BYTES);
      if (SERVING_CALL.test(text)) found.push(relative);
    } catch {
      // Unreadable is not evidence either way; the other candidates still decide.
    }
  }

  return found;
}

/**
 * Whether a server was positively found, so nothing may tell the person the app has none. Node's built-in
 * server leaves the request path `unknown` to the installer, and counts here all the same.
 */
export function serverFound(cwd: string): boolean {
  return classifyArchitecture(cwd).requestPath === 'server' || nodeHttpServerEntries(cwd).length > 0;
}

/**
 * What suggests that something this project's build or install makes receives requests: a server
 * dependency, an entry file that serves, a deployment shape that serves or may (function directories
 * deployed apart on a runtime of their own excepted), or edge runtime tooling. Empty means nothing here
 * points at a server, which is not proof that none exists; an unreadable project gives one sign.
 */
export function serverSigns(cwd: string): string[] {
  try {
    const manifest = readManifest(cwd);
    const deps = { ...manifest.dependencies, ...manifest.devDependencies };
    const shapes = detectDeploymentShapes(cwd).filter((shape) =>
      !SEPARATE_RUNTIME_SHAPES.has(shape.shape) && (shape.evidence !== 'deployment-config' || RUNTIME_AMBIGUOUS_SHAPES.has(shape.shape)));
    return [
      ...serverDependencies(deps).map((dep) => `server dependency: ${dep}`),
      ...shapes.map((shape) => `${shape.shape} (${shape.source})`),
      ...EDGE_RUNTIME_TOOLING.filter((dep) => deps[dep] !== undefined).map((dep) => `edge runtime tooling: ${dep}`),
      ...serverEntries(cwd, manifest).map((file) => `server entry: ${file}`),
      // Node's built-in server, wherever its entry is (the check serverFound counts too).
      ...nodeHttpServerEntries(cwd).map((file) => `node http server: ${file}`),
    ];
  } catch {
    return ['the project could not be read'];
  }
}

/**
 * Whether nothing in the project takes HTTP requests: no server sign, and every source file read with none
 * that serves or exports a request handler (a queue worker, a script). A request guard has nothing to
 * screen there.
 */
export function noRequestEntry(cwd: string): boolean {
  return serverSigns(cwd).length === 0 && noSourceTakesRequests(cwd);
}

/** Next.js's and React Router's own packages: no server where the config builds without one. */
const FRAMEWORK_PACKAGES = { nextjs: ['next'], 'react-router': ['@react-router/dev', '@react-router/node', '@react-router/serve'] };

/** The setting that makes this app's framework build files only, with no server in the output. Null: it serves. */
export function buildsWithoutServer(cwd: string, framework: keyof typeof FRAMEWORK_PACKAGES): string | null {
  const manifest = readManifest(cwd);
  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  if (!FRAMEWORK_PACKAGES[framework].some((dep) => deps[dep] !== undefined)) return null;
  const ts = sourceCompiler(cwd) ?? undefined;
  return framework === 'nextjs' ? nextExportConfig(cwd, ts) : reactRouterSpaConfig(cwd, ts);
}

export function classifyArchitecture(cwd: string): ArchitectureVerdict {
  let manifest: Manifest;
  let shapes: ReturnType<typeof detectDeploymentShapes>;
  try {
    manifest = readManifest(cwd);
    shapes = detectDeploymentShapes(cwd);
  } catch {
    // A project this cannot read says nothing about itself, and silence is not a static build.
    return {
      requestPath: 'unknown',
      evidence: [],
      note: 'This project could not be inspected, so whether it has a request path is unknown.',
    };
  }

  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  const exported = buildsWithoutServer(cwd, 'nextjs');
  const spa = buildsWithoutServer(cwd, 'react-router');
  const unused = [...(exported === null ? [] : FRAMEWORK_PACKAGES.nextjs), ...(spa === null ? [] : FRAMEWORK_PACKAGES['react-router'])];
  const servers = serverDependencies(deps).filter((dep) => !unused.includes(dep));
  const clientOnly = clientOnlyBundle(cwd);
  const statics = plainHtmlSite(cwd)
    ? [PLAIN_HTML_LABEL]
    : [
      ...staticGenerators(deps),
      ...(exported === null ? [] : [`Next.js with ${exported}`]),
      ...(spa === null ? [] : [`React Router with ${spa}`]),
      ...(clientOnly === null ? [] : [clientOnly]),
    ];

  // Only a shape that SERVES counts towards `server`: a worker entry, or a provider function directory
  // with source in it. A platform config is not one (see the header); a bare root `api/` folder and a
  // wrangler config are ambiguous enough to block `none` without supporting `server`.
  const serving = shapes.filter((shape) => shape.evidence === 'runtime-entry');
  const ambiguous = [
    ...shapes
      .filter((shape) => shape.evidence === 'layout' || RUNTIME_AMBIGUOUS_SHAPES.has(shape.shape))
      .map((shape) => `${shape.shape} (${shape.source})`),
    ...EDGE_RUNTIME_TOOLING.filter((dep) => deps[dep] !== undefined).map((dep) => `edge runtime tooling: ${dep}`),
    ...serverEntries(cwd, manifest).map((file) => `server entry: ${file}`),
  ];

  // The functions that serve are deployed apart from the build, on a runtime of their own, and the build
  // is a client bundle whose scripts run only a client bundler: nothing this build makes receives a request.
  const separate = serving.filter((shape) => SEPARATE_RUNTIME_SHAPES.has(shape.shape)).map((shape) => shape.source);
  if (servers.length === 0 && separate.length > 0 && separate.length === serving.length && ambiguous.length === 0 && scriptsOnlyBuildClient(manifest.scripts)) {
    const bundle = clientOnlyBundle(cwd, { separate });
    if (bundle !== null) {
      return {
        requestPath: 'elsewhere',
        evidence: [`static build: ${bundle}`, ...separate.map((dir) => `deployed apart, on Deno: ${dir}`)],
        separate,
        note:
          `No server code was found in this project's build, a ${bundle}: the guard and dormant probes need a ` +
          `server, so neither was added. The functions in ${separate.join(', ')} run on Deno, deployed from ` +
          'their own source and imports, and this command does not wire them. The widget and dependency ' +
          'scanning still apply.',
      };
    }
  }

  if (servers.length > 0 || serving.length > 0) {
    return {
      requestPath: 'server',
      evidence: [
        ...servers.map((dep) => `server dependency: ${dep}`),
        ...serving.map((shape) => `serves requests: ${shape.shape} (${shape.source})`),
      ],
      note: 'This project receives requests, so runtime protection applies to them.',
    };
  }

  if (statics.length > 0 && ambiguous.length === 0) {
    return {
      requestPath: 'none',
      evidence: statics.map((label) => `static build: ${label}`),
      note:
        `This project builds a static site (${statics.join(', ')}) and nothing in it receives a request, ` +
        'so there is no request path for a runtime guard to attach to. Dependency monitoring and the ' +
        'Patchstack Connector still apply; runtime protection does not.',
    };
  }

  return {
    requestPath: 'unknown',
    evidence: [...statics.map((label) => `static build: ${label}`), ...ambiguous.map((source) => `ambiguous: ${source}`)],
    note:
      'Neither a request path nor a purely static build could be identified here. An unparsed framework ' +
      'looks exactly like this, so protection is scaffolded and its wiring left to be finished rather ' +
      'than assumed unnecessary.',
  };
}
