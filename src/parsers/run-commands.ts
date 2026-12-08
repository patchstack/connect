import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Does the command that serves this app run something from devDependencies?
//
// A devDependency is "build tooling" only while the production process never runs it. Plenty of deployed
// apps break that: `"start": "vite preview"`, a Replit `run = "npm run dev"`, a Procfile running `tsx`.
// Then the dev server IS the live server, and a server reading "dev-only" findings as out of the live app
// would hide exactly the vulnerabilities being served. This reports that case so the reader can decline.
//
// Read from the places a project names its run command: `scripts.start`, `.replit` and `Procfile`.
// `npm run x` and its pnpm, yarn and bun spellings are followed into the named script. A platform setting
// outside the repository is invisible here, which is why a reader acts only on `false`; the answer is
// `null` when there is no package.json to read.

const SEPARATORS = /\s*(?:&&|\|\||;|\||&)\s*/;
const RUNNERS = new Set(['npx', 'bunx', 'cross-env', 'dotenv', 'env', 'exec', 'nohup', 'time']);

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Run commands declared outside package.json. */
function declaredRunCommands(cwd: string): string[] {
  const commands: string[] = [];

  const replit = readText(join(cwd, '.replit'));
  if (replit !== null) {
    // `run = "npm run dev"` or `run = ["sh", "-c", "npm run start"]`, top level or under [deployment].
    for (const match of replit.matchAll(/^\s*run\s*=\s*(.+)$/gm)) {
      const value = (match[1] ?? '').trim();
      const strings = [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
      commands.push(value.startsWith('[') ? strings.join(' ') : (strings[0] ?? value));
    }
  }

  const procfile = readText(join(cwd, 'Procfile'));
  if (procfile !== null) {
    for (const match of procfile.matchAll(/^\s*web\s*:\s*(.+)$/gm)) commands.push((match[1] ?? '').trim());
  }

  return commands;
}

/** The executable names each devDependency (and not also a dependency) installs. */
function devBinaries(cwd: string, manifest: Manifest): Set<string> {
  const production = new Set(Object.keys(manifest.dependencies ?? {}));
  const binaries = new Set<string>();

  for (const name of Object.keys(manifest.devDependencies ?? {})) {
    if (production.has(name)) continue;
    // The usual case, and the only guess without node_modules.
    binaries.add(name.includes('/') ? name.slice(name.indexOf('/') + 1) : name);

    const pkg = readJson(join(cwd, 'node_modules', name, 'package.json'));
    const bin = typeof pkg === 'object' && pkg !== null ? (pkg as { bin?: unknown }).bin : undefined;
    if (typeof bin === 'object' && bin !== null) for (const key of Object.keys(bin)) binaries.add(key);
  }

  return binaries;
}

/** The script a package-manager invocation runs, if the tokens are one. */
function scriptName(tokens: string[], scripts: Record<string, string>): string | null {
  const [tool, first, second] = tokens;
  if (tool === 'npm' || tool === 'bun') {
    if (first === 'run' || first === 'run-script') return second ?? null;
    if (tool === 'npm' && (first === 'start' || first === 'test')) return first;
    return null;
  }
  if (tool === 'pnpm' || tool === 'yarn') {
    if (first === 'run') return second ?? null;
    return first !== undefined && first in scripts ? first : null;
  }

  return null;
}

function runsDevBinary(command: string, scripts: Record<string, string>, binaries: Set<string>, depth: number): boolean {
  if (depth > 4) return false;

  for (const segment of command.split(SEPARATORS)) {
    const tokens = segment.trim().split(/\s+/).filter((t) => t !== '' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
    while (tokens[0] !== undefined && (RUNNERS.has(tokens[0]) || tokens[0].startsWith('-'))) tokens.shift();
    if ((tokens[0] === 'pnpm' || tokens[0] === 'yarn') && tokens[1] === 'exec') tokens.splice(0, 2);
    const binary = tokens[0];
    if (binary === undefined) continue;

    const script = scriptName(tokens, scripts);
    if (script !== null) {
      const body = scripts[script];
      if (body !== undefined && runsDevBinary(body, scripts, binaries, depth + 1)) return true;
      continue;
    }

    if (binaries.has(binary.replace(/^(?:\.\/)?node_modules\/\.bin\//, ''))) return true;
  }

  return false;
}

/**
 * True when the declared run command executes a devDependency, false when it was read and does not, null
 * when there is no package.json to read.
 */
export function startRunsDevTooling(cwd: string): boolean | null {
  const parsed = readJson(join(cwd, 'package.json'));
  if (typeof parsed !== 'object' || parsed === null) return null;
  const manifest = parsed as Manifest;
  const scripts = manifest.scripts ?? {};
  const binaries = devBinaries(cwd, manifest);
  const commands = [...(scripts.start !== undefined ? [scripts.start] : []), ...declaredRunCommands(cwd)];

  return commands.some((command) => runsDevBinary(command, scripts, binaries, 0));
}
