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

export interface DeployPath {
  /** The config, relative to the app's folder. */
  file: string;
  /** What it runs, for the ✓ or ✗ line. */
  command: string;
  /** Null where it runs the step; otherwise what to change. */
  problem: string | null;
}

const INSTALL_STEPS = new Set(['postinstall', 'install', 'prepare']);
const BUILD_STEPS = new Set(['build', 'prebuild', 'postbuild']);

/** A command that runs the package's own build script (and with it prebuild and postbuild). */
const RUNS_BUILD_SCRIPT = /(?:^|[\s;&|(])(?:(?:npm|bun)\s+run(?:-script)?|pnpm(?:\s+run)?|yarn(?:\s+run)?|turbo(?:\s+run)?)\s+build(?:\s|$|["';&|)])/;
/** A command that runs a build tool directly, not through the package's build script. */
const DIRECT_BUILD = /(?:^|[\s;&|(])(?:(?:npx|bunx|pnpm\s+exec|pnpm\s+dlx|yarn)\s+)?(?:(?:next|vite|nuxt|nuxi|astro|remix|react-router|svelte-kit|vinxi|ng|gatsby|parcel)\s+build|tsup|webpack|rollup|esbuild|tsc)(?=\s|$|["';&|)])/;
/** An install command, by any package manager. */
const INSTALL = /(?:^|[\s;&|(])(?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)|bun\s+(?:install|i)|yarn(?:\s+install)?(?=\s*(?:$|[;&|)"']|--)))(?=\s|$|["';&|)])/;
const IGNORE_SCRIPTS = /--ignore-scripts\b|\bNPM_CONFIG_IGNORE_SCRIPTS\s*=\s*["']?(?:true|1)\b|\bignore-scripts\s*=\s*true\b/i;

/** What a command does to a step that runs from `stepIn`: null where it runs it. */
function judge(command: string, stepIn: string, kind: 'build' | 'install' | 'both'): string | null {
  // A command that instruments itself (the step `protect` puts in wrangler's build command) needs no script.
  if (/probes\s+instrument\b/.test(command)) return null;
  if (INSTALL_STEPS.has(stepIn) && kind !== 'build' && INSTALL.test(command) && IGNORE_SCRIPTS.test(command)) {
    return `the install runs with --ignore-scripts, so \`${stepIn}\` (which runs \`probes instrument\`) never runs: drop --ignore-scripts, or run \`npx @patchstack/connect probes instrument\` after the install`;
  }
  if (BUILD_STEPS.has(stepIn) && kind !== 'install' && !RUNS_BUILD_SCRIPT.test(command) && DIRECT_BUILD.test(command)) {
    return `the build command runs the build tool directly, so the \`${stepIn}\` script (which runs \`probes instrument\`) never runs: use the package's build script (\`npm run build\`) instead`;
  }
  return null;
}

/** The value of `key` in a TOML `[section]`: a string, or the strings of an array joined by spaces. */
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
    const command = tomlValue(read(at('netlify.toml')), 'build', 'command');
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
      const command = m[1]!.trim().replace(/^(["'])(.*)\1$/, '$2');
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
  for (const dir of dirs) {
    for (const config of configsIn(dir)) {
      const problem = judge(config.command, stepIn, config.kind);
      // Only configs that say something about this step: a build command says nothing about an install step
      // unless it installs.
      const relevant = problem !== null
        || (BUILD_STEPS.has(stepIn) && config.kind !== 'install' && RUNS_BUILD_SCRIPT.test(config.command))
        || (INSTALL_STEPS.has(stepIn) && config.kind !== 'build' && INSTALL.test(config.command));
      if (relevant) out.push({ file: rel(cwd, config.file), command: config.command, problem });
    }
  }
  return out;
}

function rel(cwd: string, file: string): string {
  return relative(cwd, file).split(sep).join('/');
}
