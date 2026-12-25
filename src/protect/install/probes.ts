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
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type tsType from 'typescript';
import { writeProjectFileSync } from '../../safe-file.js';
import { parsedSource, sourceCompiler, type Compiler } from './syntax.js';
import { compiler, NO_COMPILER } from '../../probes/transform.js';
import { instrumentingApps, instrumentsOwn as partInstrumentsOwn, NAMES_INSTRUMENT, reconcileAfterRemoval } from '../../probes/workspace.js';
import { PROBE_MAP_FILE } from '../probes/core.js';
import { bakeSiteUuid, hasDependency, log, read, templatesDir } from './util.js';
import { workspacePackageDirs } from './workspaces.js';
import type { VerifyCheck } from './types.js';
import { clientBundlerBuild, scriptChain, scriptCommand, scriptsOnlyBuildClient, sequentialSteps, serverSigns } from '../../architecture.js';
import { clientOnlyBundle } from '../../map/surface.js';
import { nestedTurbopackRules } from '../../probes/webpack.js';
import { denoProject } from './generic.js';

const MODULE = '@patchstack/connect/probes';
const EXTENSIONS = ['ts', 'mts', 'js', 'mjs', 'cjs', 'cts'];

/**
 * The conventional Vite config names, in Vite's own lookup order (Vite 8's `DEFAULT_CONFIG_FILES`): with no
 * `--config`, Vite reads the first of these that exists in the project root and ignores the rest.
 */
export const VITE_CONFIG_FILES = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts'] as const;

/**
 * Every conventional Vite config in `root` (relative to `cwd`, the folder a `vite` command runs in or the
 * project root it names), in Vite's own lookup order, as the app names it.
 */
export function conventionalViteConfigs(cwd: string, root = '.'): string[] {
  return VITE_CONFIG_FILES.map((name) => appPath(cwd, join(root, name))).filter((name) => existsSync(join(cwd, name)));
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
  /**
   * Steps left to the hand for the wiring to be complete (a config this could not edit): the installer
   * reports each as something still to do, where `hint` only explains.
   */
  manual?: string[];
}

/** Several wirings as one: every file changed, every hint and every step left to the hand. */
function mergeWirings(parts: ProbeWiring[]): ProbeWiring {
  const hints = parts.map((p) => p.hint).filter((h): h is string => h !== null);
  const manual = parts.flatMap((p) => p.manual ?? []);
  return {
    changed: [...new Set(parts.flatMap((p) => p.changed))],
    hint: hints.length > 0 ? [...new Set(hints)].join('\n') : null,
    ...(manual.length > 0 ? { manual: [...new Set(manual)] } : {}),
  };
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
  if (EDGE_DEPLOY.some((name) => hasDependency(cwd, name)) || EDGE_CONFIG.some((name) => existsSync(join(cwd, name)))) return false;
  // Hono runs anywhere: on Node only with its Node server.
  if (stack === 'generic' && hasDependency(cwd, 'hono') && !hasDependency(cwd, '@hono/node-server')) return false;
  return adapters === true || adapters.some((name) => hasDependency(cwd, name));
}

/**
 * The on-disk include for the app at `cwd` wired by `stack`:
 *   - on a Node server, every production dependency (`*`), the packages with published advisories and
 *     the stack's framework profile;
 *   - for Next.js, the packages with advisories, its server, the packages it loads from node_modules
 *     rather than bundling (`profile:next-externals`) and those the config names in
 *     `serverExternalPackages`;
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
  const node = nodeServer(cwd, stack);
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

/**
 * Where the generic guard was scaffolded, the build runs a client bundler, and nothing in the project
 * points at a server (`serverSigns`): what the build makes may only ever run in a browser. Probes there
 * would reach no server and add to what the next build bundles. Only where the scripts run nothing but a
 * client bundler (`scriptsOnlyBuildClient`) and every source was read and none serves (`clientOnlyBundle`)
 * is that certain: then no step is added, and one an earlier run added is taken out. Short of that
 * (a `start` script that runs a server the signs did not name, say), no step is added and one already
 * there is kept.
 */
const NO_SERVER_HINT =
  'dormant probes: no server code was found (the build runs a client bundler, and there is no server dependency, ' +
  'server entry or SSR adapter), so only the post-build `probes instrument` step was skipped; the guard is in place. ' +
  'The widget and dependency scanning still apply. Once a server is wired, run `npx @patchstack/connect protect` again';
const UNSURE_SERVER_HINT =
  'dormant probes: no server dependency, server entry or SSR adapter was found, but the scripts or sources do not rule a ' +
  'server out, so no post-build `probes instrument` step was added; the guard is in place. If the app runs a server, ' +
  'add `patchstack-connect probes restore --best-effort` before the build and `patchstack-connect probes instrument --best-effort` after it';

const SIBLINGS_HINT =
  'dormant probes: no server code was found (the build runs a client bundler, and there is no server dependency, ' +
  'server entry or SSR adapter), so this package\'s dependencies get no probes. As a workspace package, its build puts back ' +
  'the original files the other packages\' `probes instrument` changed before it runs, and instruments again what they need after it';

/**
 * Whether the app at `cwd` builds from a node_modules a workspace shares: it is a workspace package, or the
 * root of one, so another package's `probes instrument` may have changed what its bundler reads.
 */
function sharesWorkspaceNodeModules(cwd: string): boolean {
  return workspacePackageDirs(resolve(cwd)).length > 0 || enclosingWorkspaceRoot(cwd) !== null;
}

/** The root of the workspace the package at `cwd` is a member of, or null where it is none's. */
export function enclosingWorkspaceRoot(cwd: string): string | null {
  const self = resolve(cwd);
  for (let up = dirname(self), i = 0; up !== dirname(up) && i < 8; up = dirname(up), i++) {
    if (workspacePackageDirs(up).some((dir) => resolve(dir) === self)) return up;
  }
  return null;
}

/**
 * A workspace package whose build is a client bundle and nothing else: no server of its own, and a
 * node_modules it shares with the other packages, which their `probes instrument` may change.
 */
export function browserOnlyWorkspaceMember(cwd: string): boolean {
  return enclosingWorkspaceRoot(cwd) !== null && clientBuildWithoutServer(cwd, 'generic') === 'client';
}

/**
 * A browser-only workspace package's build: the originals put back before it (another package's step may
 * have instrumented them), and after it what the packages that run `probes instrument` need instrumented
 * again (`--siblings`), never its own dependencies. A full step an earlier run added goes first.
 */
function wireSiblingsStep(cwd: string): ProbeWiring {
  return mergeWirings([wireSiblingsScript(cwd), wireOriginalsConfig(cwd)]);
}

function wireSiblingsScript(cwd: string): ProbeWiring {
  const current = (readPackageJson(cwd)?.data.scripts as Record<string, unknown> | undefined)?.build;
  const parts = typeof current === 'string' ? current.split(' && ').map((part) => part.trim()) : [];
  const at = parts.findIndex((part) => part === SIBLINGS_COMMAND || part.startsWith(`${SIBLINGS_COMMAND} `));
  const wired = at > 0 && parts[at] === stepAfter(parts.slice(0, at).join(' && '), SIBLINGS_COMMAND);
  if (wired && parts.slice(0, at).some((part) => RESTORE_STEP.test(part)) && !parts.some((part, i) => i !== at && NAMES_INSTRUMENT.test(part))) {
    log(SIBLINGS_HINT);
    return { changed: [], hint: SIBLINGS_HINT };
  }
  const changed = removeInstrumentStep(cwd);
  const pkg = readPackageJson(cwd);
  const scripts = pkg?.data.scripts as Record<string, unknown> | undefined;
  const build = scripts?.build;
  // A step written by hand is the application's: kept, and nothing added beside it.
  if (!pkg || !scripts || typeof build !== 'string' || build.trim() === '' || NAMES_INSTRUMENT.test(build)) {
    log(NO_SERVER_HINT);
    return { changed, hint: NO_SERVER_HINT };
  }
  const kept = build.split(' && ');
  // After a build that changes folder (`cd web && vite build`), the step names the package's.
  const siblings = stepAfter(build, SIBLINGS_COMMAND);
  if (siblings === null) {
    const hint = folderLostHint(build, SIBLINGS_COMMAND);
    log(hint);
    return { changed, hint, manual: [hint] };
  }
  scripts.build = [...(kept.some((part) => RESTORE_STEP.test(part.trim())) ? [] : [RESTORE]), ...kept, siblings].join(' && ');
  writePackageJson(cwd, pkg);
  log(`added \`${RESTORE}\` before the build and \`${SIBLINGS_COMMAND}\` after it in package.json build script`);
  log(SIBLINGS_HINT);
  return { changed: [...new Set([...changed, 'package.json'])], hint: SIBLINGS_HINT };
}

/** The Vite plugin that only reads originals, for a browser-only workspace package. */
const ORIGINALS_PLUGIN = 'patchstackProbeOriginals';
/** The config written where a browser-only workspace package built with Vite has none. */
const ORIGINALS_CONFIG_FILE = 'vite.config.mjs';
const ORIGINALS_CONFIG = `import { ${ORIGINALS_PLUGIN} } from '${MODULE}';\n\nexport default { plugins: [${ORIGINALS_PLUGIN}()] };\n`;
const ORIGINALS_MANUAL = `add \`${ORIGINALS_PLUGIN}()\` from '${MODULE}' to the Vite config's plugins, so \`vite dev\` and \`vite build\` read the original dependency files`;

/** Whether the app at `cwd` builds or serves with Vite. */
function usesVite(cwd: string): boolean {
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  return hasDependency(cwd, 'vite') || viteCommands(scripts).length > 0;
}

/** One `vite` command of a script: the config it names, and the project root it reads the conventional one in. */
interface ViteCommand {
  /** The config `--config` or `-c` names, relative to the folder the script runs in; null where none. */
  config: string | null;
  /** The project root (`vite web`, `vite build web`), relative to that folder; `.` where none is given. */
  root: string;
  /** A root or config a shell expands (a variable, a glob, `~`): which file it is cannot be known here. */
  unknown: boolean;
  /** The `cd` before it whose folder is not known here, so neither is the folder the command runs in; else null. */
  folder: string | null;
}

/** Vite's commands that take a project root, by every name its CLI knows them by. */
const VITE_SUBCOMMANDS = new Set(['build', 'preview', 'optimize', 'serve', 'dev']);
/**
 * Flags of Vite's CLI that take no value, by command (Vite 8's definitions): every other flag takes the
 * next word as its value unless that starts with `-`, as the CLI's parser does, so that word is no root.
 */
const VITE_GLOBAL_SWITCHES = ['clearScreen', 'h', 'help', 'v', 'version'];
const VITE_SWITCHES: Record<string, readonly string[]> = {
  dev: ['cors', 'strictPort', 'force', 'experimentalBundle'],
  build: ['emptyOutDir', 'w', 'watch', 'app'],
  optimize: ['force'],
  preview: ['strictPort'],
};
/** What a shell would expand before Vite sees it. */
const SHELL_EXPANDED = /[$`*?[\]{}]|^~/;

/** `--strict-port` as the CLI reads it: `strictPort`. */
const camel = (name: string) => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/**
 * A `vite` command's arguments as Vite's CLI parses them for `command`: its positionals and the
 * `--config` value. A flag that takes a value takes the next word unless that starts with `-`; a group of
 * short flags (`-wc file`) gives it to the last one; `--` ends the options, and what follows is no root.
 */
function viteArgs(args: readonly string[], command: string): { positionals: string[]; config: string | null } {
  const switches = new Set([...VITE_GLOBAL_SWITCHES, ...(VITE_SWITCHES[command] ?? [])]);
  const positionals: string[] = [];
  let config: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    if (arg.startsWith('--no-')) continue;
    const body = arg.replace(/^-{1,2}/, '');
    const eq = body.indexOf('=');
    const flag = eq === -1 ? body : body.slice(0, eq);
    const name = camel(arg.startsWith('--') ? flag : flag.slice(-1));
    let value: string | null = eq === -1 ? null : body.slice(eq + 1);
    const next = args[i + 1];
    if (value === null && next !== undefined && !next.startsWith('-')) {
      if (!switches.has(name)) {
        value = next;
        i++;
      } else if (next === 'true' || next === 'false') {
        // A switch hands any other word back to the positionals.
        i++;
      }
    }
    if ((name === 'config' || name === 'c') && value !== null) config = value;
  }
  return { positionals, config };
}

/**
 * Each `vite` command in the scripts (`vite`, `vite dev`, `vite build`, `vite preview`, run directly or
 * through npx, pnpm exec, yarn, bunx or cross-env), read as Vite's CLI reads it: the config it names by
 * `--config` or `-c` (`--config x`, `--config=x`, `-c x`), and its project root (`vite web`, `vite build
 * web`), where Vite looks for the conventional config.
 */
function viteCommands(scripts: Record<string, unknown>): ViteCommand[] {
  const found: ViteCommand[] = [];
  for (const value of Object.values(scripts)) {
    if (typeof value !== 'string') continue;
    // Each command in the folder it runs in: `cd web && vite build` reads web's config.
    for (const step of scriptChain(value).steps) {
      const command = scriptCommand(step.text);
      if (command?.tool !== 'vite') continue;
      // The CLI takes the first positional as the command where it names one, and as the dev server's root
      // where it does not; each command knows its own switches.
      let parsed = viteArgs(command.args, 'dev');
      const sub = parsed.positionals[0];
      if (sub !== undefined && VITE_SUBCOMMANDS.has(sub)) {
        parsed = viteArgs(command.args, sub === 'serve' ? 'dev' : sub);
        if (parsed.positionals[0] === sub) parsed.positionals.shift();
      }
      const root = parsed.positionals[0] ?? '.';
      const config = parsed.config;
      const unknown = SHELL_EXPANDED.test(root) || (config !== null && SHELL_EXPANDED.test(config));
      if (step.dir === null) {
        found.push({ config, root, unknown, folder: step.why ?? 'cd' });
        continue;
      }
      // Vite resolves `--config` and the root against the folder it runs in.
      const at = (file: string) => (isAbsolute(file) || unknown ? file : posix.join(step.dir!, file));
      found.push({ config: config === null ? null : at(config), root: at(root), unknown, folder: null });
    }
  }
  return found;
}

/** `path` relative to `cwd`, with forward slashes: how the installer names a file of the app. */
const appPath = (cwd: string, path: string) => relative(cwd, resolve(cwd, path)).split(sep).join('/') || '.';
/** Whether an app path leaves the app's folder. */
const outside = (file: string) => file === '..' || file.startsWith('../') || isAbsolute(file);

/**
 * The Vite configs the app's scripts use: each one a `vite` command names (relative to the folder the
 * script runs in, as Vite resolves it), and the conventional one in the project root of each command that
 * names none (Vite looks for it there), or in the app's folder where no script runs Vite. A dev server and
 * a build may each read a different file, and each needs Connect's plugin. A command whose root or config
 * a shell expands is `unknown`: which file it reads is left to the hand.
 */
export function viteConfigsInUse(cwd: string): { named: string[]; roots: string[]; unknown: string[]; folders: string[] } {
  const commands = viteCommands((readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>);
  const named = new Set<string>();
  const roots = new Set<string>();
  const unknown = new Set<string>();
  const folders = new Set<string>();
  for (const command of commands) {
    if (command.folder !== null) folders.add(command.folder);
    else if (command.unknown) unknown.add(command.config ?? command.root);
    else if (command.config !== null) named.add(appPath(cwd, command.config));
    else roots.add(appPath(cwd, command.root));
  }
  if (commands.length === 0) roots.add('.');
  return { named: [...named], roots: [...roots], unknown: [...unknown], folders: [...folders] };
}

/**
 * The Vite configs the scripts use that are there inside the app: each one named, and every conventional
 * one in each project root (any of them may carry the plugin). What removal and the checks look at.
 */
function scriptViteConfigs(cwd: string): string[] {
  const { named, roots } = viteConfigsInUse(cwd);
  const conventional = roots.filter((root) => !outside(root)).flatMap((root) => conventionalViteConfigs(cwd, root));
  return [...new Set([...conventional, ...named.filter((file) => !outside(file) && existsSync(join(cwd, file)))])];
}

/** A project root with more than one conventional Vite config: its configs, in Vite's own lookup order. */
interface SeveralViteConfigs {
  root: string;
  files: string[];
}

/**
 * The Vite config files the app's scripts use, that are there or named, conventional first; each project
 * root a command reads a conventional config in that has none; each that has more than one (left to the
 * hand, see `severalViteConfigs`); and each command whose root or config cannot be known. A `--config`
 * names its file outright, as it does for Vite, so no conventional config is looked for there.
 */
function viteConfigFiles(cwd: string): { files: string[]; missingRoots: string[]; several: SeveralViteConfigs[]; unknown: string[]; folders: string[] } {
  const { named, roots, unknown, folders } = viteConfigsInUse(cwd);
  const found: string[] = [];
  const missingRoots: string[] = [];
  const several: SeveralViteConfigs[] = [];
  for (const root of roots) {
    const configs = outside(root) ? [] : conventionalViteConfigs(cwd, root);
    if (configs.length === 1) found.push(configs[0]!);
    else if (configs.length > 1) several.push({ root, files: configs });
    else missingRoots.push(root);
  }
  return { files: [...new Set([...found, ...named])], missingRoots, several, unknown, folders };
}

/**
 * A project root with more than one conventional Vite config: nothing to do where the one Vite reads (the
 * first in its own order) already carries the plugin; otherwise a manual step naming them all, since which
 * one the app means is not guessed.
 */
function severalViteConfigs(cwd: string, { root, files }: SeveralViteConfigs, present: RegExp, todo: string): ProbeWiring {
  if (present.test(read(join(cwd, files[0]!)))) return { changed: [], hint: null };
  const hint = `dormant probes: ${severalViteConfigsReason(files, root === '.' ? '' : ` in ${root}`)}; ${todo}`;
  log(hint);
  return { changed: [], hint, manual: [hint] };
}

/** A file in a project root, as the app names it. */
const configIn = (root: string, file: string) => (root === '.' ? file : `${root}/${file}`);

/** The manual step for a `vite` command that runs after a `cd` whose folder is not known here. */
function unknownViteFolder(cd: string, todo: string): ProbeWiring {
  const hint = `dormant probes: a script runs Vite after \`${cd}\`, so the folder it runs in, and which config it reads, is not known here; ${todo.replace("the Vite config's", "that config's")}`;
  log(hint);
  return { changed: [], hint, manual: [hint] };
}

/** The manual step for a `vite` command whose root or config a shell expands. */
function unknownViteRoot(what: string, todo: string): ProbeWiring {
  const hint = `dormant probes: a script runs Vite with \`${what}\`, which the shell expands, so which config it reads is not known here; ${todo.replace("the Vite config's", "that config's")}`;
  log(hint);
  return { changed: [], hint, manual: [hint] };
}

/**
 * Add `plugin()` from Connect to the plugins of the Vite config `file` (relative to `cwd`). A config that
 * already has Connect's plugin (`present`) is left as it is; one this cannot reach, read or edit is left to
 * the hand, with `todo` saying what to add.
 */
function wireViteConfigFile(cwd: string, file: string, plugin: string, present: RegExp, todo: string, done: string): ProbeWiring {
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; ${todo.replace("the Vite config's", `${file}'s`)}`;
    log(hint);
    return { changed: [], hint, manual: [hint] };
  };
  if (outside(file)) return manual(`${file}, which a script names, is outside the package`);
  if (!existsSync(join(cwd, file))) return manual(`${file}, which a script names, is not there`);
  const ts = sourceCompiler(cwd);
  if (!ts) return manual('no TypeScript parser to read the config with');
  const source = read(join(cwd, file));
  if (present.test(source)) return { changed: [], hint: null };
  const tree = parsedSource(ts, file, source);
  if (!tree) return manual(`${file} does not parse`);
  const edits = arrayEdits(ts, tree, 'vite', plugin);
  if (!edits) return manual(`${file} is not in a shape this can edit`);
  let out = source;
  for (const edit of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, edit.at) + edit.text + out.slice(edit.at);
  writeProjectFileSync(cwd, file, out);
  log(`added ${plugin}() to ${file}, ${done}`);
  return { changed: [file], hint: null };
}

/**
 * A browser-only workspace package that builds with Vite: Connect's plugin that adds no probes and reads
 * the original of every dependency file another package's \`probes instrument\` changed, in \`vite build\`,
 * in \`vite dev\` and in its dependency prebundling, in every config the scripts use (a dev server and a
 * build may each name their own). A config with Connect's full plugin already does that. Where a `vite`
 * command uses the conventional config and the package has none, a config with only this plugin is
 * written: Vite's defaults otherwise.
 */
function wireOriginalsConfig(cwd: string): ProbeWiring {
  if (!usesVite(cwd)) return { changed: [], hint: null };
  const { files, missingRoots, several, unknown, folders } = viteConfigFiles(cwd);
  const present = /\b(patchstackProbes|patchstackProbeOriginals)\b/;
  const parts = files.map((file) => wireViteConfigFile(cwd, file, ORIGINALS_PLUGIN, present, ORIGINALS_MANUAL, 'so Vite reads the original dependency files'));
  for (const one of several) parts.push(severalViteConfigs(cwd, one, present, ORIGINALS_MANUAL));
  for (const root of missingRoots) {
    // A root outside the package, or one that is not there, is not the installer's to write into.
    if (outside(root) || !existsSync(join(cwd, root))) {
      const hint = `dormant probes: a script runs Vite in ${root}, ${outside(root) ? 'outside the package' : 'which is not there'}; ${ORIGINALS_MANUAL.replace("the Vite config's", "that Vite config's")}`;
      log(hint);
      parts.push({ changed: [], hint, manual: [hint] });
      continue;
    }
    const file = configIn(root, ORIGINALS_CONFIG_FILE);
    writeProjectFileSync(cwd, file, ORIGINALS_CONFIG);
    log(`added ${file}, so Vite reads the original dependency files`);
    parts.push({ changed: [file], hint: null });
  }
  for (const what of unknown) parts.push(unknownViteRoot(what, ORIGINALS_MANUAL));
  for (const cd of folders) parts.push(unknownViteFolder(cd, ORIGINALS_MANUAL));
  return mergeWirings(parts);
}

/** Take out what \`wireOriginalsConfig\` added: the config it wrote, or the plugin in the app's own configs. */
function unwireOriginalsConfig(cwd: string): string[] {
  const removed: string[] = [];
  // The config it wrote, in the app's folder and in each project root a script names.
  for (const root of new Set(['.', ...viteConfigsInUse(cwd).roots])) {
    if (outside(root)) continue;
    const file = configIn(root, ORIGINALS_CONFIG_FILE);
    const created = join(cwd, file);
    if (existsSync(created) && read(created) === ORIGINALS_CONFIG) {
      rmSync(created);
      removed.push(file);
    }
  }
  return [...removed, ...unwireArrayConfig(cwd, ORIGINALS_PLUGIN)];
}

function clientBuildWithoutServer(cwd: string, stack: string): 'client' | 'unsure' | null {
  if (stack !== 'generic') return null;
  const scripts = readPackageJson(cwd)?.data.scripts as Record<string, unknown> | undefined;
  const build = scripts?.build;
  if (typeof build !== 'string' || !sequentialSteps(build).some((step) => clientBundlerBuild(step))) return null;
  if (serverSigns(cwd).length > 0) return null;
  return scriptsOnlyBuildClient(scripts) && clientOnlyBundle(cwd) !== null ? 'client' : 'unsure';
}

/** Add dormant probes to the build of the app at `cwd`, which the adapter `stack` wired. */
export function wireProbes(cwd: string, stack: string): ProbeWiring {
  const noServer = clientBuildWithoutServer(cwd, stack);
  if (noServer === 'client') {
    // In a workspace, the node_modules its build reads is one other packages may instrument: the build
    // puts back the originals first, and then instruments again what those packages need.
    if (sharesWorkspaceNodeModules(cwd)) return wireSiblingsStep(cwd);
    log(NO_SERVER_HINT);
    return { changed: [...new Set([...removeInstrumentStep(cwd), ...unwireOriginalsConfig(cwd)])], hint: NO_SERVER_HINT };
  }
  // No longer browser-only: the plugin that only reads originals would keep probes out of a server build.
  const originals = unwireOriginalsConfig(cwd);
  const wired = wireServerProbes(cwd, stack, noServer);
  return originals.length > 0 ? { ...wired, changed: [...new Set([...originals, ...wired.changed])] } : wired;
}

function wireServerProbes(cwd: string, stack: string, noServer: 'client' | 'unsure' | null): ProbeWiring {
  // Not certain: a step already there is kept (and brought up to date below); none is added.
  if (noServer === 'unsure' && !hasInstrumentStep(cwd)) {
    log(UNSURE_SERVER_HINT);
    return { changed: [], hint: UNSURE_SERVER_HINT };
  }
  // Deno runs no package.json scripts on install and has no build step of its own: its start task does it.
  if (denoProject(cwd)) return wireDenoStart(cwd);
  const kind = STACKS[stack];
  const include = probeInclude(cwd, stack);
  if (kind === undefined && include === null) {
    log(RUNTIME_HINT);
    return { changed: [], hint: RUNTIME_HINT };
  }
  const config = kind !== undefined ? wireConfig(cwd, kind) : null;
  // Before the build only where a Connect build plugin is in the config, which puts the originals back in
  // browser bundles; anywhere else after it, so no bundler of the app's reads an instrumented file. A
  // Worker is the exception: wrangler bundles node_modules into it on every deploy and dev run, which a
  // build script need not precede, so the step runs after install, and nothing puts the originals back.
  // Before Next.js 16, a Turbopack that takes no rule telling the browser build from the server's (before
  // the rules nested by condition of Next.js 15) leaves the config wrapper unable to give the browser the
  // originals: under `next build --turbopack` the step runs after the build, as it does without a plugin.
  const plugin = config !== null && config.hint === null && !(kind === 'next' && nextTurbopackWithoutRules(cwd));
  const worker = include !== null && wranglerWorker(cwd, stack);
  // Yarn Plug'n'Play keeps packages in zip archives, which no step can change: a Node server gets the
  // load-time hooks in its start script instead.
  const pnp = include !== null && !plugin && yarnPnp(cwd);
  const parts = [
    ...(config ? [config] : []),
    ...(include !== null ? [pnp ? wirePnpStart(cwd, stack) : wireInstrumentScript(cwd, include, worker ? { afterInstall: true } : { beforeBuild: plugin })] : []),
    ...(kind === 'next' ? [wireNextInstrumentation(cwd)] : []),
  ];
  return mergeWirings(parts);
}

/**
 * Whether the app at `cwd` builds with Turbopack (`next build --turbopack`) on a Next.js that takes none
 * of the config wrapper's rules: before 16, and without the rules nested by condition of Next.js 15.
 */
export function nextTurbopackWithoutRules(cwd: string): boolean {
  const build = (readPackageJson(cwd)?.data.scripts as Record<string, unknown> | undefined)?.build;
  if (typeof build !== 'string' || !/\bnext build\b[^&|;]*\s--turbo(?:pack)?\b/.test(build)) return false;
  const major = appNextMajor(cwd);
  return !(major >= 16) && !(major === 15 && nestedTurbopackRules(cwd).rules);
}

/**
 * A Worker that wrangler bundles: the generic guard, a wrangler config or dependency, and no client bundler
 * in the build script (whose output a step after install would reach).
 */
export function wranglerWorker(cwd: string, stack: string): boolean {
  if (stack !== 'generic') return false;
  if (!EDGE_CONFIG.some((name) => existsSync(join(cwd, name))) && !hasDependency(cwd, 'wrangler')) return false;
  const build = (readPackageJson(cwd)?.data.scripts as Record<string, unknown> | undefined)?.build;
  return typeof build !== 'string' || !sequentialSteps(build).some((step) => clientBundlerBuild(step));
}

function wireConfig(cwd: string, kind: Kind): ProbeWiring {
  if (kind === 'vite') return wireViteConfigs(cwd);
  const base = kind === 'next' ? 'next.config' : 'nuxt.config';
  const file = EXTENSIONS.map((ext) => `${base}.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = sourceCompiler(cwd);
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; ${MANUAL[kind]}`;
    log(hint);
    return { changed: [], hint, manual: [hint] };
  };
  if (!file) return manual(`no ${base} file`);
  if (!ts) return manual('no TypeScript parser to read the config with');
  const source = read(join(cwd, file));
  if (/\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(source)) return { changed: [], hint: null };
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

/**
 * A Vite app: Connect's plugin in every config its scripts use, the conventional one and each a `vite`
 * command names with `--config` (a dev server and a build may read different files). Where one cannot be
 * edited, the wiring is incomplete: the step then runs after the build, and the config is left to the hand.
 */
function wireViteConfigs(cwd: string): ProbeWiring {
  const { files, missingRoots, several, unknown, folders } = viteConfigFiles(cwd);
  const parts = files.map((file) => wireViteConfigFile(cwd, file, 'patchstackProbes', /\bpatchstackProbes\b/, MANUAL.vite, 'so its builds carry dormant probes'));
  for (const one of several) parts.push(severalViteConfigs(cwd, one, /\bpatchstackProbes\b/, MANUAL.vite));
  for (const root of missingRoots) {
    const hint = `dormant probes: no vite.config file${root === '.' ? '' : ` in ${root}`}; ${MANUAL.vite}`;
    log(hint);
    parts.push({ changed: [], hint, manual: [hint] });
  }
  for (const what of unknown) parts.push(unknownViteRoot(what, MANUAL.vite));
  for (const cd of folders) parts.push(unknownViteFolder(cd, MANUAL.vite));
  return mergeWirings(parts);
}

interface Edit {
  at: number;
  text: string;
}

const unwrap = (ts: Compiler, node: tsType.Expression): tsType.Expression => {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
};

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
function arrayEdits(ts: Compiler, tree: tsType.SourceFile, kind: 'vite' | 'nuxt', plugin?: string): Edit[] | null {
  const found = exported(ts, tree);
  if (!found) return null;
  let node = unwrap(ts, found.node);
  // defineConfig({...}) / defineNuxtConfig({...}), or the object itself.
  if (ts.isCallExpression(node) && node.arguments.length === 1) node = unwrap(ts, node.arguments[0]!);
  if (!ts.isObjectLiteralExpression(node)) return null;
  const key = kind === 'vite' ? 'plugins' : 'modules';
  const name = plugin ?? (kind === 'vite' ? 'patchstackProbes' : 'patchstackProbesNuxt');
  const call = `${name}()`;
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
  const array = unwrap(ts, prop.initializer);
  if (!ts.isArrayLiteralExpression(array)) return null;
  const elements = array.elements;
  if (elements.length === 0) return [imp, { at: array.getStart(tree) + 1, text: call }];
  const last = elements[elements.length - 1]!;
  return [imp, { at: last.end, text: `, ${call}` }];
}


// --- `probes instrument` in the app's scripts ------------------------------------------------------------

const instrumentCommand = (include: string | null, bestEffort = true) =>
  `${INSTRUMENT}${include ? ` --include "${include}"` : ''}${bestEffort ? ' --best-effort' : ''}`;
/** What a browser-only workspace package runs after its build: what the others need, not its own. */
const SIBLINGS_COMMAND = 'patchstack-connect probes instrument --siblings --best-effort';

/**
 * The folder argument a step added after `script` needs to name the package's own folder, from wherever
 * the script's `cd` left the shell: '' where it is still there, `..` from a folder inside it (`cd web &&
 * vite build`), null where that folder is not known here or is outside the package.
 */
function backFrom(script: string): string | null {
  const { end } = scriptChain(script);
  if (end === null || isAbsolute(end) || outside(end)) return null;
  return end === '.' ? '' : posix.relative(end, '.');
}

/** `step` (one this installer writes) run on the package's folder from where `before` leaves the shell. */
function stepAfter(before: string, step: string, base = step): string | null {
  const back = backFrom(before);
  if (back === null) return null;
  return back === '' ? step : step.replace(base, `${base} ${back}`);
}

/** A step not added: the script before it leaves the shell in a folder the step cannot name. */
function folderLost(script: string, step: string): ProbeWiring {
  const hint = folderLostHint(script, step);
  log(hint);
  return { changed: [], hint, manual: [hint] };
}

/** The manual step where a build changes folder in a way the step after it cannot follow. */
function folderLostHint(script: string, step: string): string {
  const { endWhy } = scriptChain(script);
  return `dormant probes: the build script ends in a folder not known here${endWhy === null ? ' (outside the package)' : ` (after \`${endWhy}\`)`}; add \`${step}\` with the package's folder after the build`;
}

/** Whether a script instruments its own app's dependencies: a `probes instrument` without `--siblings`. */
const instrumentsOwn = (value: unknown) => typeof value === 'string' && value.split('&&').some(partInstrumentsOwn);

/** Whether a script of the app at `cwd` runs `probes instrument` for its own dependencies, however it was written. */
export function hasInstrumentStep(cwd: string): boolean {
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  return Object.values(scripts).some(instrumentsOwn);
}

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
export function wireInstrumentScript(cwd: string, include: string | null, options: { beforeBuild?: boolean; afterInstall?: boolean } = {}): ProbeWiring {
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
  let moved = false;
  if (options.afterInstall === true && typeof scripts.build === 'string') {
    // A step this or an earlier version wrote into the build, and its restore, give way to the one after install.
    const parts = scripts.build.split(' && ');
    let kept = parts.filter((part) => !WRITTEN_STEP.test(part.trim()));
    if (!kept.some((part) => NAMES_INSTRUMENT.test(part))) kept = kept.filter((part) => !WRITTEN_RESTORE.test(part.trim()));
    if (kept.length !== parts.length) {
      if (kept.length === 0) delete scripts.build;
      else scripts.build = kept.join(' && ');
      moved = true;
    }
  }
  const existingName = Object.keys(scripts).find((name) => typeof scripts[name] === 'string' && NAMES_INSTRUMENT.test(scripts[name] as string));
  const inPostinstall = existingName === 'postinstall' || (existingName === undefined && (options.afterInstall === true || scripts.build === undefined));
  const alone = existingName === 'postinstall'
    ? !(scripts.postinstall as string).includes(' && ')
    : existingName === undefined && (options.afterInstall === true || scripts.build === undefined) && scripts.postinstall === undefined;
  if (inPostinstall) command = alone ? `${base}${MISSING_COMMAND}` : `(${base}${MISSING_COMMAND})`;
  if (existingName !== undefined) {
    // A step exactly as this installer, or an earlier version of it, wrote it becomes today's, where it
    // stands in the chain; one written or changed by hand is kept, with a note where it differs.
    const parts = (scripts[existingName] as string).split(' && ');
    const at = parts.findIndex((part) => NAMES_INSTRUMENT.test(part));
    const step = at === -1 ? '' : parts[at]!.trim();
    // Where a `cd` before it moved the shell, today's step names the package's folder.
    const wanted = at > 0 ? (stepAfter(parts.slice(0, at).join(' && '), command, base) ?? command) : command;
    let edited = false;
    if (step !== wanted && at !== -1 && UPGRADABLE_STEP.test(step)) {
      parts[at] = wanted;
      edited = true;
      log(`updated the \`probes instrument\` step in package.json ${existingName} script to \`${wanted}\``);
    } else if (step !== wanted && include !== null && !step.includes(include)) {
      log(`dormant probes: a \`probes instrument\` step is already in package.json and is kept; the installer would now use \`--include "${include}"\``);
    }
    // A step this or an earlier version wrote before the build, where no build plugin now gives a browser
    // bundle the originals, moves after it.
    if (options.beforeBuild !== true && existingName === 'build' && at === 0 && parts.length > 1 && WRITTEN_STEP.test(parts[0]!.trim())) {
      parts.shift();
      const moved = stepAfter(parts.join(' && '), command, base);
      if (moved === null) return folderLost(parts.join(' && '), command);
      parts.push(moved);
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
    if (!edited && !moved) return { changed: [], hint: null };
    scripts[existingName] = parts.join(' && ');
    pkg.data.scripts = scripts;
    writePackageJson(cwd, pkg);
    return { changed: ['package.json'], hint: null };
  }
  const build = options.afterInstall === true ? undefined : scripts.build;
  const postinstall = scripts.postinstall;
  if (typeof build === 'string' && build.trim() !== '') {
    // After the build, the files instrumented by the last build are put back before this one, so no bundler
    // without the Connect build plugin reads them: a browser bundle never carries probes, however often
    // the app is built with the same node_modules, and whether or not PATCHSTACK_PROBES is on.
    if (options.beforeBuild === true) scripts.build = `${command} && ${build}`;
    else {
      // After a build that changes folder (`cd web && vite build`), the step names the package's.
      const after = stepAfter(build, command, base);
      if (after === null) return folderLost(build, command);
      scripts.build = `${RESTORE} && ${build} && ${after}`;
    }
  } else if (build === undefined) {
    if (postinstall !== undefined && (typeof postinstall !== 'string' || postinstall.trim() === '')) return manual('the postinstall script is not a command this can extend');
    const after = typeof postinstall === 'string' ? stepAfter(postinstall, command, base) : command;
    if (after === null) return folderLost(postinstall as string, command);
    scripts.postinstall = typeof postinstall === 'string' ? `${postinstall} && ${after}` : command;
  } else {
    return manual('the build script is not a command this can extend');
  }
  pkg.data.scripts = scripts;
  writePackageJson(cwd, pkg);
  log(`added \`${command}\` to package.json ${typeof build === 'string' ? 'build' : 'postinstall'} script`);
  return { changed: ['package.json'], hint: null };
}

// --- Yarn Plug'n'Play: the load-time hooks in the start script -------------------------------------------

const REGISTER_FLAG = '--import @patchstack/connect/probes/register';
/** `node`, its own flags, and the script it runs: one command, nothing chained. */
const NODE_START = /^node(?=\s)(?![^&|;]*[&|;])/;
const PNP_HINT =
  "dormant probes: Yarn Plug'n'Play keeps packages in zip archives, which `probes instrument` cannot change; start the " +
  `server with \`node ${REGISTER_FLAG}\` (under \`yarn\`, which loads Plug'n'Play), or set \`nodeLinker: node-modules\` in .yarnrc.yml and run \`npx @patchstack/connect protect\` again`;

/** Whether `cwd`, or the project above it, installs with Yarn Plug'n'Play (a `.pnp.cjs` beside its package.json). */
export function yarnPnp(cwd: string): boolean {
  for (let at = resolve(cwd), i = 0; i < 8; at = dirname(at), i++) {
    if (existsSync(join(at, '.pnp.cjs')) || existsSync(join(at, '.pnp.js'))) return true;
    if (at === dirname(at)) break;
  }
  return false;
}

/** Whether a script of the app at `cwd` starts Node with the load-time hooks. */
function startsWithHooks(scripts: Record<string, unknown>): boolean {
  return Object.values(scripts).some((value) => typeof value === 'string' && value.includes(REGISTER_FLAG));
}

/**
 * Under Yarn Plug'n'Play, a Node server's `start` script that runs `node` gets the load-time hooks, which
 * instrument packages as Node reads them out of the archives (every production dependency, framework
 * internals left out). Anything else (no start script, one that runs another tool, a server that may run
 * on an edge runtime, a Node before 20) is told how, and nothing changes.
 */
function wirePnpStart(cwd: string, stack: string): ProbeWiring {
  const manual = (): ProbeWiring => {
    log(PNP_HINT);
    return { changed: [], hint: PNP_HINT };
  };
  const pkg = readPackageJson(cwd);
  const scripts = (pkg?.data.scripts ?? {}) as Record<string, unknown>;
  if (startsWithHooks(scripts)) return { changed: [], hint: null };
  const start = scripts.start;
  if (!pkg || !nodeServer(cwd, stack) || typeof start !== 'string' || !NODE_START.test(start.trim())) return manual();
  // `--import` and the hooks it loads need Node 20 or later; an older Node would not start at all.
  if (Number(process.versions.node.split('.')[0]) < 20) return manual();
  scripts.start = start.trim().replace(NODE_START, `node ${REGISTER_FLAG}`);
  pkg.data.scripts = scripts;
  writePackageJson(cwd, pkg);
  log(`Yarn Plug'n'Play: added \`${REGISTER_FLAG}\` to package.json start script, so Node instruments packages as it loads them`);
  return { changed: ['package.json'], hint: null };
}

// --- Deno: `probes instrument` before the start task ------------------------------------------------------

/**
 * The step before the start task, pinned to the Connect version the app has installed (or, where none is
 * there yet, the one running this), so a start never fetches a newer, unreviewed release to run with
 * every permission.
 */
const denoStep = (version: string) => `deno run -A npm:@patchstack/connect@${version} probes instrument --best-effort`;
/** The step as this, or an earlier unpinned version, wrote it, at the start of the task. */
const DENO_WRITTEN = /^deno run -A npm:@patchstack\/connect(?:@[0-9A-Za-z.+-]+)? probes instrument --best-effort && /;
const DENO_HINT =
  'dormant probes for Deno: with `"nodeModulesDir": "auto"` (or "manual") in deno.json, run ' +
  `\`${denoStep('<version>')}\` (the installed @patchstack/connect version) after each \`deno install\` and before the ` +
  "app starts; without a node_modules folder, Deno's package cache cannot be instrumented";

/** The @patchstack/connect version the app at `cwd` has installed, else the one running this; null where neither reads. */
function connectVersion(cwd: string): string | null {
  for (const file of [join(cwd, 'node_modules', '@patchstack', 'connect', 'package.json'), ...ownManifests()]) {
    try {
      const manifest = JSON.parse(read(file)) as { name?: unknown; version?: unknown };
      if (manifest.name === CONNECT && typeof manifest.version === 'string' && /^[0-9A-Za-z.+-]+$/.test(manifest.version)) return manifest.version;
    } catch {
      // Not there, or not readable: the next one.
    }
  }
  return null;
}

/** This package's own manifest, from the built layout (dist/) or the source one (src/protect/install/). */
function ownManifests(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [join(here, '..', 'package.json'), join(here, '..', '..', '..', 'package.json')];
}

interface DenoConfig {
  text: string;
  data: { tasks?: Record<string, unknown>; nodeModulesDir?: unknown; [key: string]: unknown };
  indent: string;
}

function readDenoConfig(cwd: string): DenoConfig | null {
  const file = join(cwd, 'deno.json');
  if (!existsSync(file)) return null;
  const text = read(file);
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.tasks !== undefined && (typeof data.tasks !== 'object' || data.tasks === null || Array.isArray(data.tasks))) return null;
    return { text, data, indent: /^([ \t]+)"/m.exec(text)?.[1] ?? '  ' };
  } catch {
    return null;
  }
}

/** The start task's command: the string, or the `command` of the object form (Deno 2.1). */
function denoStartCommand(config: DenoConfig): string | null {
  const start = config.data.tasks?.start;
  if (typeof start === 'string') return start;
  if (start && typeof start === 'object' && typeof (start as { command?: unknown }).command === 'string') return (start as { command: string }).command;
  return null;
}

function setDenoStartCommand(config: DenoConfig, command: string): void {
  const start = config.data.tasks!.start;
  if (typeof start === 'string') config.data.tasks!.start = command;
  else (start as { command: string }).command = command;
}

function writeDenoConfig(cwd: string, config: DenoConfig): void {
  let out = JSON.stringify(config.data, null, config.indent) + (config.text.endsWith('\n') ? '\n' : '');
  if (config.text.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
  writeProjectFileSync(cwd, 'deno.json', out);
}

/**
 * A Deno project keeps npm packages in `node_modules` only with `nodeModulesDir` set (`auto`, `manual`, or
 * `true` before Deno 2), or with a package.json beside it (Deno 2 then defaults to `manual`). There its
 * start task first runs `probes instrument`, which skips files it already instrumented (a few
 * milliseconds) and never fails the start (`--best-effort`). Anything else is told how.
 */
function wireDenoStart(cwd: string): ProbeWiring {
  const manual = (): ProbeWiring => {
    log(DENO_HINT);
    return { changed: [], hint: DENO_HINT };
  };
  const config = readDenoConfig(cwd);
  if (!config) return manual();
  const command = denoStartCommand(config);
  const version = connectVersion(cwd);
  const step = version !== null ? denoStep(version) : null;
  if (command !== null && NAMES_INSTRUMENT.test(command)) {
    // A step this or an earlier version wrote, unpinned or pinned to another version, takes today's pin.
    const written = DENO_WRITTEN.exec(command);
    if (!written || step === null || written[0] === `${step} && `) return { changed: [], hint: null };
    setDenoStartCommand(config, `${step} && ${command.slice(written[0].length)}`);
    writeDenoConfig(cwd, config);
    log(`updated the \`probes instrument\` step in the deno.json start task to \`${step}\``);
    return { changed: ['deno.json'], hint: null };
  }
  const dir = config.data.nodeModulesDir;
  const local = dir === 'auto' || dir === 'manual' || dir === true || (dir === undefined && existsSync(join(cwd, 'package.json')));
  if (!local || command === null || command.trim() === '' || step === null) return manual();
  setDenoStartCommand(config, `${step} && ${command}`);
  writeDenoConfig(cwd, config);
  log(`added \`${step}\` before the start task in deno.json`);
  return { changed: ['deno.json'], hint: null };
}

/** Take the step this wrote out of the Deno start task. */
function unwireDenoStart(cwd: string): string[] {
  const config = readDenoConfig(cwd);
  const command = config ? denoStartCommand(config) : null;
  const written = command !== null ? DENO_WRITTEN.exec(command) : null;
  if (!config || command === null || !written) return [];
  setDenoStartCommand(config, command.slice(written[0].length));
  writeDenoConfig(cwd, config);
  return ['deno.json'];
}

/** Take the load-time hooks this wrote out of the start script. */
function unwirePnpStart(cwd: string): string[] {
  const pkg = readPackageJson(cwd);
  const start = pkg?.data.scripts?.start;
  if (!pkg || typeof start !== 'string' || !start.startsWith(`node ${REGISTER_FLAG}`)) return [];
  pkg.data.scripts!.start = `node${start.slice(`node ${REGISTER_FLAG}`.length)}`;
  writePackageJson(cwd, pkg);
  return ['package.json'];
}

/**
 * Put back what `probes instrument` changed, before a build that a post-build step instruments after. It
 * never fails the build (`--best-effort`). A restore already there counts, with or without the flag, and
 * through `npx @patchstack/connect` too, so one written by hand is not doubled.
 */
const RESTORE = 'patchstack-connect probes restore --best-effort';
const RESTORE_STEP = /^(?:patchstack-connect|npx @patchstack\/connect) probes restore(?: --best-effort)?$/;
/** A restore this, or an earlier version, wrote: what `--remove-probes` takes out with its step. */
const WRITTEN_RESTORE = /^patchstack-connect probes restore(?: --best-effort)?$/;

/**
 * Take out a `probes instrument` step (and its restore) this or an earlier version wrote, put back the
 * files it changed in node_modules, which the next client build would otherwise bundle, and say so. Where
 * other applications still run the step on the same node_modules (a workspace root's), what they need is
 * instrumented again (`reconcileAfterRemoval`): otherwise they stay without probes until their next build.
 * Best-effort, like that step's `--best-effort`: a problem is said, and setup goes on.
 */
export function removeInstrumentStep(cwd: string): string[] {
  const changed = unwireInstrumentScript(cwd);
  if (changed.length === 0) return changed;
  log('removed the `probes instrument` step from package.json');
  // In a workspace package, the root's node_modules too, where hoisted dependencies live.
  const done = reconcileAfterRemoval([cwd]);
  if (done.errors.length > 0) log(`node_modules was not put back (${done.errors.join('; ')}); run \`npx @patchstack/connect probes restore\` before the next build`);
  if (done.restored > 0) log(`put back ${done.restored} file${done.restored === 1 ? '' : 's'} \`probes instrument\` changed in node_modules`);
  if (done.failed.length > 0) log(`${done.failed.length} file(s) in node_modules could not be put back; run \`npx @patchstack/connect probes restore\` or reinstall before the next build`);
  const names = done.apps.map((dir) => relative(cwd, dir).split(sep).join('/') || '.').join(', ');
  if (done.reinstrumented > 0) log(`instrumented again ${done.reinstrumented} file${done.reinstrumented === 1 ? '' : 's'} in node_modules that ${names} still need`);
  if (done.reinstrumentFailed.length > 0) log(`${done.reinstrumentFailed.length} file(s) in node_modules could not be instrumented again; the next build of ${names} does it`);
  return changed;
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
const UPGRADABLE_STEP = stepForms('patchstack-connect probes instrument(?: --siblings)?(?: --include "(?:(?:\\*,)?profile:advisories(?:,profile:[a-z-]+)*|\\*,profile:(?:nextjs|react-router|sveltekit))")?(?: --best-effort)?(?: \\.\\.(?:/\\.\\.)*)?');

/** A part of a script chain that this, or an earlier version, wrote. */
const WRITTEN_STEP = stepForms('patchstack-connect probes instrument(?: --siblings)?(?: --include "(?:(?:\\*,)?profile:advisories(?:,profile:[a-z-]+)*(?:,(?:@[a-zA-Z0-9._~-]+\\/)?[a-zA-Z0-9._~-]+)*(?:,profile:realtime)?|\\*,profile:(?:nextjs|react-router|sveltekit))")?(?: --best-effort)?(?: \\.\\.(?:/\\.\\.)*)?');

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

/**
 * The dormant probes lines of `protect --check`: whether the app's build adds them, whether its
 * `node_modules` carries them now, and whether this shell switches them off. None decides the verdict.
 */
export function probeChecks(cwd: string, instrumented: boolean): VerifyCheck[] {
  const pkg = readPackageJson(cwd);
  const scripts = (pkg?.data.scripts ?? {}) as Record<string, unknown>;
  const deno = readDenoConfig(cwd);
  const denoCommand = deno ? denoStartCommand(deno) : null;
  const step = Object.values(scripts).some((value) => typeof value === 'string' && NAMES_INSTRUMENT.test(value)) || (denoCommand !== null && NAMES_INSTRUMENT.test(denoCommand));
  const plugin = [...EXTENSIONS.flatMap((ext) => [`vite.config.${ext}`, `next.config.${ext}`, `nuxt.config.${ext}`]), ...scriptViteConfigs(cwd)]
    .some((file) => existsSync(join(cwd, file)) && read(join(cwd, file)).includes(MODULE));
  const unwiredVite = unwiredViteConfigs(cwd);
  const off = /^(0|off|false|no)$/i.test((process.env.PATCHSTACK_PROBES ?? '').trim());
  // Yarn Plug'n'Play keeps packages in zip archives: an on-disk step there changes nothing; the load-time
  // hooks in the start script do.
  const pnp = yarnPnp(cwd);
  const hooks = startsWithHooks(scripts);
  // Dormant probes are optional: a project that never set them up is told how to, and nothing fails.
  if (!step && !plugin && !hooks && !instrumented) {
    return [{ group: 'probes', label: 'dormant probes are optional and not set up', ok: true, info: true,
      hint: pnp
        ? `to add them under Yarn Plug'n'Play, start the server with \`node ${REGISTER_FLAG}\`, or set \`nodeLinker: node-modules\` in .yarnrc.yml and run \`npx @patchstack/connect protect\` again`
        : 'to add them, run `npx @patchstack/connect protect` again (it adds them to the build), or `npx @patchstack/connect probes instrument` after each install' }];
  }
  return [
    pnp && !plugin
      ? { group: 'probes' as const, label: 'the build or install adds dormant probes', ok: hooks,
        hint: `Yarn Plug'n'Play keeps packages in zip archives, which \`probes instrument\` cannot change: start the server with \`node ${REGISTER_FLAG}\` (\`npx @patchstack/connect protect\` writes it into a \`node\` start script), use a Connect build plugin, or set \`nodeLinker: node-modules\` in .yarnrc.yml` }
      : { group: 'probes' as const, label: 'the build or install adds dormant probes', ok: step || plugin,
        hint: 'run `npx @patchstack/connect protect` again, or add `npx @patchstack/connect probes instrument` after install, or after the build with `npx @patchstack/connect probes restore` before it' },
    ...(nextTurbopackWithoutRules(cwd) && step && !instrumentStepAfterBuild(scripts)
      ? [{ group: 'probes' as const, label: 'the browser build reads the original files', ok: false,
        hint: 'before Next.js 16, `next build --turbopack` reads the files `probes instrument` changed for the browser too; run `npx @patchstack/connect protect` again, which moves the step after the build' }]
      : []),
    ...(unwiredVite.length > 0
      ? [{ group: 'probes' as const, label: 'every Vite config the scripts use has Connect\'s plugin', ok: false,
        hint: `add Connect's plugin from '${MODULE}' to the plugins of ${unwiredVite.join(', ')}, as in the other Vite config here, or run \`npx @patchstack/connect protect\` again` }]
      : []),
    ...(appNextMajor(cwd) < 15 && plugin && !nextHookEnabled(cwd)
      ? [{ group: 'probes' as const, label: 'Next.js runs instrumentation.ts from the first request', ok: false,
        hint: 'before Next.js 15, add `experimental: { instrumentationHook: true }` to next.config, or the first request after a start is not checked' }]
      : []),
    { group: 'probes', label: 'node_modules carries probes now', ok: instrumented || (plugin && builtWithProbes(cwd)) || (pnp && hooks), optional: true,
      hint: plugin
        ? 'not yet: the next build adds them (a build with the plugin writes patchstack-probes.json beside its output)'
        : 'they are added by the next install or build; run `npx @patchstack/connect probes instrument` to add them now' },
    ...(off ? [{ group: 'probes' as const, label: 'PATCHSTACK_PROBES switches probes off in this shell', ok: false, optional: true, hint: 'unset it where the app runs for probe rules to apply' }] : []),
    { group: 'probes', label: 'a TypeScript compiler the probe transform can use', ok: compiler() !== null, hint: NO_COMPILER },
  ];
}

/**
 * The Vite configs the scripts use that lack Connect's plugin (or are missing), where another one they use
 * has it: a dev server and a build that read different files, one of them wired.
 */
function unwiredViteConfigs(cwd: string): string[] {
  const viteFiles = viteConfigFiles(cwd);
  const { missingRoots, unknown, folders } = viteFiles;
  // Where a root has several conventional configs, the one Vite reads: the first in its own order.
  const files = [...viteFiles.files, ...viteFiles.several.map((one) => one.files[0]!)];
  const carries = (file: string) => existsSync(join(cwd, file)) && /\b(patchstackProbes|patchstackProbeOriginals)\b/.test(read(join(cwd, file)));
  if (!files.some(carries)) return [];
  return [
    ...files.filter((file) => !carries(file)),
    ...missingRoots.map((root) => (root === '.' ? 'a vite.config file' : `a vite.config file in ${root}`)),
    ...unknown.map((what) => `the config \`${what}\` names`),
    ...folders.map((cd) => `the config Vite reads after \`${cd}\``),
  ];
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

/** Whether the build script runs a `probes instrument` step after its first step. */
function instrumentStepAfterBuild(scripts: Record<string, unknown>): boolean {
  const build = scripts.build;
  return typeof build === 'string' && build.split(' && ').findIndex((part) => NAMES_INSTRUMENT.test(part)) > 0;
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
  const changed = [...new Set([...unwireInstrumentScript(cwd), ...unwirePnpStart(cwd), ...unwireDenoStart(cwd), ...unwireNextInstrumentation(cwd), ...unwrapNextConfig(cwd), ...unwireArrayConfig(cwd), ...unwireOriginalsConfig(cwd)])];
  // Whatever is still there after that is in a shape this did not write: say where, never "nothing found".
  const configs = [...new Set([...['vite.config', 'nuxt.config', 'next.config'].flatMap((base) => EXTENSIONS.map((ext) => `${base}.${ext}`)), ...scriptViteConfigs(cwd)])];
  const remaining = [...configs, ...HOOKS, 'package.json', 'deno.json'].filter((name) => {
    if (!existsSync(join(cwd, name))) return false;
    return /\b(patchstackProbes|patchstackProbesNuxt|patchstackProbeOriginals|withPatchstackProbes|installNextServerSeam|installNodeServerSeam)\b|probes instrument|probes\/register/.test(read(join(cwd, name)));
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
function unwireArrayConfig(cwd: string, only?: string): string[] {
  const ts = sourceCompiler(cwd);
  if (!ts) return [];
  const changed: string[] = [];
  const plugins = only !== undefined ? ([['vite.config', only, 'vite']] as const) : ([['vite.config', 'patchstackProbes', 'vite'], ['nuxt.config', 'patchstackProbesNuxt', 'nuxt']] as const);
  // Vite: every config this may have wired, each conventional one that carries the plugin (wherever it
  // sits in Vite's order) and each the scripts name.
  const files = (base: string): string[] => {
    const conventional = base === 'vite.config' ? conventionalViteConfigs(cwd) : EXTENSIONS.map((ext) => `${base}.${ext}`).filter((f) => existsSync(join(cwd, f))).slice(0, 1);
    const named = base === 'vite.config' ? scriptViteConfigs(cwd) : [];
    return [...new Set([...conventional, ...named])];
  };
  for (const [file, name, kind] of plugins.flatMap(([base, name, kind]) => files(base).map((file) => [file, name, kind] as const))) {
    const source = read(join(cwd, file));
    if (!source.includes(name)) continue;
    const tree = parsedSource(ts, file, source);
    const found = tree && exported(ts, tree);
    if (!tree || !found) continue;
    let node = unwrap(ts, found.node);
    if (ts.isCallExpression(node) && node.arguments.length === 1) node = unwrap(ts, node.arguments[0]!);
    if (!ts.isObjectLiteralExpression(node)) continue;
    const key = kind === 'vite' ? 'plugins' : 'modules';
    const prop = node.properties.find((p): p is tsType.PropertyAssignment => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key);
    const array = prop && unwrap(ts, prop.initializer);
    if (!prop || !array || !ts.isArrayLiteralExpression(array)) continue;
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
