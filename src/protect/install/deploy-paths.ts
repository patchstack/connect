// Whether the deploy runs the package.json step that adds dormant probes.
//
// `protect` puts `probes instrument` in a package.json script: one that runs on install (postinstall,
// install, prepare) or around the build (build, prebuild, postbuild). A hosting config in the repository
// can run its own command instead, and then the step never runs where the app is deployed: a build command
// that calls the framework directly (`next build`) skips the package's build script, and an install with
// `--ignore-scripts` skips postinstall. This reads the configs found in the app's folder and the workspace
// root above it, and names each one that skips the step, with what to change.

import { existsSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { finalStage } from './docker.js';
import { read } from './util.js';
import { nodeBundlerStep } from './node-bundle.js';

export interface DeployPath {
  /** The config, relative to the app's folder. */
  file: string;
  /** What it runs, for the ✓ or ✗ line. */
  command: string;
  /** Null where it runs the step; otherwise what to change. */
  problem: string | null;
  /** The server bundle itself misses the probes: load-time hooks cannot add them to it. */
  bundled?: true;
}

/**
 * A step that bundles a server for Node with its dependencies in it: esbuild with --bundle and
 * --platform=node (unless it leaves packages external), or ncc. Its output carries the files as they are
 * when it runs.
 */
export const NODE_BUNDLE = (step: string): boolean =>
  (/(?:^|[\s;&|(/])esbuild(?=\s)/.test(step) && /\s--bundle\b/.test(step) && /\s--platform[= ]node\b/.test(step) && !/\s--packages[= ]external\b/.test(step))
  || /(?:^|[\s;&|(/])ncc\s+build\b/.test(step);

const INSTALL_STEPS = new Set(['postinstall', 'install', 'prepare']);
const BUILD_STEPS = new Set(['build', 'prebuild', 'postbuild']);

/** A command that runs the package's own build script (and with it prebuild and postbuild). */
const RUNS_BUILD_SCRIPT = /(?:^|[\s;&|(])(?:(?:npm|bun)\s+run(?:-script)?|pnpm(?:\s+run)?|yarn(?:\s+run)?|turbo(?:\s+run)?)\s+build(?:\s|$|["';&|)])/;
/** A command that runs a build tool directly, not through the package's build script. */
const DIRECT_BUILD = /(?:^|[\s;&|(])(?:(?:npx|bunx|pnpm\s+exec|pnpm\s+dlx|yarn)\s+)?(?:(?:next|vite|nuxt|nuxi|astro|remix|react-router|svelte-kit|vinxi|ng|gatsby|parcel)\s+build|tsup|webpack|rollup|esbuild|tsc)(?=\s|$|["';&|)])/;
/** An install command, by any package manager. */
export const INSTALL = /(?:^|[\s;&|(])(?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)|bun\s+(?:install|i)|yarn(?:\s+install)?(?=\s*(?:$|[;&|)"']|--)))(?=\s|$|["';&|)])/;
const IGNORE_SCRIPTS = /--ignore-scripts\b|\bNPM_CONFIG_IGNORE_SCRIPTS\s*=\s*["']?(?:true|1)\b|\bignore-scripts\s*=\s*true\b/i;

/** `npm run <name>` and the like (`npm run-script`, `pnpm <name>`, `yarn <name>`, `bun run`). */
const RUNS_SCRIPT = /(^|[\s;&|(])(?:(?:npm|bun)\s+run(?:-script)?|pnpm(?:\s+run)?|yarn(?:\s+run)?)\s+([\w:.@/-]+)/g;

/**
 * `command` with each package script it runs (by name, in `scripts`) written out, with the pre and post
 * scripts npm runs around it, a few levels deep.
 */
export function expandScripts(command: string, scripts: Record<string, unknown>, depth = 0): string {
  if (depth > 4) return command;
  return command.replace(RUNS_SCRIPT, (whole, lead: string, name: string) => {
    if (typeof scripts[name] !== 'string') return whole;
    const parts = [scripts[`pre${name}`], scripts[name], scripts[`post${name}`]].filter((part): part is string => typeof part === 'string');
    return `${lead}(${parts.map((part) => expandScripts(part, scripts, depth + 1)).join(' && ')})`;
  });
}

function scriptsIn(dir: string): Record<string, unknown> {
  const pkg = existsSync(join(dir, 'package.json')) ? json(join(dir, 'package.json')) : null;
  const scripts = pkg?.scripts;
  return scripts !== null && typeof scripts === 'object' ? (scripts as Record<string, unknown>) : {};
}

/**
 * The install that runs after the last `probes instrument` in `command` and replaces node_modules with
 * files that carry no probes (`npm ci --omit=dev` after the build), or null. An install that runs lifecycle
 * scripts where an install-time script instruments puts them back. `npm prune` keeps what it leaves.
 */
export function reinstallAfterStep(command: string, scripts: Record<string, unknown>): string | null {
  const steps = [...command.matchAll(/probes\s+instrument\b/g)];
  if (steps.length === 0) return null;
  const tail = command.slice(steps.at(-1)!.index);
  const install = INSTALL.exec(tail);
  if (!install) return null;
  const reruns = !IGNORE_SCRIPTS.test(tail)
    && [...INSTALL_STEPS].some((name) => typeof scripts[name] === 'string' && /probes\s+instrument\b/.test(scripts[name] as string));
  return reruns ? null : install[0].replace(/^[\s;&|(]/, '').trim();
}

const reinstallProblem = (install: string): string =>
  `\`${install}\` runs after \`probes instrument\` and replaces node_modules with files that carry no probes: add \`&& npx @patchstack/connect probes instrument\` after it`;

/** What a command does to a step that runs from `stepIn`: null where it runs it. `scripts` are the package's. */
function judge(raw: string, stepIn: string, kind: 'build' | 'install' | 'both', scripts: Record<string, unknown> = {}, hosting = false): string | null {
  // A value over several lines (a YAML block, a TOML multi-line string) is not read: nothing shows it runs the step.
  if (raw === MULTI_LINE) return 'this command spans several lines, which this does not read: put it on one line, or check by hand that it runs the package\'s build script (`npm run build`)';
  const command = expandScripts(raw, scripts);
  // An install after the step (a production reinstall at the end of the build) takes the probes back out.
  const reinstall = kind !== 'install' ? reinstallAfterStep(command, scripts) : null;
  if (reinstall !== null) return reinstallProblem(reinstall);
  // A command that instruments itself (the step `protect` puts in wrangler's build command) needs no script.
  if (/probes\s+instrument\b/.test(raw)) return null;
  if (INSTALL_STEPS.has(stepIn) && kind !== 'build' && INSTALL.test(command) && IGNORE_SCRIPTS.test(command)) {
    return `the install runs with --ignore-scripts, so \`${stepIn}\` (which runs \`probes instrument\`) never runs: drop --ignore-scripts, or run \`npx @patchstack/connect probes instrument\` after the install`;
  }
  // A command that reaches the step through the package scripts it runs needs nothing more.
  if (/probes\s+instrument\b/.test(command)) return null;
  if (BUILD_STEPS.has(stepIn) && kind !== 'install' && !RUNS_BUILD_SCRIPT.test(raw) && DIRECT_BUILD.test(raw)) {
    return `the build command runs the build tool directly, so the \`${stepIn}\` script (which runs \`probes instrument\`) never runs: use the package's build script (\`npm run build\`) instead`;
  }
  // A hosting build command that only installs: the package's build script never runs.
  if (BUILD_STEPS.has(stepIn) && kind !== 'install' && hosting && INSTALL.test(command) && !RUNS_BUILD_SCRIPT.test(command) && !DIRECT_BUILD.test(command) && command === raw) {
    return `the build command only installs, so the \`${stepIn}\` script (which runs \`probes instrument\`) never runs: add \`&& npm run build\` to it`;
  }
  // A package script that never reaches the step (`npm run build:prod`, where that is `vite build`).
  // Not where it hands the build to other packages (a workspace runner, another folder): their scripts are not these.
  if (BUILD_STEPS.has(stepIn) && kind !== 'install' && command !== raw && !/\b(?:turbo|nx|lerna)\b|--workspaces?\b|--filter\b|--prefix\b|\s-[wr]\b|--recursive\b|(?:^|[\s;&|(])cd\s/.test(command)) {
    return `\`${raw}\` runs \`${command.replace(/\s+/g, ' ')}\`, which never runs the \`${stepIn}\` script (which runs \`probes instrument\`): run the package's build script (\`npm run build\`), or add \`npx @patchstack/connect probes instrument\` to that script after its build`;
  }
  return null;
}

/** What a config gives for a command written over several lines, which this does not read. */
const MULTI_LINE = '(a command over several lines)';

/**
 * The value of `key` in a TOML `[section]`: a string, or the strings of an array joined by spaces;
 * MULTI_LINE for a multi-line string.
 */
function tomlValue(text: string, section: string, key: string): string | null {
  let inSection = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      inSection = header[1]!.trim() === section;
      continue;
    }
    if (!inSection) continue;
    const m = new RegExp(`^${key}\\s*=\\s*(.+)$`).exec(line);
    if (!m) continue;
    const value = m[1]!.trim();
    if (/^(?:"""|''')/.test(value)) return MULTI_LINE;
    const strings = [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((s) => s[1] ?? s[2] ?? '');
    return strings.length > 0 ? strings.join(' ') : null;
  }
  return null;
}

function json(file: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(read(file)) as unknown;
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);

/** The commands a Dockerfile's RUN lines (and ENV) run, continuation lines joined. */
function dockerCommands(text: string): string[] {
  const joined = text.replace(/\\\r?\n/g, ' ');
  const out: string[] = [];
  for (const line of joined.split('\n')) {
    const m = /^\s*(RUN|ENV)\s+(.+)$/i.exec(line);
    if (!m) continue;
    const body = m[2]!.trim();
    // The exec form: RUN ["npm", "ci"].
    const exec = /^\[(.*)\]$/.exec(body);
    out.push(m[1]!.toUpperCase() === 'ENV' ? body : exec ? [...exec[1]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((s) => s[1]).join(' ') : body);
  }
  return out;
}

/** The commands each hosting config found in `dir` runs, by kind. */
function configsIn(dir: string): { file: string; command: string; kind: 'build' | 'install' | 'both' }[] {
  const found: { file: string; command: string; kind: 'build' | 'install' | 'both' }[] = [];
  const at = (name: string) => join(dir, name);
  const vercel = existsSync(at('vercel.json')) ? json(at('vercel.json')) : null;
  if (vercel) {
    const build = str(vercel.buildCommand);
    const install = str(vercel.installCommand);
    if (build) found.push({ file: at('vercel.json'), command: build, kind: 'build' });
    if (install) found.push({ file: at('vercel.json'), command: install, kind: 'install' });
  }
  if (existsSync(at('netlify.toml'))) {
    const text = read(at('netlify.toml'));
    // A production context's command replaces the [build] one where the site deploys from.
    const command = tomlValue(text, 'context.production', 'command') ?? tomlValue(text, 'build', 'command');
    if (command) found.push({ file: at('netlify.toml'), command, kind: 'both' });
  }
  for (const name of ['wrangler.toml']) {
    if (!existsSync(at(name))) continue;
    const command = tomlValue(read(at(name)), 'build', 'command');
    if (command) found.push({ file: at(name), command, kind: 'both' });
  }
  const railway = existsSync(at('railway.json')) ? json(at('railway.json')) : null;
  const railwayBuild = railway && typeof railway.build === 'object' && railway.build !== null ? str((railway.build as Record<string, unknown>).buildCommand) : null;
  if (railwayBuild) found.push({ file: at('railway.json'), command: railwayBuild, kind: 'both' });
  if (existsSync(at('railway.toml'))) {
    const command = tomlValue(read(at('railway.toml')), 'build', 'buildCommand');
    if (command) found.push({ file: at('railway.toml'), command, kind: 'both' });
  }
  for (const name of ['render.yaml', 'render.yml']) {
    if (!existsSync(at(name))) continue;
    for (const m of read(at(name)).matchAll(/^\s*buildCommand:\s*(.+)$/gm)) {
      const value = m[1]!.trim();
      const command = /^[|>][-+]?\d*(?:\s*#.*)?$/.test(value) ? MULTI_LINE : value.replace(/^(["'])(.*)\1$/, '$2');
      if (command) found.push({ file: at(name), command, kind: 'both' });
    }
  }
  if (existsSync(at('.replit'))) {
    const text = read(at('.replit'));
    const command = tomlValue(text, 'deployment', 'build') ?? tomlValue(text, 'deployment', 'buildCommand');
    if (command) found.push({ file: at('.replit'), command, kind: 'both' });
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    // No folder to read.
  }
  for (const name of entries.filter((entry) => /^Dockerfile(?:\..+)?$|\.Dockerfile$/i.test(entry))) {
    const text = read(at(name));
    // A final stage that instruments what it installs has probes whatever its install runs with.
    if (finalStage(text)?.instrumented) continue;
    const commands = dockerCommands(text);
    // ENV NPM_CONFIG_IGNORE_SCRIPTS=true applies to every install after it.
    const env = commands.find((command) => !INSTALL.test(command) && IGNORE_SCRIPTS.test(command));
    const install = commands
      .filter((command) => INSTALL.test(command) && (env !== undefined || IGNORE_SCRIPTS.test(command)))
      .map((command) => (env !== undefined && !IGNORE_SCRIPTS.test(command) ? `${env} ${command}` : command));
    // The image builds through the package's build script if any RUN does, wherever else it calls a tool.
    const builds = commands.some((command) => RUNS_BUILD_SCRIPT.test(command)) ? [] : commands.filter((command) => DIRECT_BUILD.test(command));
    for (const command of install) found.push({ file: at(name), command, kind: 'install' });
    for (const command of builds) found.push({ file: at(name), command, kind: 'build' });
    if (install.length === 0 && builds.length === 0) {
      const runs = commands.find((command) => RUNS_BUILD_SCRIPT.test(command)) ?? commands.find((command) => INSTALL.test(command));
      if (runs) found.push({ file: at(name), command: runs, kind: 'both' });
    }
  }
  return found;
}

/**
 * The hosting configs in `cwd` (and in `root`, the workspace root, where it is another folder) that run
 * a build or install command, each with whether it runs the package.json step `stepIn`.
 */
export function deployPaths(cwd: string, stepIn: string, root: string | null = null): DeployPath[] {
  const dirs = [cwd, ...(root !== null && root !== cwd ? [root] : [])];
  // An `.npmrc` that turns lifecycle scripts off skips an install-time step on every install.
  const out: DeployPath[] = [];
  if (INSTALL_STEPS.has(stepIn)) {
    for (const dir of dirs) {
      const npmrc = join(dir, '.npmrc');
      if (existsSync(npmrc) && /^\s*ignore-scripts\s*=\s*true\s*$/m.test(read(npmrc))) {
        out.push({ file: rel(cwd, npmrc), command: 'ignore-scripts=true', problem: `installs run no lifecycle scripts, so \`${stepIn}\` (which runs \`probes instrument\`) never runs: remove ignore-scripts=true, or run \`npx @patchstack/connect probes instrument\` after each install` });
      }
    }
  }
  // The build script bundles the server for Node before it instruments: the bundle has no probes.
  const build = scriptsIn(cwd).build;
  if (stepIn === 'build' && typeof build === 'string') {
    const parts = build.split(' && ');
    const bundler = nodeBundlerStep(cwd);
    const bundle = parts.findIndex((part) => NODE_BUNDLE(part) || bundler(part));
    const step = parts.findIndex((part) => /probes\s+instrument\b/.test(part));
    if (bundle >= 0 && step > bundle) {
      out.push({ file: 'package.json', command: parts[bundle]!.trim(), bundled: true, problem: 'the build script bundles the server before `probes instrument` runs, so the bundle carries no probes: run `npx @patchstack/connect protect` again, which puts the step before the bundle, or move it there' });
    }
    const reinstall = reinstallAfterStep(expandScripts(build, scriptsIn(cwd)), scriptsIn(cwd));
    if (reinstall !== null) out.push({ file: 'package.json', command: build, problem: reinstallProblem(reinstall) });
  }
  // Vercel runs `vercel-build` and Heroku `heroku-postbuild` in place of the build script where they exist.
  if (BUILD_STEPS.has(stepIn)) {
    const scripts = scriptsIn(cwd);
    for (const name of ['vercel-build', 'heroku-postbuild']) {
      if (typeof scripts[name] !== 'string') continue;
      out.push({ file: 'package.json', command: `${name}: ${scripts[name] as string}`, problem: judge(`npm run ${name}`, stepIn, 'build', scripts) });
    }
  }
  for (const dir of dirs) {
    const scripts = scriptsIn(dir);
    for (const config of configsIn(dir)) {
      const problem = judge(config.command, stepIn, config.kind, scripts, !/Dockerfile/i.test(config.file));
      // Only configs that say something about this step: a build command says nothing about an install step
      // unless it installs.
      const relevant = problem !== null
        || (BUILD_STEPS.has(stepIn) && config.kind !== 'install' && (RUNS_BUILD_SCRIPT.test(config.command) || /probes\s+instrument\b/.test(expandScripts(config.command, scripts))))
        || (INSTALL_STEPS.has(stepIn) && config.kind !== 'build' && INSTALL.test(config.command));
      if (relevant) out.push({ file: rel(cwd, config.file), command: config.command, problem });
    }
  }
  return out;
}

function rel(cwd: string, file: string): string {
  return relative(cwd, file).split(sep).join('/');
}
