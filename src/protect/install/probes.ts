// `patchstack-connect protect` also adds dormant probes to the app's build, unless `--no-probes`.
//
// Each app gets what reaches it without NODE_OPTIONS or a preload, which many hosts do not let an app set,
// and never the load-time hooks, which cost start-up time and memory:
//   - Vite, SvelteKit, React Router, TanStack Start, Nuxt, Astro (its `vite` key): the build plugin or module.
//   - Next.js: the config wrapper (its server and edge builds), `probes instrument` with the Next.js
//     profile in the build script (Next.js's own server, which runs from node_modules), and
//     `instrumentation.ts`, which installs the request seam for Next.js's server and creates the guard in
//     the server's process so probe rules apply there.
//   - Servers without a bundler (Express, Fastify, NestJS, Hono, Koa, or any other with a guard), Astro,
//     React Router and SvelteKit: `probes instrument` in the build script, or in `postinstall` where there
//     is no build script (beside the plugin, for what the server build leaves external).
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
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import type tsType from 'typescript';
import { removeFileSync, writeProjectFileSync } from '../../safe-file.js';
import { constantValue, parsedSource, sourceCompiler, type Compiler } from './syntax.js';
import { compiler, NO_COMPILER } from '../../probes/transform.js';
import { instrumentingApps, NAMES_INSTRUMENT, reconcileAfterRemoval, STEP_SCRIPTS } from '../../probes/workspace.js';
import { PROBE_MAP_FILE } from '../probes/core.js';
import { bakeSiteUuid, hasDependency, log, read, templatesDir } from './util.js';
import { workspacePackageDirs } from './workspaces.js';
import type { VerifyCheck } from './types.js';
import { clientBundlerBuild, scriptChain, scriptCommand, scriptsOnlyBuildClient, sequentialSteps, serverSigns } from '../../architecture.js';
import { clientOnlyBundle } from '../../map/surface.js';
import { nestedTurbopackRules } from '../../probes/webpack.js';
import { denoProject } from './generic.js';
import { angularServerBuild, angularServerGap, entryBundle, entryBundleName, startRuntime, startsNowhere, UNSEEN } from '../../probes/verify.js';
import { guardWired, startNeedsKey, startsHere } from '../../probes/starter.js';
import { probeSettings } from '../../probes/settings.js';
import { deployPaths, expandScripts, NODE_BUNDLE, reinstallAfterStep } from './deploy-paths.js';
import { nodeBundlerStep, unclearBundler } from './node-bundle.js';
import { CF_CONFIG, deploysWorker, instrumentsInWrangler, unwireWranglerBuild, wireWranglerBuild, workerCheck, wranglerBuildCommand } from './wrangler-build.js';
import { dockerfilesIn, dockerInstrumentLine, finalStage, manualDockerHint, scriptExpander, stageNeeds, unwireDockerfiles, wireDockerfiles } from './docker.js';

/** Whether a build-script step in `cwd` bundles the server for Node: esbuild and ncc by their flags, webpack and rollup by their config. */
function serverBundle(cwd: string): (step: string) => boolean {
  const bundler = nodeBundlerStep(cwd);
  return (step) => NODE_BUNDLE(step) || bundler(step);
}

/** A server bundle that is a step of its own, with no other command joined to it by `;`, `&` or `|`. */
function plainBundle(cwd: string): (step: string) => boolean {
  const bundle = serverBundle(cwd);
  return (step) => bundle(step) && !/[;&|]/.test(step.trim());
}

const MODULE = '@patchstack/connect/probes';
const EXTENSIONS = ['ts', 'mts', 'js', 'mjs', 'cjs', 'cts'];

/**
 * The conventional Vite config names, in Vite's own lookup order (Vite 8's `DEFAULT_CONFIG_FILES`): with no
 * `--config`, Vite reads the first of these that exists in the project root and ignores the rest.
 */
export const VITE_CONFIG_FILES = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.cjs', 'vite.config.mts', 'vite.config.cts'] as const;

/**
 * A browser-only workspace package that builds with Vite gets Connect's plugin that adds no probes and reads
 * the original of every dependency file another package's `probes instrument` changed, in `vite build`,
 * `vite dev` and prebundling. Where it has no Vite config, one with only this plugin is written.
 */
const ORIGINALS_PLUGIN = 'patchstackProbeOriginals';
const ORIGINALS_CONFIG_FILE = 'vite.config.mjs';
const ORIGINALS_CONFIG = `import { ${ORIGINALS_PLUGIN} } from '${MODULE}';\n\nexport default { plugins: [${ORIGINALS_PLUGIN}()] };\n`;
const ORIGINALS_OTHER_BUNDLER =
  "dormant probes: this browser-only workspace package does not build with Vite; add Connect's build plugin for its bundler with `target: 'browser'` (it reads the original dependency files and adds no probes), so another package's probes never reach its bundle";

/** Every conventional Vite config in `cwd`, in Vite's own lookup order. */
export function conventionalViteConfigs(cwd: string): string[] {
  return VITE_CONFIG_FILES.filter((name) => existsSync(join(cwd, name)));
}

/**
 * The manual step where more than one conventional Vite config sits in one folder: Vite reads only the
 * first in its own order, but a second one is often the one in use by hand or by a tool, so which file to
 * change is left to the hand rather than guessed.
 */
function severalViteConfigsReason(files: readonly string[]): string {
  return `more than one Vite config (${files.join(', ')}), of which Vite reads ${files[0]}: which one the app means is left to the hand`;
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

type Kind = 'vite' | 'next' | 'nuxt' | 'astro';

const STACKS: Record<string, Kind> = {
  'tanstack-start': 'vite',
  'tanstack-start-middleware': 'vite',
  vinext: 'vite',
  'tanstack-supabase': 'vite',
  'react-router': 'vite',
  sveltekit: 'vite',
  nextjs: 'next',
  nuxt: 'nuxt',
  astro: 'astro',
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
  'tanstack-start-middleware': null,
  vinext: null,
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
const EDGE_CONFIG = ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc', CF_CONFIG];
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
  astro: `add \`patchstackProbes()\` from '${MODULE}' to the Astro config's vite.plugins`,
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
const noServerHint = (cwd: string): string => {
  const name = readPackageJson(cwd)?.data.name;
  return 'dormant probes: no server code was found in ' + (typeof name === 'string' && name !== '' ? name : 'this package') + ' (the build runs a client bundler, and there is no server dependency, ' +
  'server entry or SSR adapter), so only the post-build `probes instrument` step was skipped; the guard is in place. ' +
  'The widget and dependency scanning still apply. Once a server is wired, run `npx @patchstack/connect protect` again';
};
const UNSURE_SERVER_HINT =
  'dormant probes: no server dependency, server entry or SSR adapter was found, but the scripts or sources do not rule a ' +
  'server out, so no post-build `probes instrument` step was added; the guard is in place. If the app runs a server, ' +
  'add `patchstack-connect probes restore --best-effort` before the build and `patchstack-connect probes instrument --best-effort` after it';

function clientBuildWithoutServer(cwd: string, stack: string): 'client' | 'unsure' | null {
  if (stack !== 'generic') return null;
  const scripts = readPackageJson(cwd)?.data.scripts as Record<string, unknown> | undefined;
  const build = scripts?.build;
  if (typeof build !== 'string' || !sequentialSteps(build).some((step) => clientBundlerBuild(step))) return null;
  if (serverSigns(cwd).length > 0) return null;
  return scriptsOnlyBuildClient(scripts) && clientOnlyBundle(cwd) !== null ? 'client' : 'unsure';
}

/** The root of the workspace the package at `cwd` is a member of, or null where it is none's. */
export function enclosingWorkspaceRoot(cwd: string): string | null {
  const self = resolve(cwd);
  for (let up = dirname(self), i = 0; up !== dirname(up) && i < 8; up = dirname(up), i++) {
    if (workspacePackageDirs(up).some((dir) => resolve(dir) === self)) return up;
  }
  return null;
}

/** Whether the app at `cwd` builds from a node_modules a workspace shares, which other packages may instrument. */
function sharesWorkspaceNodeModules(cwd: string, root?: string): boolean {
  return root !== undefined || workspacePackageDirs(resolve(cwd)).length > 0 || enclosingWorkspaceRoot(cwd) !== null;
}

/** A workspace package whose build is a client bundle and nothing else, on a node_modules the workspace shares. */
export function browserOnlyWorkspaceMember(cwd: string, root: string | null = enclosingWorkspaceRoot(cwd)): boolean {
  return root !== null && clientBuildWithoutServer(cwd, 'generic') === 'client';
}

/** Whether a `node_modules/@patchstack/connect` is in `cwd` or a folder above it, as ES module resolution finds it. */
function connectInstalledFrom(cwd: string): boolean {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'node_modules', '@patchstack', 'connect', 'package.json'))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** A browser-only workspace package: the Vite plugin that reads originals, or a step to do by hand. */
function wireOriginals(cwd: string): ProbeWiring {
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  if (!hasDependency(cwd, 'vite') && !Object.values(scripts).some((v) => typeof v === 'string' && /(^|[\s/])vite\b/.test(v))) {
    log(ORIGINALS_OTHER_BUNDLER);
    return { changed: [], hint: ORIGINALS_OTHER_BUNDLER, manual: [ORIGINALS_OTHER_BUNDLER] };
  }
  // The config imports Connect from the package's own folder: under pnpm, a package that does not depend on
  // it cannot load it. Vite loads the config as an ES module, which does not read NODE_PATH (pnpm's bin
  // shims set it), so Connect must be in a node_modules folder here or above. Where it is not, the package
  // gets it as a dev dependency (the version this app has), and the next install puts it there.
  const loadable = connectLoadable(cwd);
  const added = loadable ? [] : addConnectDevDependency(cwd);
  if (added === null) {
    const name = readPackageJson(cwd)?.data.name;
    const hint = `dormant probes: ${CONNECT} cannot be loaded from ${typeof name === 'string' ? name : 'this package'}; add ${CONNECT} to its dependencies and \`${ORIGINALS_PLUGIN}()\` from '${MODULE}' to its Vite config's plugins, so its build reads the original dependency files`;
    log(hint);
    return { changed: [], hint, manual: [hint] };
  }
  // Until the install puts Connect there, the build fails on the plugin's import: a step the user must take,
  // on every run where it still does not load.
  const install = loadable ? [] : [installStep(cwd)];
  for (const step of install) log(step);
  const withAdded = (wiring: ProbeWiring): ProbeWiring => ({
    ...wiring,
    changed: [...added, ...wiring.changed],
    ...(install.length > 0 ? { manual: [...(wiring.manual ?? []), ...install] } : {}),
  });
  if (conventionalViteConfigs(cwd).length === 0 && viteCommandsWithOwnConfig(cwd).length === 0) {
    writeProjectFileSync(cwd, ORIGINALS_CONFIG_FILE, ORIGINALS_CONFIG);
    log(`added ${ORIGINALS_CONFIG_FILE}, so Vite reads the original dependency files`);
    return withAdded({ changed: [ORIGINALS_CONFIG_FILE], hint: null });
  }
  return withAdded(wireConfig(cwd, 'vite', ORIGINALS_PLUGIN));
}

/** The install that puts Connect where the browser package at `cwd` loads it from. */
function installStep(cwd: string): string {
  const name = readPackageJson(cwd)?.data.name;
  const root = enclosingWorkspaceRoot(cwd) ?? cwd;
  const pnpm = existsSync(join(root, 'pnpm-lock.yaml')) || existsSync(join(root, 'pnpm-workspace.yaml'));
  return `dormant probes: run ${pnpm ? '`pnpm install`' : "your package manager's install"} and commit the lockfile, so ${typeof name === 'string' ? name : 'this package'} can load ${CONNECT} before its next build`;
}

/** Whether the Vite config of the package at `cwd` can load Connect's probes module. */
function connectLoadable(cwd: string): boolean {
  try {
    if (!connectInstalledFrom(cwd)) return false;
    createRequire(join(resolve(cwd), 'package.json')).resolve(`${MODULE}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * The spec for Connect that the package `protect` runs in, or the workspace root, already uses, so a
 * `file:`, git or pinned install gives the browser package the same Connect. A relative `file:` or `link:`
 * path is made relative to `cwd`. Null where neither lists it.
 */
function connectSpecBeside(cwd: string): string | null {
  for (const dir of [process.cwd(), enclosingWorkspaceRoot(cwd)]) {
    if (dir === null || resolve(dir) === resolve(cwd)) continue;
    const data = readPackageJson(dir)?.data as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> } | undefined;
    const spec = data?.dependencies?.[CONNECT] ?? data?.devDependencies?.[CONNECT];
    if (typeof spec !== 'string' || spec === '') continue;
    const local = /^(file:|link:)(.+)$/.exec(spec);
    if (local && !isAbsolute(local[2]!)) return local[1] + relative(cwd, resolve(dir, local[2]!)).split(sep).join('/');
    return spec;
  }
  return null;
}

/**
 * Connect as a dev dependency of the package at `cwd`, where it lists none: `['package.json']` where it was
 * added, `[]` where the package already lists it (the next install puts it in place), null where no version
 * or manifest reads. Left in place by `--remove-probes`: a dev dependency changes nothing the package ships.
 */
function addConnectDevDependency(cwd: string): string[] | null {
  const pkg = readPackageJson(cwd);
  if (!pkg) return null;
  const name = typeof pkg.data.name === 'string' ? pkg.data.name : 'this package';
  if (hasDependency(cwd, CONNECT)) return [];
  const version = connectVersion(cwd);
  const spec = connectSpecBeside(cwd) ?? (version === null ? null : `^${version}`);
  if (spec === null) return null;
  const dev = pkg.data.devDependencies;
  pkg.data.devDependencies = { ...(dev && typeof dev === 'object' ? dev : {}), [CONNECT]: spec };
  writePackageJson(cwd, pkg);
  log(`dormant probes: added ${CONNECT} ${spec} to the devDependencies of ${name}, for ${ORIGINALS_PLUGIN}() in its Vite config`);
  return ['package.json'];
}

/** A package already known to be a browser-only workspace package: its build reads the originals. */
export function wireBrowserMember(cwd: string): ProbeWiring {
  log(noServerHint(cwd));
  const removed = removeInstrumentStep(cwd);
  const originals = wireOriginals(cwd);
  return { ...originals, changed: [...new Set([...removed, ...originals.changed])], hint: originals.hint ?? noServerHint(cwd) };
}

/**
 * Add dormant probes to the build of the app at `cwd`, which the adapter `stack` wired. `workspaceRoot`,
 * where the caller knows it, is the root of the workspace the app is a member of.
 */
export function wireProbes(cwd: string, adapter: string, workspaceRoot?: string): ProbeWiring {
  // A Worker that Vite builds takes the build plugin, one wrangler bundles the steps the generic guard gets.
  const stack = adapter !== 'cloudflare-worker' ? adapter
    : hasDependency(cwd, '@cloudflare/vite-plugin') && conventionalViteConfigs(cwd).length > 0 ? 'vinext' : 'generic';
  const noServer = clientBuildWithoutServer(cwd, stack);
  if (noServer === 'client') {
    // In a workspace, another package's `probes instrument` may change the node_modules its bundler reads.
    if (sharesWorkspaceNodeModules(cwd, workspaceRoot)) return wireBrowserMember(cwd);
    log(noServerHint(cwd));
    return { changed: [...new Set([...removeInstrumentStep(cwd), ...unwireOriginals(cwd)])], hint: noServerHint(cwd) };
  }
  // No longer browser-only: the plugin that only reads originals would keep probes out of a server build,
  // except where it is there for a dev server beside the server (see `devServerOriginals`).
  const originals = devServerOriginals(cwd, stack) ? [] : unwireOriginals(cwd);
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
  // A Next.js app with no config file gets one that only wraps an empty config, so the build adds probes
  // to the packages it bundles into the server, as it does where the app has a config. Not where the
  // wrapper cannot give the browser the originals (below): the step runs after that build either way.
  const created = kind === 'next' && include !== null && !nextTurbopackWithoutRules(cwd) && !openNextCloudflare(cwd) ? createNextConfig(cwd) : null;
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
  if (include !== null && kind === 'next' && openNextCloudflare(cwd)) for (const note of [OPENNEXT_NOTE, OPENNEXT_PAGES]) log(`dormant probes: ${note}`);
  const parts = [
    ...(created ? [created] : []),
    ...(config ? [config] : []),
    ...(include !== null ? [pnp ? wirePnpStart(cwd, stack) : wireInstrumentScript(cwd, include, worker ? { afterInstall: true } : { beforeBuild: plugin, ...(kind === 'next' && plugin ? { stepBeforeBuild: true } : {}), ...(kind === 'next' && openNextCloudflare(cwd) ? { exclude: 'next' } : {}) })] : []),
    ...(kind === 'next' ? [wireNextInstrumentation(cwd)] : []),
    // A Docker final stage installs (or copies) node_modules where no package.json step runs on them.
    ...(include !== null && !pnp ? [wireDockerfiles(cwd, include)] : []),
    // wrangler bundles node_modules on every deploy: its own build command instruments them first.
    ...(worker && include !== null && deploysWorker(cwd) ? [wireWranglerBuild(cwd, include)] : []),
    ...(include !== null && !pnp && devServerOriginals(cwd, stack) ? [wireConfig(cwd, 'vite', ORIGINALS_PLUGIN)] : []),
    // The same config building the server too (Qwik City's always does): the build plugin, which gives the
    // browser the originals as well.
    ...(include !== null && !pnp && ((expressWithVite(cwd, stack) || hasDependency(cwd, QWIK_CITY)) && viteServerBuild(cwd)) ? [wireConfig(cwd, 'vite')] : []),
    // A build file the build script runs with Node that bundles the server with esbuild: its plugin, so the
    // packages it bundles get probes (`probes instrument` reaches only node_modules).
    ...(include !== null && !pnp && kind === undefined && !worker ? esbuildBuildFiles(cwd).map((file) => wireEsbuildFile(cwd, file)) : []),
    // Their documented deploy copies the build and makes a production install beside it, where no build runs
    // and their guards install no load-time hooks: the install instruments too.
    ...(include !== null && !pnp && INSTALL_TOO.has(stack) ? [wireInstallStep(cwd, include)] : []),
  ];
  return mergeWirings(parts);
}

const ESBUILD_PLUGIN = 'patchstackProbesEsbuild';

/** The Next.js config `protect` writes where an app has none; `--remove` deletes it while it reads the same. */
export const CREATED_NEXT_CONFIG = 'next.config.mjs';
/** Its text; before Next.js 15 it turns on `instrumentationHook`, without which the guard's hook does not run. */
export const createdNextConfigText = (hook: boolean): string => [
  '// Written by patchstack-connect protect: the Next.js build adds dormant probes to the server bundle.',
  "import { withPatchstackProbes } from '@patchstack/connect/probes';",
  '',
  `export default withPatchstackProbes(${hook ? '{ experimental: { instrumentationHook: true } }' : '{}'});`,
  '',
].join('\n');

/** Write `next.config.mjs` (an ES module whatever the package's type, read by Next.js 12 on) where none is. */
function createNextConfig(cwd: string): ProbeWiring {
  if (EXTENSIONS.some((ext) => existsSync(join(cwd, `next.config.${ext}`)))) return { changed: [], hint: null };
  const major = appNextMajor(cwd);
  writeProjectFileSync(cwd, CREATED_NEXT_CONFIG, createdNextConfigText(major === 13 || major === 14));
  log(`created ${CREATED_NEXT_CONFIG}, which wraps an empty config, so the Next.js build adds dormant probes to the server bundle`);
  return { changed: [CREATED_NEXT_CONFIG], hint: null };
}

/**
 * The app's own files the build script runs with Node (`node ./build.mjs`) that bundle for Node with
 * esbuild's API: they import esbuild and set `platform: 'node'`.
 */
function esbuildBuildFiles(cwd: string): string[] {
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  if (typeof scripts.build !== 'string') return [];
  const files = new Set<string>();
  for (const step of scriptChain(expandScripts(scripts.build, scripts)).steps) {
    const file = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*node\s+(?:-\S+\s+)*([^\s"']+\.[cm]?js)\s*$/.exec(step.text)?.[1];
    if (step.dir !== '.' || file === undefined) continue;
    const rel = posix.normalize(file);
    if (outside(rel) || !existsSync(join(cwd, rel))) continue;
    const text = read(join(cwd, rel));
    if (/\bfrom\s*["']esbuild["']|\brequire\(\s*["']esbuild["']\s*\)/.test(text) && /\bplatform\s*:\s*["']node["']/.test(text)) files.add(rel);
  }
  return [...files];
}

/**
 * Add `patchstackProbesEsbuild()` last to the plugins of the one esbuild build for Node in `file` (an object
 * literal with `bundle: true` and `platform: 'node'`), and its import. Any other shape is left for the hand,
 * with the lines to add.
 */
function wireEsbuildFile(cwd: string, file: string): ProbeWiring {
  const source = read(join(cwd, file));
  if (source.includes(ESBUILD_PLUGIN)) return { changed: [], hint: null };
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${file} bundles the server with esbuild, and ${why}; add \`import { ${ESBUILD_PLUGIN} } from '${MODULE}';\` to it and \`${ESBUILD_PLUGIN}()\` last in the \`plugins\` of its build for Node, so the packages it bundles get probes`;
    log(hint);
    return { changed: [], hint, manual: [hint] };
  };
  const ts = sourceCompiler(cwd);
  if (!ts) return manual('there is no TypeScript parser to read it with');
  const tree = parsedSource(ts, file, source);
  if (!tree) return manual('it does not parse');
  const literal = (node: tsType.Expression | undefined, value: string | boolean): boolean =>
    node !== undefined && (typeof value === 'boolean' ? node.kind === (value ? ts.SyntaxKind.TrueKeyword : ts.SyntaxKind.FalseKeyword) : ts.isStringLiteralLike(node) && node.text === value);
  const builds: tsType.ObjectLiteralExpression[] = [];
  const visit = (node: tsType.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const value = (key: string) => {
        const prop = namedProperty(ts, node, key);
        return prop ? prop.initializer : undefined;
      };
      if (literal(value('bundle'), true) && literal(value('platform'), 'node')) builds.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if (builds.length !== 1) return manual(builds.length === 0 ? 'its build options are not written out as one object' : 'it has more than one build for Node');
  const node = builds[0]!;
  if (node.properties.some((p) => ts.isSpreadAssignment(p))) return manual('its build options spread in others');
  const call = `${ESBUILD_PLUGIN}()`;
  const commonjs = file.endsWith('.cjs') || !tree.statements.some((st) => ts.isImportDeclaration(st));
  const plugins = namedProperty(ts, node, 'plugins');
  let edit: Edit;
  if (plugins === undefined) return manual('its `plugins` are not written out plainly');
  if (plugins === null) edit = { at: node.getStart(tree) + 1, text: ` plugins: [${call}],` };
  else {
    const array = unwrap(ts, plugins.initializer);
    if (!ts.isArrayLiteralExpression(array)) return manual('its `plugins` are not an array written out in it');
    const last = array.elements[array.elements.length - 1];
    edit = last ? { at: last.end, text: `, ${call}` } : { at: array.getStart(tree) + 1, text: call };
  }
  let out = source;
  for (const one of [importEdit(ts, tree, ESBUILD_PLUGIN, commonjs), edit].sort((a, b) => b.at - a.at)) out = out.slice(0, one.at) + one.text + out.slice(one.at);
  if (!parsedSource(ts, file, out)) return manual('the edit would not parse');
  writeProjectFileSync(cwd, file, out);
  log(`added ${call} to ${file}, so the packages esbuild bundles into the server get probes`);
  return { changed: [file], hint: null };
}

/** Stacks whose deploy can be a fresh production install beside the copied build (`npm ci --omit dev`). */
const INSTALL_TOO = new Set(['sveltekit', 'react-router', 'astro']);

/**
 * `probes instrument` in the postinstall script as well as the build: a production install made where the
 * build output is deployed (`npm ci --omit dev`) runs no build. Never fails the install. Kept where a
 * postinstall step is there already.
 */
function wireInstallStep(cwd: string, include: string): ProbeWiring {
  const pkg = readPackageJson(cwd);
  const scripts = (pkg?.data.scripts ?? {}) as Record<string, unknown>;
  if (!pkg || (scripts.postinstall !== undefined && typeof scripts.postinstall !== 'string')) return { changed: [], hint: null };
  const postinstall = scripts.postinstall as string | undefined;
  if (postinstall !== undefined && NAMES_INSTRUMENT.test(postinstall)) return { changed: [], hint: null };
  const base = instrumentCommand(include);
  if (postinstall === undefined || postinstall.trim() === '') scripts.postinstall = `${base}${MISSING_COMMAND}`;
  else {
    const after = stepAfter(postinstall, `(${base}${MISSING_COMMAND})`, base);
    if (after === null) return { changed: [], hint: null };
    scripts.postinstall = `${postinstall} && ${after}`;
  }
  pkg.data.scripts = scripts;
  writePackageJson(cwd, pkg);
  log(`added \`${base}\` to package.json postinstall script, for a production install where no build runs`);
  return { changed: ['package.json'], hint: null };
}

/**
 * Whether the package is an Express server with a Vite client beside it, from a conventional config:
 * after a build the step leaves node_modules instrumented, and the plugin that reads the originals keeps
 * probes out of what the Vite dev server sends the browser.
 */
function devServerOriginals(cwd: string, stack: string): boolean {
  return expressWithVite(cwd, stack) && !viteServerBuild(cwd);
}

/** Qwik City: its server build is a Vite build that bundles Qwik City itself, which `probes instrument` does not reach. */
const QWIK_CITY = '@builder.io/qwik-city';

function expressWithVite(cwd: string, stack: string): boolean {
  return stack === 'express' && conventionalViteConfigs(cwd).length > 0 && hasDependency(cwd, 'vite');
}

/** Whether the Vite config Vite reads has Connect's plugin that only reads the originals, and not the build plugin. */
function viteConfigReadsOriginalsOnly(cwd: string): boolean {
  const file = conventionalViteConfigs(cwd)[0];
  const text = file === undefined ? '' : read(join(cwd, file));
  return text.includes(ORIGINALS_PLUGIN) && !/\bpatchstackProbes\b/.test(text);
}

/**
 * Whether the Vite config also builds the server: the build script runs a Vite server build (`vite build
 * --ssr …`), or the app is a Qwik City app, whose server build extends that config. Connect's build plugin
 * then gives the server bundle probes, where the plugin that only reads the originals would leave it
 * without any.
 */
function viteServerBuild(cwd: string): boolean {
  if (hasDependency(cwd, QWIK_CITY)) return true;
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  const build = scripts.build;
  return typeof build === 'string' && sequentialSteps(expandScripts(build, scripts).replace(/[()]/g, ' ')).some((step) => /\bvite\s+build\b[^&|;]*\s--ssr\b/.test(step));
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
 * in the build script or wrangler's build command, through the package scripts they run (whose output a
 * step after install, or one first in wrangler's build command, would reach).
 */
export function wranglerWorker(cwd: string, stack: string): boolean {
  if (stack !== 'generic') return false;
  if (!EDGE_CONFIG.some((name) => existsSync(join(cwd, name))) && !hasDependency(cwd, 'wrangler')) return false;
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  const commands = [scripts.build, wranglerBuildCommand(cwd)].filter((command): command is string => typeof command === 'string');
  // The scripts written out in place, grouped in parentheses: each command inside is a step of its own here.
  return !commands.some((command) => sequentialSteps(expandScripts(command, scripts).replace(/[()]/g, ' ')).some((step) => clientBundlerBuild(step)));
}

function wireConfig(cwd: string, kind: Kind, plugin?: string): ProbeWiring {
  const base = `${kind}.config`;
  const vite = kind === 'vite' ? conventionalViteConfigs(cwd) : [];
  const file = kind === 'vite' ? vite[0] : EXTENSIONS.map((ext) => `${base}.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = sourceCompiler(cwd);
  const manual = (why: string): ProbeWiring => {
    const hint = `dormant probes: ${why}; ${plugin ? MANUAL[kind].replace('patchstackProbes()', `${plugin}()`) : MANUAL[kind]}`;
    log(hint);
    return { changed: [], hint, manual: [hint] };
  };
  // A `vite` command that names its own config or project root reads a file this does not look for.
  const named = kind === 'vite' ? viteCommandsWithOwnConfig(cwd) : [];
  if (named.length > 0) return manual(`a script runs ${named.map((c) => `\`${c}\``).join(', ')}, which names its own config or project root`);
  if (!file) return manual(`no ${base} file`);
  if (!ts) return manual('no TypeScript parser to read the config with');
  const source = read(join(cwd, file));
  // Already there in the file the framework reads (for Vite, the first in its own order): nothing to do.
  if (/\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(source) || (plugin && source.includes(plugin))) return { changed: [], hint: null };
  if (vite.length > 1) return manual(severalViteConfigsReason(vite));
  const tree = parsedSource(ts, file, source);
  if (!tree) return manual(`${file} does not parse`);
  const edits = kind === 'next' ? nextEdits(ts, tree, file) : arrayEdits(ts, tree, kind, plugin);
  if (!edits) return manual(`${file} is not in a shape this can edit`);
  let out = source;
  for (const edit of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, edit.at) + edit.text + out.slice(edit.at);
  writeProjectFileSync(cwd, file, out);
  log(plugin ? `added ${plugin}() to ${file}, so Vite reads the original dependency files` : `added dormant probes to ${file}`);
  return { changed: [file], hint: null };
}

/** Vite's commands, which take the project root as the word after them where one is given. */
const VITE_SUBCOMMANDS = new Set(['build', 'preview', 'optimize', 'serve', 'dev']);

/**
 * The `vite` commands of the app's scripts that name their own config (`--config`, `-c`) or project root
 * (`vite web`, `vite build web`, or one run after a `cd`): Vite reads a config there that the
 * conventional lookup does not find, so which file to change is left to the hand.
 */
/** Whether the Vite config `file` imports `usual`, the conventional config, as Qwik City's adapter configs do. */
function extendsConfig(cwd: string, file: string, usual: string | undefined): boolean {
  if (usual === undefined || outside(posix.normalize(file)) || !existsSync(join(cwd, file))) return false;
  const base = usual.replace(/\.[cm]?[jt]s$/, '');
  return [...read(join(cwd, file)).matchAll(/\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g)]
    .some((m) => posix.join(posix.dirname(file), m[1]!).replace(/\.[cm]?[jt]s$/, '') === base);
}

function viteCommandsWithOwnConfig(cwd: string): string[] {
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  const usual = conventionalViteConfigs(cwd)[0];
  const found = new Set<string>();
  for (const value of Object.values(scripts)) {
    if (typeof value !== 'string') continue;
    for (const step of scriptChain(value).steps) {
      const command = scriptCommand(step.text);
      if (command?.tool !== 'vite') continue;
      const args = VITE_SUBCOMMANDS.has(command.args[0] ?? '') ? command.args.slice(1) : command.args;
      // A word that follows a flag is that flag's value (`--mode production`), not a root.
      const root = args.some((arg, i) => !arg.startsWith('-') && (i === 0 || !args[i - 1]!.startsWith('-')));
      // A `--config` that names the file Vite reads without it is the conventional config.
      const at = args.findIndex((arg) => /^(?:--config|-c)(?:=|$)/.test(arg));
      const config = at < 0 ? null : args[at]!.includes('=') ? args[at]!.slice(args[at]!.indexOf('=') + 1) : (args[at + 1] ?? '');
      const named = config?.replace(/^["']|["']$/g, '').replace(/^\.\//, '');
      // Or one that imports the conventional config to extend it, so a plugin added there reaches it too.
      const own = named != null && named !== usual && !extendsConfig(cwd, named, usual);
      if (step.dir !== '.') found.add(value.trim());
      else if (root || own) found.add(step.text.trim());
    }
  }
  return [...found];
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
 * `defineConfig(() => ({...}))`, an arrow that returns the object; directly, or through the name of a
 * top-level constant (`const config = defineConfig({...}); export default config`). Any other shape is null.
 */
function configObject(ts: Compiler, tree: tsType.SourceFile, exported: tsType.Expression): tsType.ObjectLiteralExpression | null {
  const value = constantValue(ts, tree, unwrap(ts, exported));
  if (value === null) return null;
  let node = unwrap(ts, value);
  if (ts.isCallExpression(node) && node.arguments.length === 1) node = unwrap(ts, node.arguments[0]!);
  if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) node = unwrap(ts, node.body);
  // A function whose body ends in the one `return {...}` it has.
  else if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.body && ts.isBlock(node.body)) {
    let returns = 0;
    const count = (child: tsType.Node): void => {
      if (ts.isFunctionLike(child)) return;
      if (ts.isReturnStatement(child)) returns++;
      ts.forEachChild(child, count);
    };
    ts.forEachChild(node.body, count);
    const last = node.body.statements.at(-1);
    if (returns !== 1 || !last || !ts.isReturnStatement(last) || !last.expression) return null;
    node = unwrap(ts, last.expression);
  }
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
  const eol = tree.text.includes('\r\n') ? '\r\n' : '\n';
  // After the statement's line: past a comment that ends it (`import x from 'x'; // why`), which stays on it.
  const lineEnd = (end: number) => {
    const rest = /^[^\S\r\n]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*?\*\/[^\S\r\n]*)?(?=\r?\n|$)/.exec(tree.text.slice(end));
    return rest ? end + rest[0].length : end;
  };
  if (commonjs) {
    // After the directive prologue ('use strict'), which must stay first to apply.
    const directives = tree.statements.filter((s, i) => tree.statements.slice(0, i + 1).every((d) => ts.isExpressionStatement(d) && ts.isStringLiteral(d.expression)));
    const last = directives[directives.length - 1];
    return last ? { at: lineEnd(last.end), text: `${eol}const { ${name} } = require('${MODULE}');` } : { at: firstStatementStart(tree, ts), text: `const { ${name} } = require('${MODULE}');${eol}` };
  }
  const imports = tree.statements.filter(ts.isImportDeclaration);
  const last = imports[imports.length - 1];
  return last ? { at: lineEnd(last.end), text: `${eol}import { ${name} } from '${MODULE}';` } : { at: firstStatementStart(tree, ts), text: `import { ${name} } from '${MODULE}';${eol}` };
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

/** A property of an object literal by name: null where it is not there, undefined where it is there more than once or not plainly. */
function namedProperty(ts: Compiler, node: tsType.ObjectLiteralExpression, key: string): tsType.PropertyAssignment | null | undefined {
  const props = node.properties.filter(
    (p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key,
  );
  if (props.length === 0) return null;
  return props.length === 1 && ts.isPropertyAssignment(props[0]!) ? props[0] : undefined;
}

/**
 * Vite and Nuxt: append to the `plugins` or `modules` array of the object the config exports. Astro: to
 * the `plugins` of its `vite` key, which is added where there is none.
 */
function arrayEdits(ts: Compiler, tree: tsType.SourceFile, kind: 'vite' | 'nuxt' | 'astro', plugin?: string): Edit[] | null {
  const found = exported(ts, tree);
  if (!found) return null;
  let node = configObject(ts, tree, found.node);
  if (!node) return null;
  const name = plugin ?? (kind === 'nuxt' ? 'patchstackProbesNuxt' : 'patchstackProbes');
  const call = `${name}()`;
  if (kind === 'astro') {
    if (node.properties.some((p) => ts.isSpreadAssignment(p))) return null;
    const vite = namedProperty(ts, node, 'vite');
    if (vite === undefined) return null;
    if (vite === null) return [importEdit(ts, tree, name, found.commonjs), { at: node.getStart(tree) + 1, text: ` vite: { plugins: [${call}] },` }];
    const inner = unwrap(ts, vite.initializer);
    if (!ts.isObjectLiteralExpression(inner)) return null;
    node = inner;
  }
  const key = kind === 'nuxt' ? 'modules' : 'plugins';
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

const instrumentCommand = (include: string | null, bestEffort = true, exclude?: string) =>
  `${INSTRUMENT}${include ? ` --include "${include}"` : ''}${exclude ? ` --exclude ${exclude}` : ''}${bestEffort ? ' --best-effort' : ''}`;

/**
 * Whether the app deploys Next.js through OpenNext on Cloudflare, which rewrites Next.js's server files by
 * matching their source: a probe in those files stops the match, and every route fails. The step leaves
 * `next` out there.
 */
export function openNextCloudflare(cwd: string): boolean {
  // A workspace app can take the dependency from the root; its own `open-next.config.*` still names it.
  return hasDependency(cwd, '@opennextjs/cloudflare') || EXTENSIONS.some((ext) => existsSync(join(cwd, `open-next.config.${ext}`)));
}

const OPENNEXT_NOTE = 'OpenNext rewrites Next.js\'s server files by matching their source, which probes would change, so the `probes instrument` step leaves `next` out (`--exclude next`): probe rules on Next.js itself do not apply in this deploy; those on the app\'s other dependencies do';

/**
 * What probe rules do in a Next.js app OpenNext deploys to Cloudflare: its worker renders pages and runs
 * server actions after the proxy's guard has handed the request on, outside a request a probe rule could
 * answer.
 */
const OPENNEXT_PAGES = 'a probe rule blocks in the route handlers the guard wraps; in pages and server actions, which OpenNext runs after the proxy has handed the request on, a match is reported ("outside a request it could answer, so not blocked") and the call goes on';

/** Whether a relative path leaves the package. */
const outside = (file: string) => file === '..' || file.startsWith('../') || isAbsolute(file);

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

/** The parts of the probe wiring in place at `cwd`: the `probes instrument` step, the build plugins, Next.js's hook. */
export function probeParts(cwd: string): string[] {
  const text = (files: readonly string[]) => files.filter((file) => existsSync(join(cwd, file))).map((file) => read(join(cwd, file))).join('\n');
  const configs = text([...conventionalViteConfigs(cwd), ...['next', 'nuxt', 'astro'].flatMap((name) => EXTENSIONS.map((ext) => `${name}.config.${ext}`))]);
  return [
    ...(hasInstrumentStep(cwd) ? ['step'] : []),
    ...(/\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(configs) ? ['plugin'] : []),
    ...(configs.includes(ORIGINALS_PLUGIN) ? ['originals'] : []),
    ...(esbuildBuildFiles(cwd).some((file) => read(join(cwd, file)).includes(ESBUILD_PLUGIN)) ? ['esbuild'] : []),
    ...(instrumentsInWrangler(cwd) ? ['wrangler'] : []),
    ...(/\binstall(?:Next|Node)ServerSeam\b/.test(text(HOOKS)) ? ['hook'] : []),
  ];
}

/** Whether an app `stack` wires gets a build plugin as well as the step. */
export const hasBuildPlugin = (stack: string): boolean => STACKS[stack] !== undefined;

/** Whether a script of the app at `cwd` runs `probes instrument`, however it was written. */
export function hasInstrumentStep(cwd: string): boolean {
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  return instrumentStepScript(scripts) !== undefined;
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
/** The script that runs a `probes instrument` step, of those it counts in; undefined where none does. */
function instrumentStepScript(scripts: Record<string, unknown>): string | undefined {
  return STEP_SCRIPTS.find((name) => typeof scripts[name] === 'string' && NAMES_INSTRUMENT.test(scripts[name] as string));
}

export function wireInstrumentScript(cwd: string, include: string | null, options: { beforeBuild?: boolean; afterInstall?: boolean; exclude?: string; stepBeforeBuild?: boolean } = {}): ProbeWiring {
  const base = instrumentCommand(include, true, options.exclude);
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
  // A step this installer wrote after install, from before the app had a build script, moves to the build:
  // the originals put back before it and the step after it, so a browser bundle never reads probes.
  if (options.afterInstall !== true && typeof scripts.build === 'string' && scripts.build.trim() !== '' && !NAMES_INSTRUMENT.test(scripts.build) && typeof scripts.postinstall === 'string') {
    const parts = scripts.postinstall.split(' && ');
    const kept = parts.filter((part) => !WRITTEN_STEP.test(part.trim()));
    if (kept.length !== parts.length && !kept.some((part) => NAMES_INSTRUMENT.test(part))) {
      if (kept.length === 0) delete scripts.postinstall;
      else scripts.postinstall = kept.join(' && ');
    }
  }
  const existingName = instrumentStepScript(scripts);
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
    if (options.beforeBuild !== true && existingName === 'build' && at === 0 && parts.length > 1 && WRITTEN_STEP.test(parts[0]!.trim()) && !parts.some(serverBundle(cwd))) {
      parts.shift();
      const moved = stepAfter(parts.join(' && '), command, base);
      if (moved === null) return folderLost(parts.join(' && '), command);
      parts.push(moved);
      edited = true;
      log('moved the `probes instrument` step after the build in package.json build script, so the build reads the original files');
    }
    // A Next.js app whose config now has the wrapper: a step this or an earlier version wrote after the
    // build, with the restore before it, becomes the one before the build, as for an app wired with it.
    const last = parts.length - 1;
    if (options.stepBeforeBuild === true && existingName === 'build' && last >= 2 && at === last && WRITTEN_STEP.test(step)
      && WRITTEN_RESTORE.test(parts[0]!.trim()) && parts.slice(1, last).every((part) => !NAMES_INSTRUMENT.test(part) && !RESTORE_STEP.test(part.trim()))) {
      parts.splice(last, 1);
      parts[0] = command;
      edited = true;
      log('moved the `probes instrument` step before the build in package.json build script, as the Next.js config wrapper gives the browser the original files');
    }
    // A step this or an earlier version wrote after a step that bundles the server moves before it: the
    // bundle carries the files as they are when it runs.
    const bundleAt = parts.findIndex(plainBundle(cwd));
    const stepAt = parts.findIndex((part) => NAMES_INSTRUMENT.test(part));
    if (existingName === 'build' && bundleAt >= 0 && stepAt > bundleAt && WRITTEN_STEP.test(parts[stepAt]!.trim())) {
      const [written] = parts.splice(stepAt, 1);
      parts.splice(bundleAt, 0, written!);
      edited = true;
      log('moved the `probes instrument` step before the server bundle in package.json build script, so the bundle carries probes');
    }
    // Steps after the bundle (a browser build) read the originals: they are put back straight after it,
    // and node_modules is instrumented again at the end, for the packages the bundle left out.
    const bundled = parts.findIndex(plainBundle(cwd));
    const first = parts.findIndex((part) => NAMES_INSTRUMENT.test(part));
    if (existingName === 'build' && bundled >= 0 && bundled > first && bundled < parts.length - 1) {
      if (!RESTORE_STEP.test(parts[bundled + 1]!.trim())) {
        parts.splice(bundled + 1, 0, RESTORE);
        edited = true;
        log(`added \`${RESTORE}\` after the server bundle in package.json build script, so the steps after it read the original files`);
      }
      if (bundled + 1 === parts.length - 1 || !NAMES_INSTRUMENT.test(parts[parts.length - 1]!)) {
        const again = stepAfter(parts.join(' && '), command, base);
        if (again === null) return folderLost(parts.join(' && '), command);
        parts.push(again);
        edited = true;
        log('added the `probes instrument` step again at the end of package.json build script, for the packages the server bundle leaves out');
      }
    }
    const after = parts.findIndex((part) => NAMES_INSTRUMENT.test(part));
    // A step after the build, however it was written, gets the originals put back before the build.
    if (existingName === 'build' && after > 0 && !parts.slice(0, after).some((part) => RESTORE_STEP.test(part.trim()))) {
      parts.unshift(RESTORE);
      edited = true;
      log(`added \`${RESTORE}\` before the build in package.json build script, so the build reads the original files`);
    }
    // An install after the step (`npm ci --omit=dev` to end the build) replaces the files it instrumented:
    // the step runs again after it.
    if (existingName === 'build' && reinstallAfterStep(parts.join(' && '), scripts) !== null) {
      const again = stepAfter(parts.join(' && '), command, base);
      if (again === null) return folderLost(parts.join(' && '), command);
      parts.push(again);
      edited = true;
      log('added `probes instrument` after the install that ends package.json build script, which replaces node_modules');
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
      // A step that bundles the server for Node takes the files as they are: the step goes before it, and
      // node_modules stays instrumented after the build, as it does where the step comes last.
      const parts = build.split(' && ');
      // A server bundle in one step with other commands: no placement keeps a browser build beside it from
      // reading probes, so the step is left to the app.
      const mixed = parts.find((part) => serverBundle(cwd)(part) && !plainBundle(cwd)(part));
      if (mixed !== undefined) {
        const hint = `dormant probes: the build script bundles the server in a step that runs other commands too (\`${mixed.trim()}\`), so no \`probes instrument\` step was added; split it with \`&&\` and run \`npx @patchstack/connect protect\` again, or add \`${command}\` straight before the server bundle and \`${RESTORE}\` straight after it`;
        log(hint);
        return { changed: [], hint, manual: [hint] };
      }
      const bundle = parts.findIndex(serverBundle(cwd));
      // After a build that changes folder (`cd web && vite build`), the step names the package's.
      const before = bundle >= 0 ? parts.slice(0, bundle).join(' && ') : build;
      const after = before === '' ? command : stepAfter(before, command, base);
      if (after === null) return folderLost(before, command);
      // Steps after the bundle (a browser build) read the originals, put back straight after it; the step
      // runs again at the end, for the packages the bundle leaves out.
      const following = parts.slice(bundle + 1);
      const again = following.length > 0 ? stepAfter(build, command, base) : null;
      if (following.length > 0 && again === null) return folderLost(build, command);
      scripts.build = bundle >= 0
        ? [RESTORE, ...parts.slice(0, bundle), after, parts[bundle]!, ...(following.length > 0 ? [RESTORE, ...following, again!] : [])].join(' && ')
        : `${RESTORE} && ${build} && ${after}`;
      // A webpack, rollup or tsup build not known to be the server's: the step after it does not reach a server bundle.
      const unclear = bundle < 0 ? unclearBundler(cwd, build) : null;
      if (unclear !== null) {
        log(`dormant probes: the build script runs ${unclear}, and its config does not show it bundles the server for Node only, so the step runs after it. If the server runs that bundle, it carries no probes: put \`${command}\` before ${unclear} in the build script and \`${RESTORE}\` after it${unclear === 'webpack' ? ', or add `new PatchstackProbesWebpackPlugin()` from @patchstack/connect/probes to its plugins' : ''}.`);
      }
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

/** Whether the app's `start` script starts Node with the load-time hooks. */
function startsWithHooks(scripts: Record<string, unknown>): boolean {
  return typeof scripts.start === 'string' && scripts.start.includes(REGISTER_FLAG);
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
 * The step before the start task: the CLI the app installed in node_modules (`denoInstalledStep`), or,
 * before it is there, `npm:` pinned to the version the app lists (else the one running this), so a start
 * never fetches a newer, unreviewed release to run with every permission.
 */
const denoStep = (version: string) => `deno run -A npm:@patchstack/connect@${version} probes instrument --best-effort`;
/** Connect's CLI as the app installed it: run from there, the step is the code installed, not a published copy. */
const INSTALLED_CLI = './node_modules/@patchstack/connect/dist/cli.js';
const denoInstalledStep = `deno run -A ${INSTALLED_CLI} probes instrument --best-effort`;
/** The step as this, or an earlier unpinned version, wrote it, at the start of the task. */
const DENO_WRITTEN = /^deno run -A (?:npm:@patchstack\/connect(?:@[0-9A-Za-z.+-]+)?|\.\/node_modules\/@patchstack\/connect\/dist\/cli\.js) probes instrument --best-effort && /;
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
  const step = existsSync(join(cwd, INSTALLED_CLI)) ? denoInstalledStep : version !== null ? denoStep(version) : null;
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
/**
 * A step that bundles the server and runs nothing else: one with `;`, `&` or `|` in it runs other commands
 * beside the bundle (a browser build after it), which no step placed around it can keep apart.
 */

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
const UPGRADABLE_STEP = stepForms('patchstack-connect probes instrument(?: --include "(?:(?:\\*,)?profile:advisories(?:,profile:[a-z-]+)*|\\*,profile:(?:nextjs|react-router|sveltekit))")?(?: --exclude next)?(?: --best-effort)?(?: \\.\\.(?:/\\.\\.)*)?');

/** A part of a script chain that this, or an earlier version, wrote. */
const WRITTEN_STEP = stepForms('patchstack-connect probes instrument(?: --include "(?:(?:\\*,)?profile:advisories(?:,profile:[a-z-]+)*(?:,(?:@[a-zA-Z0-9._~-]+\\/)?[a-zA-Z0-9._~-]+)*(?:,profile:realtime)?|\\*,profile:(?:nextjs|react-router|sveltekit))")?(?: --exclude next)?(?: --best-effort)?(?: \\.\\.(?:/\\.\\.)*)?');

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
/**
 * `deploy` marks a line about a deploy that runs the app without probes (a hosting config that skips the
 * step, a Docker final stage that is never instrumented): `protect --check --strict` exits 1 on one.
 */
export type ProbeCheck = VerifyCheck & { said?: string; deploy?: true };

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

const NO_GUARD = 'no source file imports the guard: ';
const NO_GUARD_NOTE = `${NO_GUARD}the probes start themselves with a Node HTTP server, and in hosted functions only with Next.js 15.4 or later (probe rules active there, request rules not)`;

/** The line where no guard runs: whether the probes start themselves for the application in `cwd`, as far as its starter says. */
function noGuardCheck(cwd: string, runtime: 'workers' | null, instrumented: boolean): ProbeCheck {
  if (runtime === 'workers') return { group: 'probes', label: `${NO_GUARD}${startsNowhere(runtime)}`, ok: true, info: true };
  const starts = startsHere(cwd);
  // Files an earlier version instrumented have no starter: an install that runs the step again writes it.
  if (starts === null && instrumented) {
    return { group: 'probes', label: 'no source file imports the guard, and the probes in node_modules do not start themselves yet', ok: false, optional: true,
      hint: 'an earlier version of Connect added them: run `npx @patchstack/connect probes instrument`, or `npm install` once more' };
  }
  if (starts === null || starts.here) {
    const bare = startNeedsKey(cwd);
    return bare !== null
      ? { group: 'probes', label: 'no source file imports the guard, and the probes that start themselves have no rules', ok: false, optional: true,
        hint: `${bare.rulesFile === null ? 'no guard rules file is left to take a rules credential from' : `${bare.rulesFile} holds neither a rules credential nor probe rules`}: set PATCHSTACK_API_KEY where the server runs, or run \`npx @patchstack/connect ${bare.rulesFile === null ? 'protect' : 'setup'}\` again` }
      : { group: 'probes', label: NO_GUARD_NOTE, ok: true, info: true };
  }
  const other = starts.apps.length === 0 ? 'no site or probe rules are recorded in node_modules' : `node_modules is set up for ${starts.apps.map((name) => `"${name}"`).join(', ')}`;
  return { group: 'probes', label: 'no source file imports the guard, and the probes do not start themselves for this package', ok: false, optional: true,
    hint: `${other}: run \`npx @patchstack/connect probes instrument\` here, where the site or the guard's rules file is` };
}

/**
 * The dormant probes lines of `protect --check`: whether the app's build adds them, whether its
 * `node_modules` carries them now, and whether this shell switches them off. None decides the verdict.
 */
export function probeChecks(cwd: string, instrumented: boolean): ProbeCheck[] {
  const pkg = readPackageJson(cwd);
  const scripts = (pkg?.data.scripts ?? {}) as Record<string, unknown>;
  const deno = readDenoConfig(cwd);
  const denoCommand = deno ? denoStartCommand(deno) : null;
  const stepIn = instrumentStepScript(scripts)
    ?? (denoCommand !== null && NAMES_INSTRUMENT.test(denoCommand) ? 'deno.json start' : undefined);
  const step = stepIn !== undefined;
  // A config whose only Connect plugin is the one that reads the originals adds no probes.
  const plugin = EXTENSIONS.flatMap((ext) => [`vite.config.${ext}`, `next.config.${ext}`, `nuxt.config.${ext}`, `astro.config.${ext}`])
    .some((file) => {
      const text = existsSync(join(cwd, file)) ? read(join(cwd, file)) : '';
      return text.includes(MODULE) && (!text.includes(ORIGINALS_PLUGIN) || /\b(?:patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(text));
    });
  const off = /^(0|off|false|no)$/i.test((process.env.PATCHSTACK_PROBES ?? '').trim());
  // Yarn Plug'n'Play keeps packages in zip archives: an on-disk step there changes nothing; the load-time
  // hooks in the start script do.
  const pnp = yarnPnp(cwd);
  const hooks = startsWithHooks(scripts);
  // Bun, Deno and Cloudflare Workers run none of Node's load-time hooks: there, only probes on disk or a
  // build plugin count.
  const runtime = startRuntime(cwd);
  const guardFile = runtime === null ? nodeGuardWithHooks(cwd) : undefined;
  const guardHooks = guardFile !== undefined;
  const where = runtime === 'workers' ? 'the app runs on Cloudflare Workers' : `the start command runs ${runtime === 'bun' ? 'Bun' : 'Deno'}`;
  const runtimeGap: ProbeCheck[] = runtime !== null && !instrumented && !plugin && nodeGuardWithHooks(cwd) !== undefined
    ? [{ group: 'probes', label: `${where}, where the guard's load-time hooks do not run`, ok: false, deploy: true,
      hint: 'the probes must be on disk: run `npx @patchstack/connect probes instrument` after the final install (an install with `--ignore-scripts` skips a postinstall step)',
      said: `${where}, where the guard's load-time hooks do not run. Run \`npx @patchstack/connect probes instrument\` after the final install.` }]
    : [];
  // package.json's own start script running Deno skips the deno.json start task and the step in it.
  const pkgStart = [scripts.start, scripts.serve].find((v): v is string => typeof v === 'string' && v.trim() !== '');
  if (runtime === 'deno' && stepIn === 'deno.json start' && pkgStart !== undefined && !/\bdeno\s+task\s+start\b/.test(pkgStart) && !instrumented && !plugin) {
    runtimeGap.push({ group: 'probes', label: 'the start script runs the deno.json start task, which runs `probes instrument`', ok: false, deploy: true,
      hint: `package.json's start script runs \`${pkgStart}\` itself, so the step in the deno.json start task never runs and nothing on disk carries probes: start with \`deno task start\`, or run \`npx @patchstack/connect probes instrument\` after the install`,
      said: 'package.json\'s start script skips the deno.json start task, and its `probes instrument` step. Start with `deno task start`.' });
  }
  // In an ES module entry, the hooks come after the static imports: a deploy that skips the step still misses those.
  const guardCovers = guardFile !== undefined && !esmGuard(cwd, guardFile);
  // Dormant probes are optional: a project that opted out (`protect --no-probes`) is told how to add them,
  // and nothing fails. One with no opt-out recorded has lost the step `protect` added, or never ran it:
  // `--strict` fails there, since nothing shows the deploy carries probes.
  if (!step && !plugin && !hooks && !guardHooks && !instrumented) {
    const optedOut = probesOptedOut(cwd);
    const add = pnp
      ? `to add them under Yarn Plug'n'Play, start the server with \`node ${REGISTER_FLAG}\`, or set \`nodeLinker: node-modules\` in .yarnrc.yml and run \`npx @patchstack/connect protect\` again`
      : 'to add them, run `npx @patchstack/connect protect` again (it adds them to the build), or `npx @patchstack/connect probes instrument` after each install';
    return [optedOut
      ? { group: 'probes', label: 'dormant probes are optional and not set up', ok: true, info: true, hint: `switched off in .patchstackrc.json; ${add}` }
      : { group: 'probes', label: 'dormant probes are optional and not set up', ok: false, optional: true, deploy: true,
        hint: `${add}; or record that this app goes without them with \`npx @patchstack/connect protect --no-probes\``,
        said: 'not set up: no build or install step adds them. Run `npx @patchstack/connect protect` again, or `npx @patchstack/connect protect --no-probes` if this app goes without them.' }, ...runtimeGap];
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
        : stepIn === 'deno.json start'
          ? `set up. They are added to your dependencies each time the server starts (the deno.json start task runs \`probes instrument\`). ${now}`
          : `set up. They are added to your dependencies when the \`${stepIn}\` script runs. ${now}`;
  const carriesNow = instrumented || (plugin && builtWithProbes(cwd)) || (pnp && hooks);
  return [
    ...(openNextCloudflare(cwd) && hasDependency(cwd, 'next')
      ? [step && typeof scripts[stepIn!] === 'string' && !/ --exclude next\b/.test(scripts[stepIn!] as string)
        ? { group: 'probes' as const, label: 'the probe step leaves next out on OpenNext', ok: false, hint: `${OPENNEXT_NOTE}. Add \`--exclude next\` to the \`${stepIn}\` script's \`probes instrument\` step: without it every route of the deployed worker fails` }
        : { group: 'probes' as const, label: 'Next.js itself carries no probes on OpenNext', ok: true, info: true, hint: OPENNEXT_NOTE },
        { group: 'probes' as const, label: 'on OpenNext, probe rules block in route handlers only', ok: true, info: true, hint: OPENNEXT_PAGES }]
      : []),
    pnp && !plugin
      ? { group: 'probes' as const, label: 'the build or install adds dormant probes', ok: hooks,
        hint: `Yarn Plug'n'Play keeps packages in zip archives, which \`probes instrument\` cannot change: start the server with \`node ${REGISTER_FLAG}\` (\`npx @patchstack/connect protect\` writes it into a \`node\` start script), use a Connect build plugin, or set \`nodeLinker: node-modules\` in .yarnrc.yml`,
        said: `not added: Yarn Plug'n'Play keeps packages in zip archives, which \`probes instrument\` cannot change. Start the server with \`node ${REGISTER_FLAG}\` (\`npx @patchstack/connect protect\` writes it into a \`node\` start script), use a Connect build plugin, or set \`nodeLinker: node-modules\` in .yarnrc.yml.` }
      : { group: 'probes' as const, label: 'the build or install adds dormant probes', ok: step || plugin || guardHooks,
        hint: 'run `npx @patchstack/connect protect` again, or add `npx @patchstack/connect probes instrument` after install, or after the build with `npx @patchstack/connect probes restore` before it',
        said: `${instrumented ? 'node_modules carries them now, but nothing in the build or install adds them again after the next install' : 'nothing in the build or install adds them'}. Run \`npx @patchstack/connect protect\` again, or add \`npx @patchstack/connect probes instrument\` after install, or after the build with \`npx @patchstack/connect probes restore\` before it.` },
    ...(viteServerBuild(cwd) && viteConfigReadsOriginalsOnly(cwd)
      ? [{ group: 'probes' as const, label: 'the Vite build of the server adds probes', ok: false, deploy: true as const,
        hint: `the build script runs \`vite build --ssr\`, and the Vite config has only ${ORIGINALS_PLUGIN}(), which keeps probes out of what it bundles into the server: run \`npx @patchstack/connect protect\` again, which puts patchstackProbes() there instead`,
        said: `the Vite config builds the server too, and ${ORIGINALS_PLUGIN}() keeps probes out of it. Run \`npx @patchstack/connect protect\` again.` }]
      : []),
    ...(nextTurbopackWithoutRules(cwd) && step && !instrumentStepAfterBuild(scripts)
      ? [{ group: 'probes' as const, label: 'the browser build reads the original files', ok: false,
        hint: 'before Next.js 16, `next build --turbopack` reads the files `probes instrument` changed for the browser too; run `npx @patchstack/connect protect` again, which moves the step after the build',
        said: 'before Next.js 16, `next build --turbopack` reads the files `probes instrument` changed for the browser too. Run `npx @patchstack/connect protect` again, which moves the step after the build.' }]
      : []),
    ...(hasDependency(cwd, 'next') && step && !openNextCloudflare(cwd) && !EXTENSIONS.some((ext) => existsSync(join(cwd, `next.config.${ext}`)) && /\bwithPatchstackProbes\b/.test(read(join(cwd, `next.config.${ext}`))))
      ? [{ group: 'probes' as const, label: 'the Next.js build adds probes to the packages it bundles', ok: false, deploy: true as const,
        hint: nextTurbopackWithoutRules(cwd)
          ? 'before Next.js 16, `next build --turbopack` takes no probes from the config wrapper, and the step after the build reaches only node_modules, not the packages bundled into .next: build with webpack or Next.js 16, then run `npx @patchstack/connect protect` again'
          : `no next.config wraps the config with withPatchstackProbes, so the step after the build reaches only node_modules, not the packages bundled into .next; run \`npx @patchstack/connect protect\` again, which adds it (or writes ${CREATED_NEXT_CONFIG} where there is none)`,
        said: 'the packages the Next.js build bundles into .next carry no probes: only the step after the build adds them, to node_modules. Run `npx @patchstack/connect protect` again.' }]
      : []),
    ...(appNextMajor(cwd) < 15 && plugin && !nextHookEnabled(cwd)
      ? [{ group: 'probes' as const, label: 'Next.js runs instrumentation.ts from the first request', ok: false,
        hint: 'before Next.js 15, add `experimental: { instrumentationHook: true }` to next.config, or the first request after a start is not checked',
        said: 'before Next.js 15, add `experimental: { instrumentationHook: true }` to next.config, or the first request after a start is not checked.' }]
      : []),
    ...mechanismCheck(cwd, scripts, stepIn, pnp && hooks),
    ...runtimeGap,
    ...((): ProbeCheck[] => {
      const angular = angularServerBuild(cwd);
      return angular === null ? [] : [{ group: 'probes', label: "Angular's server build carries probes", ok: false, deploy: true, hint: angularServerGap(angular), said: `${angularServerGap(angular)}.` }];
    })(),
    // The start script's entry, where it is a bundle of dependencies outside node_modules (an Astro or
    // esbuild server build): the server runs that file, so probes in node_modules do not reach them.
    ...((): ProbeCheck[] => {
      const bundle = entryBundle(cwd);
      if (!bundle) return [];
      const label = `${entryBundleName(bundle)} carries probes for what it bundles`;
      if (bundle.instrumented) return [{ group: 'probes', label, ok: true }];
      const what = bundle.packages.length > 0 ? `${bundle.packages.slice(0, 8).join(', ')}${bundle.packages.length > 8 ? ', …' : ''}` : 'the guard and its dependencies';
      const fix = bundle.unseen === true
        ? `it and the files it loads ${UNSEEN}: if a bundler put them there, build with a Connect build plugin, or run \`probes instrument\` before the bundler (\`npx @patchstack/connect protect\` says how)`
        : bundle.unreadable === true
        ? 'it is a bundle with no notes of what it holds (minified or webpack production output, or a compiled executable) and no probes, and the server runs that file, not node_modules: build it with a Connect build plugin, or run `npx @patchstack/connect probes verify --runtime`'
        : `it bundles ${what} without them, and the server runs that file, not node_modules: add a Connect build plugin to the bundler config`;
      // What ships until the next build: a bundle older than package.json (built before the wiring) fails
      // too, with a note to rebuild.
      const stale = mtimeMs(join(cwd, bundle.file)) < mtimeMs(join(cwd, 'package.json'));
      const hint = stale ? `${fix}; it was built before package.json last changed, so rebuild and check again` : fix;
      return [{ group: 'probes', label, ok: false, deploy: true, ...(bundle.unreadable === true ? { unverifiable: true } : {}), hint, said: `${bundle.file} ${fix.slice(3)}.` }];
    })(),
    // Worded for the state it reports, so a `!` line says what is missing rather than what is there.
    { group: 'probes', label: carriesNow ? 'node_modules carries probes now' : 'node_modules carries no probes yet', ok: carriesNow, optional: true,
      hint: plugin
        ? 'the next build adds them (a build with the plugin writes patchstack-probes.json beside its output)'
        : stepIn === 'postinstall' && yarnClassic(cwd)
          ? 'Yarn 1 runs postinstall only on an install that changes something: run `npx @patchstack/connect probes instrument` now'
          : 'they are added by the next install or build; run `npx @patchstack/connect probes instrument` to add them now',
      // Said only where the build or install adds them: where nothing does, the line above says so.
      said: plugin || (step && !pnp) ? added() : undefined },
    // Each hosting config that runs a build or install: whether it runs the step above where the app is deployed.
    ...(stepIn !== undefined && stepIn !== 'deno.json start' && !pnp
      ? deployPaths(cwd, stepIn, enclosingWorkspaceRoot(cwd)).map((found): ProbeCheck => {
        const label = found.bundled
          ? `the server bundle is built after \`probes instrument\` (${found.file}: \`${found.command}\`)`
          : `the deploy runs the \`${stepIn}\` step (${found.file}: \`${found.command}\`)`;
        if (found.problem === null) return { group: 'probes', label, ok: true };
        // A Connect build plugin or the load-time hooks (the start script's, or the guard's) add the probes without the script: skipping it is a note.
        // Not for a server bundle: what it bundled no load-time hook reaches.
        if ((plugin || hooks || guardCovers) && !found.bundled) return { group: 'probes', label, ok: false, optional: true, hint: `${found.problem}; the ${plugin ? 'Connect build plugin' : hooks ? 'load-time hooks in the start script' : 'load-time hooks the guard installs'} still add${plugin ? 's' : ''} the probes` };
        return { group: 'probes', label, ok: false, deploy: true, hint: found.problem, said: `${found.file} skips them on deploy: ${found.problem}.` };
      })
      : []),
    // A Worker: whether `wrangler deploy` bundles instrumented dependencies.
    ...((): ProbeCheck[] => {
      // `cf` runs neither the build script nor, with Vite, a build command: what an install or the Vite plugin adds counts.
      if (existsSync(join(cwd, CF_CONFIG)) && !plugin) {
        const ok = instrumented || ['postinstall', 'install', 'prepare'].includes(stepIn ?? '');
        const hint = '`cf deploy` bundles node_modules as they are and runs no `build` script: run `npx @patchstack/connect protect` to instrument them after each install, or run `npx @patchstack/connect probes instrument` before each deploy';
        return [{ group: 'probes', label: `\`cf deploy\` bundles instrumented dependencies (${CF_CONFIG})`, ok, ...(ok ? {} : { deploy: true, hint, said: `A Worker deploy ships no probes: ${hint}.` }) }];
      }
      const found = workerCheck(cwd, instrumented, /--include\s+["']?([^"'\s]+)/.exec(String(stepIn !== undefined ? scripts[stepIn] ?? '' : ''))?.[1] ?? '*,profile:advisories');
      // Vite builds this Worker, and the plugin in its config adds the probes.
      if (found === null || (plugin && hasDependency(cwd, '@cloudflare/vite-plugin'))) return [];
      if (found.unknown) return [{ group: 'probes', label: found.label, ok: false, deploy: true, unverifiable: true, hint: found.hint }];
      return [found.ok ? { group: 'probes', label: found.label, ok: true }
        : { group: 'probes', label: found.label, ok: false, deploy: true, hint: found.hint, said: `A Worker deploy ships no probes: ${found.hint}.` }];
    })(),
    // Each Dockerfile whose final stage installs or copies node_modules: whether it instruments them after.
    ...(stepIn !== undefined && stepIn !== 'deno.json start' && !pnp
      ? dockerfilesIn(cwd).flatMap((file): ProbeCheck[] => {
        const stage = finalStage(read(join(cwd, file)), scriptExpander(cwd));
        if (stage === null) return [];
        const label = `the final stage of ${file} instruments the dependencies it installs`;
        const needs = stageNeeds(stage, ['postinstall', 'install', 'prepare'].includes(stepIn));
        if (needs === 'ok') return [{ group: 'probes', label, ok: true }];
        const include = /--include\s+["']?([^"'\s]+)/.exec(String(scripts[stepIn] ?? ''))?.[1] ?? '*,profile:advisories';
        const fix = needs === 'line'
          ? `add \`${dockerInstrumentLine(include)}\` after line ${stage.after + 1} (\`${stage.installs}\`), or run \`npx @patchstack/connect protect\` to add it`
          : manualDockerHint(file, include, stage);
        // The build plugin or load-time hooks that reach this app's code add the probes without the line: a note.
        if (plugin || hooks || guardCovers) return [{ group: 'probes', label, ok: false, optional: true, hint: `${fix}; the ${plugin ? 'Connect build plugin' : hooks ? 'load-time hooks in the start script' : 'load-time hooks the guard installs'} still add${plugin ? 's' : ''} the probes` }];
        // Where the file does not say what the stage runs with, it is neither a pass nor a known gap.
        if (needs === 'unknown') return [{ group: 'probes', label, ok: false, deploy: true, unverifiable: true, hint: fix }];
        return [{ group: 'probes', label, ok: false, deploy: true, hint: fix, said: `${file} starts the app with dependencies nothing instrumented: ${fix}.` }];
      })
      : []),
    ...(stepIn !== undefined && ['postinstall', 'install', 'prepare'].includes(stepIn) && yarnClassic(cwd)
      ? [{ group: 'probes' as const, label: 'Yarn 1 runs postinstall only on an install that changes something', ok: false, optional: true,
        hint: 'after `yarn install` reports "Already up-to-date", node_modules keeps what it had; where it was replaced without an install (a restored cache), run `npx @patchstack/connect probes instrument`' }]
      : []),
    ...((runtime === null || runtime === 'workers') && !off && !guardWired(cwd)
      ? [noGuardCheck(cwd, runtime, instrumented)]
      : []),
    ...(off ? [{ group: 'probes' as const, label: 'PATCHSTACK_PROBES switches probes off in this shell', ok: false, optional: true, hint: 'unset it where the app runs for probe rules to apply',
      said: 'PATCHSTACK_PROBES switches them off in this shell. Unset it where the app runs for probe rules to apply.' }] : []),
    { group: 'probes', label: 'a TypeScript compiler the probe transform can use', ok: compiler() !== null, hint: NO_COMPILER,
      said: NO_COMPILER.replace(/^dormant probes are off: /, 'off: ') },
  ];
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** Where a generated Node guard is kept: one that calls `startGuardProbeRules` installs the load-time hooks as it loads. */
const NODE_GUARDS = ['src/patchstack', 'server/patchstack', 'patchstack'].flatMap((dir) => ['guard.ts', 'guard.js', 'guard.mjs', 'guard.cjs'].map((file) => `${dir}/${file}`));
const GUARD_HOOKS = 'startGuardProbeRules(';
/**
 * The generated Node guard that installs the load-time hooks, where the app set probes up (the step, or
 * `"probes": { "enabled": true }`) and has not opted out. The hooks then add the probes where the step did
 * not run.
 */
function nodeGuardWithHooks(cwd: string): string | undefined {
  const settings = probeSettings({}, cwd);
  const scripts = (readPackageJson(cwd)?.data.scripts ?? {}) as Record<string, unknown>;
  if (!settings.enabled || (instrumentStepScript(scripts) === undefined && !settings.optedIn)) return undefined;
  return NODE_GUARDS.find((file) => existsSync(join(cwd, file)) && read(join(cwd, file)).includes(GUARD_HOOKS));
}

/** Whether the app's generated Node guard installs the load-time hooks (see `nodeGuardWithHooks`). */
export function guardInstallsHooks(cwd: string): boolean {
  return nodeGuardWithHooks(cwd) !== undefined;
}

/**
 * Whether the guard loads as an ES module: the entry's static imports then load before it, and its hooks
 * miss them, so the step is still needed for them.
 */
function esmGuard(cwd: string, guard: string): boolean {
  return guard.endsWith('.mjs') || (!guard.endsWith('.cjs') && readPackageJson(cwd)?.data.type === 'module');
}

/** What skips a step in each script, for the line that names it. */
const INSTALL_SKIPS = '`--ignore-scripts`, Yarn 1 installs that change nothing, Docker stages that copy node_modules, and platform install commands of their own';
const BUILD_SKIPS = 'platform build commands of their own on Vercel, Netlify, Railway, Render and the like';
const SKIPPED_BY: Readonly<Record<string, string>> = {
  postinstall: INSTALL_SKIPS, install: INSTALL_SKIPS, prepare: INSTALL_SKIPS,
  build: BUILD_SKIPS, prebuild: `\`--ignore-scripts\` and ${BUILD_SKIPS}`, postbuild: `\`--ignore-scripts\` and ${BUILD_SKIPS}`,
};

/**
 * Which mechanism gets the probes into what runs in production, as one `--check` line, for each
 * project with probes set up: a build plugin in the build config, the load-time hooks of the guard or of
 * the start script, or a script alone, named with what skips it.
 */
function mechanismCheck(cwd: string, scripts: Record<string, unknown>, stepIn: string | undefined, pnpHooks: boolean): ProbeCheck[] {
  const config = (base: string) => EXTENSIONS.map((ext) => `${base}.${ext}`).find((file) => existsSync(join(cwd, file)) && /\b(?:patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(read(join(cwd, file))));
  const script = stepIn !== undefined && stepIn !== 'deno.json start' ? stepIn : undefined;
  const skipped = (name: string) => `the \`${name}\` script (skipped by ${SKIPPED_BY[name] ?? BUILD_SKIPS})`;
  const vite = config('vite.config') ?? config('astro.config');
  const next = config('next.config');
  // Load-time hooks only run on Node.
  const guard = startRuntime(cwd) === null ? nodeGuardWithHooks(cwd) : undefined;
  let how: string | null = null;
  if (config('nuxt.config')) how = 'added by the Nuxt module in nuxt.config, to the server output and the dependencies it copies';
  else if (next) how = `added by the Next.js config wrapper in ${next} to the server bundle${script ? `; Next.js's own server and its external packages by ${skipped(script)}` : ''}`;
  else if (vite) how = `added by the Vite build plugin in ${vite} to the server bundle${script ? `; the dependencies it leaves external by ${skipped(script)}` : ''}`;
  else if (guard && esmGuard(cwd, guard)) how = `added at load time by the guard import (${guard}) where the step did not run, to the dependencies loaded after it; the ES module entry's static imports load before it, and get them only from ${script ? skipped(script) : '`probes instrument`'}`;
  else if (guard) how = `added at load time by the guard import (${guard}) to the dependencies loaded after it, where the step did not run${script ? `; on disk by the \`${script}\` script where it runs` : ''}`;
  else if (pnpHooks) how = 'added at load time by `node --import @patchstack/connect/probes/register` in the start script (a platform start command of its own skips it)';
  else if (stepIn === 'deno.json start') how = 'added by the deno.json start task (a start command of its own skips it)';
  else if (script) how = `added only by ${skipped(script)}`;
  return how === null ? [] : [{ group: 'probes', label: `probes: ${how}`, ok: true, optional: true }];
}

/**
 * What `protect` says about dormant probes once it has run: one line for each thing still to happen, in
 * the state it is in, or that they are ready. Nothing where they are not set up.
 */
export function probeSetupLines(cwd: string, instrumented: boolean): string[] {
  const checks = probeChecks(cwd, instrumented);
  if (checks.some((c) => c.info && !c.label.startsWith(NO_GUARD))) return [];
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

/** Waits for the guard's first rules on hosts that start a process for a request, and only there. */
const AWAIT_GUARD = 'if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) await guard;';
/** The line versions before this one wrote in its place. */
const EARLIER_GUARD_LINE = /^([ \t]*)void (\(await import\("[^"\n]+"\)\)\.getPatchstackProtection\(\)\.catch\(\(\) => \{\}\);)[ \t]*(\r?)$/m;

/**
 * The block `register()` runs: in Next.js's Node server (not the edge runtime, and not while building),
 * install the request seam, so probe blocks inside Next.js are answered 403, and create the guard in this
 * process, where Next.js's own instrumented files run, so probe rules apply to them. The guard is not
 * awaited by a server, which listens at once; in a hosted function a request starts the process, and waits for
 * the first rule fetch as it does behind the guard (a few seconds at most). Nothing here can stop the server starting.
 * A `register()` that is not `async` is made so, and Next.js awaits it, so the seam is in place before the
 * first request; the start marker records that. Where a return type that is not a Promise rules `async`
 * out (`: void`), the block runs in an `async` arrow it starts instead, and the declaration stays as written.
 */
function hookBlock(guard: string, inArrow = false, eol = '\n', madeAsync = false): string {
  const body = [
    'try {',
    '  (await import("@patchstack/connect/probes/next-server")).installNodeServerSeam();',
    `  const guard = (await import("${guard}")).getPatchstackProtection().catch(() => {});`,
    '  // A function starts with a request, which waits for its rules; a server listens at once.',
    `  ${AWAIT_GUARD}`,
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
  if ([HOOK_START, ASYNC_HOOK_START, EARLIER_HOOK_START].some((marker) => source.includes(marker)) && EARLIER_GUARD_LINE.test(source)) {
    const updated = source.replace(EARLIER_GUARD_LINE, (_, indent: string, start: string, cr: string) => `${indent}const guard = ${start}${cr}\n${indent}// A function starts with a request, which waits for its rules; a server listens at once.${cr}\n${indent}${AWAIT_GUARD}${cr}`);
    writeProjectFileSync(cwd, file, updated);
    log(`updated the Next.js server seam in ${file}`);
    return { changed: [...scaffolded, file], hint: null };
  }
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
  const siblings = browserSiblingsLeft(cwd);
  const results = [...probeWiringDirs(cwd), ...siblings].map((dir) => {
    // A sibling loses only the plugin that reads the originals for it, never wiring of its own.
    const rel = relative(cwd, dir).split(sep).join('/');
    const one = siblings.includes(dir) ? unwireSibling(dir, rel) : unwireOne(dir);
    return { changed: one.changed.map((file) => (rel ? `${rel}/${file}` : file)), hint: one.hint };
  });
  const hints = results.map((r) => r.hint).filter((h): h is string => h !== null);
  return { changed: results.flatMap((r) => r.changed), hint: hints.length > 0 ? hints.join('\n') : null };
}

/**
 * Removal inside a workspace package: the other packages of the workspace whose conventional Vite config
 * carries the plugin that reads the originals, which a run of `protect` added beside it, where no other
 * package of the workspace still adds probes. Only package.json and those configs are read. Empty at a
 * workspace root, whose packages are unwired with it.
 */
function browserSiblingsLeft(cwd: string): string[] {
  if (workspacePackageDirs(cwd).length > 0) return [];
  const root = enclosingWorkspaceRoot(cwd);
  if (root === null) return [];
  const self = resolve(cwd);
  const others = [root, ...workspacePackageDirs(root)].map((dir) => resolve(dir)).filter((dir) => dir !== self);
  const wired = others.filter((dir) => originalsConfigs(dir).length > 0);
  if (wired.length === 0) return [];
  const addsProbes = (dir: string) => hasInstrumentStep(dir)
    || ['vite.config', 'next.config', 'nuxt.config', 'astro.config'].flatMap((base) => EXTENSIONS.map((ext) => join(dir, `${base}.${ext}`)))
      .some((file) => existsSync(file) && /\b(patchstackProbes|patchstackProbesNuxt|withPatchstackProbes)\b/.test(read(file)));
  if (others.some(addsProbes)) return [];
  return wired;
}

/** The conventional Vite configs in `dir` that name the plugin that reads the originals. */
function originalsConfigs(dir: string): string[] {
  return conventionalViteConfigs(dir).filter((file) => read(join(dir, file)).includes(ORIGINALS_PLUGIN));
}

/** A sibling's plugin that reads the originals, taken out where that is safe; named by its path where not. */
function unwireSibling(dir: string, rel: string): ProbeWiring {
  const changed = unwireOriginals(dir);
  const left = originalsConfigs(dir);
  const hint = left.length > 0 ? `dormant probes: remove ${ORIGINALS_PLUGIN}() from ${left.map((file) => `${rel}/${file}`).join(', ')} by hand` : null;
  if (hint) log(hint);
  return { changed, hint };
}

function unwireOne(cwd: string): ProbeWiring {
  const changed = [...new Set([...unwireInstrumentScript(cwd), ...unwireDockerfiles(cwd), ...unwireWranglerBuild(cwd), ...unwirePnpStart(cwd), ...unwireDenoStart(cwd), ...unwireNextInstrumentation(cwd), ...unwrapNextConfig(cwd), ...unwireOriginals(cwd), ...unwireArrayConfig(cwd), ...unwireEsbuildFiles(cwd)])];
  // Whatever is still there after that is in a shape this did not write: say where, never "nothing found".
  const configs = ['vite.config', 'nuxt.config', 'next.config', 'astro.config'].flatMap((base) => EXTENSIONS.map((ext) => `${base}.${ext}`));
  const remaining = [...configs, ...HOOKS, 'package.json', 'deno.json', ...esbuildBuildFiles(cwd)].filter((name) => {
    if (!existsSync(join(cwd, name))) return false;
    return /\b(patchstackProbes|patchstackProbesEsbuild|patchstackProbeOriginals|patchstackProbesNuxt|withPatchstackProbes|installNextServerSeam|installNodeServerSeam)\b|probes instrument|probes\/register/.test(read(join(cwd, name)));
  });
  const hint = remaining.length > 0 ? `dormant probes: remove what remains in ${remaining.join(', ')} by hand` : null;
  if (hint) log(hint);
  for (const file of changed) log(`removed dormant probes from ${file}`);
  return { changed, hint };
}

/**
 * The esbuild plugin `wireEsbuildFile` added to a build file the build script runs, and its import: exactly
 * the text it wrote, so the file builds once Connect is uninstalled. A file where any other mention is left
 * stays as it is, for the hand.
 */
function unwireEsbuildFiles(cwd: string): string[] {
  const call = `${ESBUILD_PLUGIN}()`;
  const changed: string[] = [];
  for (const file of esbuildBuildFiles(cwd)) {
    const source = read(join(cwd, file));
    if (!source.includes(ESBUILD_PLUGIN)) continue;
    let out = source;
    for (const [from, to] of [[` plugins: [${call}],`, ''], [`, ${call}`, ''], [`[${call}]`, '[]']] as const) {
      if (out.includes(from)) {
        out = out.replace(from, to);
        break;
      }
    }
    for (const eol of ['\r\n', '\n']) {
      for (const line of [`import { ${ESBUILD_PLUGIN} } from '${MODULE}';`, `const { ${ESBUILD_PLUGIN} } = require('${MODULE}');`]) {
        if (out.includes(`${eol}${line}`)) out = out.replace(`${eol}${line}`, '');
        else if (out.includes(`${line}${eol}`)) out = out.replace(`${line}${eol}`, '');
      }
    }
    if (out.includes(ESBUILD_PLUGIN)) continue;
    writeProjectFileSync(cwd, file, out);
    changed.push(file);
  }
  return changed;
}

function unwrapNextConfig(cwd: string): string[] {
  const file = EXTENSIONS.map((ext) => `next.config.${ext}`).find((name) => existsSync(join(cwd, name)));
  const ts = sourceCompiler(cwd);
  if (!file || !ts) return [];
  const source = read(join(cwd, file));
  if (!source.includes('withPatchstackProbes')) return [];
  if (file === CREATED_NEXT_CONFIG && [false, true].some((hook) => source.replace(/\r\n/g, '\n') === createdNextConfigText(hook))) {
    rmSync(join(cwd, file));
    return [file];
  }
  const tree = parsedSource(ts, file, source);
  const found = tree && exported(ts, tree);
  if (!tree || !found) return [];
  const call = found.node;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== 'withPatchstackProbes' || call.arguments.length !== 1) return [];
  let out = source.slice(0, call.getStart(tree)) + call.arguments[0]!.getText(tree) + source.slice(call.end);
  for (const line of [
    "\r\nimport { withPatchstackProbes } from '@patchstack/connect/probes';",
    "\r\nconst { withPatchstackProbes } = require('@patchstack/connect/probes');",
    "\nimport { withPatchstackProbes } from '@patchstack/connect/probes';",
    "\nconst { withPatchstackProbes } = require('@patchstack/connect/probes');",
    "import { withPatchstackProbes } from '@patchstack/connect/probes';\r\n",
    "const { withPatchstackProbes } = require('@patchstack/connect/probes');\r\n",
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

/** Take out what `wireOriginals` added: the config it wrote, or the plugin in the app's Vite config. */
function unwireOriginals(cwd: string): string[] {
  const created = join(cwd, ORIGINALS_CONFIG_FILE);
  if (existsSync(created) && read(created) === ORIGINALS_CONFIG) {
    removeFileSync(created);
    return [ORIGINALS_CONFIG_FILE];
  }
  return unwireArrayConfig(cwd, ORIGINALS_PLUGIN);
}

/**
 * `source` with `cuts` taken out, and the plugin's import: found in the syntax tree however it is
 * formatted, an import or require of Connect's module that brings in `name` alone, with the line it is on.
 */
function removeImport(ts: Compiler, tree: tsType.SourceFile, source: string, name: string, cuts: Array<[number, number]>): string {
  const statement = tree.statements.find((st) => importsOnly(ts, st, name));
  const all = [...cuts];
  if (statement) {
    const start = statement.getStart(tree);
    const end = source[statement.end] === '\n' ? statement.end + 1 : source.slice(statement.end, statement.end + 2) === '\r\n' ? statement.end + 2 : statement.end;
    all.push([start, end]);
  }
  let out = source;
  for (const [a, b] of all.sort((x, y) => y[0] - x[0])) out = out.slice(0, a) + out.slice(b);
  return out;
}

/** Whether `st` imports or requires Connect's probes module for `name` and nothing else. */
function importsOnly(ts: Compiler, st: tsType.Statement, name: string): boolean {
  const only = (elements: readonly { name: tsType.Node; propertyName?: tsType.Node }[]) =>
    elements.length === 1 && !elements[0]!.propertyName && ts.isIdentifier(elements[0]!.name) && elements[0]!.name.text === name;
  if (ts.isImportDeclaration(st)) {
    const bindings = st.importClause?.namedBindings;
    return ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text === MODULE && !st.importClause?.name
      && bindings !== undefined && ts.isNamedImports(bindings) && only(bindings.elements);
  }
  if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
    const decl = st.declarationList.declarations[0]!;
    const init = decl.initializer;
    return ts.isObjectBindingPattern(decl.name) && only(decl.name.elements) && init !== undefined && ts.isCallExpression(init)
      && ts.isIdentifier(init.expression) && init.expression.text === 'require' && init.arguments.length === 1
      && ts.isStringLiteral(init.arguments[0]!) && init.arguments[0].text === MODULE;
  }
  return false;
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
  const all = [
    ['vite.config', 'patchstackProbes', 'vite'], ['vite.config', ORIGINALS_PLUGIN, 'vite'], ['nuxt.config', 'patchstackProbesNuxt', 'nuxt'],
    ['astro.config', 'patchstackProbes', 'astro'], ['astro.config', ORIGINALS_PLUGIN, 'astro'],
  ] as const;
  const plugins = all.filter(([, name]) => only === undefined || name === only);
  // Vite: every conventional config that carries the plugin, wherever it sits in Vite's order.
  const files = (base: string): string[] =>
    base === 'vite.config' ? conventionalViteConfigs(cwd) : EXTENSIONS.map((ext) => `${base}.${ext}`).filter((f) => existsSync(join(cwd, f))).slice(0, 1);
  for (const [file, name, kind] of plugins.flatMap(([base, name, kind]) => files(base).map((file) => [file, name, kind] as const))) {
    const source = read(join(cwd, file));
    if (!source.includes(name)) continue;
    const tree = parsedSource(ts, file, source);
    const found = tree && exported(ts, tree);
    if (!tree || !found) continue;
    let node = configObject(ts, tree, found.node);
    if (!node) continue;
    // Astro: the `vite` key this added whole goes whole; in one the config had, its `plugins` as for Vite.
    const vite = kind === 'astro' ? namedProperty(ts, node, 'vite') : null;
    if (kind === 'astro') {
      if (!vite) continue;
      const after = source.slice(vite.end, vite.end + 1) === ',' ? vite.end + 1 : vite.end;
      if (source.slice(vite.getFullStart(), after) === ` vite: { plugins: [${name}()] },`) {
        const out = removeImport(ts, tree, source, name, [[vite.getFullStart(), after]]);
        if (out !== null && !out.includes(name) && parsedSource(ts, file, out)) {
          writeProjectFileSync(cwd, file, out);
          changed.push(file);
        }
        continue;
      }
      const inner = unwrap(ts, vite.initializer);
      if (!ts.isObjectLiteralExpression(inner)) continue;
      node = inner;
    }
    const key = kind === 'nuxt' ? 'modules' : 'plugins';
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
    const out = removeImport(ts, tree, source, name, [[from, to]]);
    // Only a file that still parses and no longer names the plugin is written.
    if (out.includes(name) || !parsedSource(ts, file, out)) continue;
    writeProjectFileSync(cwd, file, out);
    changed.push(file);
  }
  return changed;
}

/** Whether `.patchstackrc.json` in `dir` records the opt-out from dormant probes (`"probes": { "enabled": false }`). */
export function probesOptedOut(dir: string): boolean {
  const file = join(dir, '.patchstackrc.json');
  if (!existsSync(file)) return false;
  try {
    const data = JSON.parse(read(file)) as { probes?: { enabled?: unknown } } | null;
    return data?.probes?.enabled === false;
  } catch {
    return false;
  }
}

/**
 * Record in `.patchstackrc.json` in `dir` that the app opted out of dormant probes (`protect --no-probes`,
 * `--remove-probes`): `"probes": { "enabled": false }`, which the guard's load-time hooks honour as they
 * honour `PATCHSTACK_PROBES=0`. With `out` false, a record already there is taken out (a later `protect`
 * with probes, or `protect --remove`). Other settings in the file are kept; true where it changed.
 */
export function recordProbesOptOut(dir: string, out: boolean): boolean {
  const file = join(dir, '.patchstackrc.json');
  let data: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(read(file)) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      data = parsed as Record<string, unknown>;
    } catch {
      return false; // A file this cannot read is left alone.
    }
  } else if (!out) {
    return false;
  }
  const probes = data.probes !== null && typeof data.probes === 'object' && !Array.isArray(data.probes) ? { ...(data.probes as Record<string, unknown>) } : {};
  if (out ? probes.enabled === false : !('enabled' in probes)) return false;
  if (out) probes.enabled = false;
  else delete probes.enabled;
  const next: Record<string, unknown> = { ...data };
  if (Object.keys(probes).length > 0) next.probes = probes;
  else delete next.probes;
  if (Object.keys(next).length === 0 && !out) rmSync(file);
  else writeProjectFileSync(dir, file, JSON.stringify(next, null, 2) + '\n');
  return true;
}
