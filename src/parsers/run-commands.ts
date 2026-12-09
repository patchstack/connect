import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Does the command that serves this app run something from devDependencies?
//
// A devDependency is "build tooling" only while the production process never runs it. Plenty of deployed
// apps break that: `"start": "vite preview"`, a Replit `run = "npm run dev"`, `node --import tsx server.ts`.
// Then the dev server IS the live server, and a server reading "dev-only" findings as out of the live app
// would hide exactly the vulnerabilities being served.
//
// It FAILS CLOSED. A command counts as production-safe only when every part of it is understood: `node`
// running a file with no dev loader, a binary a production dependency installs, a plain shell builtin, or a
// package-manager script that itself resolves that way. Anything else (an unknown binary, a wrapper this
// does not unwrap, a script that cannot be found) is answered `true`, which makes the caller withhold
// scope: losing the dev/production split costs some over-counting, reading it wrongly hides a finding.
//
// Read from the places a project names its run command: `scripts.start`, `.replit` and `Procfile`. A
// platform setting outside the repository is invisible here. The answer is `null` when there is no
// package.json, and `false` when none of those places names a command (a static build, served elsewhere).

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

/** Commands that run nothing from node_modules. */
const BUILTINS = new Set([
  'cd', 'echo', 'exit', 'true', 'false', 'sleep', 'mkdir', 'rm', 'cp', 'mv', 'export', 'test', '[', 'printf',
  'cat', 'ls', 'touch', 'chmod', 'wait',
]);
/** Wrappers whose arguments are the real command. */
const WRAPPERS = new Set(['env', 'exec', 'nohup', 'time', 'cross-env', 'cross-env-shell']);
/** `node` options whose value names a module it loads before the app. */
const NODE_LOADERS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader']);
const MAX_DEPTH = 6;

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

/** Shell-style words: quotes group, and `&&`, `||`, `;`, `|`, `&` end a command. */
function commands(line: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let quote: string | null = null;
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) out.push(words);
    words = [];
  };

  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < line.length) word += line[++i];
      else word += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; inWord = true; continue; }
    if (c === '\\' && i + 1 < line.length) { word += line[++i]; inWord = true; continue; }
    if (c === '&' || c === '|' || c === ';' || c === '\n') {
      if ((c === '&' || c === '|') && line[i + 1] === c) i++;
      endCommand();
      continue;
    }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    word += c;
    inWord = true;
  }
  endCommand();

  return out;
}

/** Package names whose binaries this project can run, by binary name. */
function binaryOwners(cwd: string, manifest: Manifest): Map<string, string> {
  const owners = new Map<string, string>();
  const groups = [manifest.devDependencies, manifest.dependencies, manifest.optionalDependencies];
  for (const group of groups) {
    for (const name of Object.keys(group ?? {})) {
      owners.set(name.includes('/') ? name.slice(name.indexOf('/') + 1) : name, name);
      const pkg = readJson(join(cwd, 'node_modules', name, 'package.json'));
      const bin = typeof pkg === 'object' && pkg !== null ? (pkg as { bin?: unknown }).bin : undefined;
      if (typeof bin === 'object' && bin !== null) for (const key of Object.keys(bin)) owners.set(key, name);
    }
  }

  return owners;
}

/** The package a module specifier or node_modules path names (`ts-node/register` → `ts-node`). */
function packageOf(specifier: string): string {
  const path = specifier.replace(/^(?:\.\/)?node_modules\//, '');
  const parts = path.split('/');
  return path.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

class Reader {
  private readonly dev: Set<string>;
  private readonly owners: Map<string, string>;

  constructor(cwd: string, private readonly manifest: Manifest) {
    const production = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]);
    this.dev = new Set(Object.keys(manifest.devDependencies ?? {}).filter((name) => !production.has(name)));
    this.owners = binaryOwners(cwd, manifest);
  }

  /** True unless every command in the line is understood and runs nothing from devDependencies. */
  unsafe(line: string, depth = 0): boolean {
    if (depth > MAX_DEPTH) return true;
    return commands(line).some((words) => this.unsafeCommand(words, depth));
  }

  private script(name: string, depth: number): boolean {
    const body = this.manifest.scripts?.[name];
    return body === undefined ? true : this.unsafe(body, depth + 1);
  }

  private binary(name: string): boolean {
    const owner = this.owners.get(name.replace(/^(?:\.\/)?node_modules\/\.bin\//, ''));
    return owner === undefined || this.dev.has(owner);
  }

  private unsafeCommand(input: string[], depth: number): boolean {
    let words = [...input];
    // Leading VAR=value assignments, and wrappers that run their arguments.
    for (;;) {
      if (words[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) { words.shift(); continue; }
      if (words[0] !== undefined && WRAPPERS.has(words[0])) {
        words.shift();
        while (words[0] !== undefined && (words[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) words.shift();
        continue;
      }
      if (words[0] === 'dotenv' || words[0] === 'dotenvx') {
        const separator = words.indexOf('--');
        if (separator < 0) return true;
        if (this.binary(words[0])) return true;
        words = words.slice(separator + 1);
        continue;
      }
      break;
    }

    const [first, second, third] = words;
    if (first === undefined) return false;
    if (BUILTINS.has(first)) return false;

    // sh -c "…" runs the quoted line.
    if ((first === 'sh' || first === 'bash') && second === '-c') return third === undefined || this.unsafe(third, depth + 1);

    if (first === 'node') return this.unsafeNode(words.slice(1));

    // Package managers: a script by name, or a binary through exec/dlx/x.
    if (first === 'npm') {
      const rest = words.slice(1).filter((w, i, all) => !(w.startsWith('--prefix') || all[i - 1] === '--prefix'));
      if (rest[0] === 'run' || rest[0] === 'run-script') return rest[1] === undefined || this.script(rest[1], depth);
      if (rest[0] === 'start' || rest[0] === 'test') return this.script(rest[0], depth);
      if (rest[0] === 'exec' || rest[0] === 'x') return rest[1] === undefined || this.unsafeCommand(rest.slice(1).filter((w) => w !== '--'), depth + 1);
      return true;
    }
    if (first === 'npx' || first === 'bunx') {
      const rest = words.slice(1).filter((w) => !w.startsWith('-'));
      return rest[0] === undefined || this.unsafeCommand(rest, depth + 1);
    }
    if (first === 'pnpm' || first === 'yarn' || first === 'bun') {
      let rest = words.slice(1);
      if (rest[0] === 'exec' || rest[0] === 'dlx' || rest[0] === 'x') return rest[1] === undefined || this.unsafeCommand(rest.slice(1), depth + 1);
      if (rest[0] === 'run') rest = rest.slice(1);
      if (rest[0] === undefined) return true;
      // A script of that name wins; otherwise the manager runs the binary (`yarn vite`, `bun run vite`), or,
      // for bun, a file (`bun server.ts`).
      if (this.manifest.scripts?.[rest[0]] !== undefined) return this.script(rest[0], depth);
      if (first === 'bun' && /\.[cm]?[jt]sx?$/.test(rest[0])) return false;
      return this.binary(rest[0]);
    }

    return this.binary(first);
  }

  private unsafeNode(args: string[]): boolean {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
      if (NODE_LOADERS.has(flag)) {
        const value = inline ?? args[++i];
        if (value === undefined) return true;
        if (!value.startsWith('.') && !value.startsWith('/') && this.dev.has(packageOf(value))) return true;
        continue;
      }
      if (arg.startsWith('-')) continue;
      // The script: a file inside a dev package is that package running.
      return /(^|\/)node_modules\//.test(arg) && this.dev.has(packageOf(arg.slice(arg.indexOf('node_modules/'))));
    }

    return false; // `node` alone, or only flags
  }
}

/** Run commands declared outside package.json. Unparseable declarations come back as `null`. */
function declaredRunCommands(cwd: string): Array<string | null> {
  const found: Array<string | null> = [];

  const replit = readText(join(cwd, '.replit'));
  if (replit !== null) {
    // `run = "npm run dev"` or `run = ["sh", "-c", "npm run start"]`, possibly across lines, top level or
    // under [deployment].
    for (const match of replit.matchAll(/^\s*run\s*=\s*(\[[\s\S]*?\]|"(?:[^"\\]|\\.)*"|'[^']*')/gm)) {
      const value = match[1]!;
      if (value.startsWith('[')) {
        const parts = [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? '');
        // An argv array: quote each part so `sh -c "…"` survives as one argument.
        found.push(parts.length === 0 ? null : parts.map((p) => `'${p.replace(/'/g, `'\\''`)}'`).join(' '));
      } else {
        found.push(value.slice(1, -1));
      }
    }
    if (/^\s*run\s*=/m.test(replit) && found.length === 0) found.push(null);
  }

  const procfile = readText(join(cwd, 'Procfile'));
  if (procfile !== null) {
    for (const match of procfile.matchAll(/^\s*web\s*:\s*(.+)$/gm)) found.push((match[1] ?? '').trim());
  }

  // Container images: every CMD and ENTRYPOINT, exec form (a JSON array) or shell form.
  for (const file of ['Dockerfile', 'Containerfile']) {
    const text = readText(join(cwd, file));
    if (text === null) continue;
    const joined = text.replace(/\\\r?\n/g, ' ');
    for (const match of joined.matchAll(/^\s*(?:CMD|ENTRYPOINT)\s+(.+)$/gim)) {
      const value = (match[1] ?? '').trim();
      found.push(value.startsWith('[') ? argv(value) : value);
    }
  }

  // Hosting configs that name a start command: Railway, Nixpacks, Render, Fly.
  const keyed: Array<[string, RegExp]> = [
    ['railway.toml', /^\s*startCommand\s*=\s*(.+)$/gm],
    ['nixpacks.toml', /^\s*cmd\s*=\s*(.+)$/gm],
    ['render.yaml', /^\s*startCommand\s*:\s*(.+)$/gm],
    ['fly.toml', /^\s*(?:app|web|cmd)\s*=\s*(.+)$/gm],
  ];
  for (const [file, pattern] of keyed) {
    const text = readText(join(cwd, file));
    if (text === null) continue;
    for (const match of text.matchAll(pattern)) found.push(scalar((match[1] ?? '').trim()));
  }
  const railway = readJson(join(cwd, 'railway.json'));
  if (typeof railway === 'object' && railway !== null) {
    const command = (railway as { deploy?: { startCommand?: unknown } }).deploy?.startCommand;
    if (command !== undefined) found.push(typeof command === 'string' ? command : null);
  }

  return found;
}

/** A JSON argv array as one shell line, or null when it is not one. */
function argv(value: string): string | null {
  try {
    const parts: unknown = JSON.parse(value);
    if (!Array.isArray(parts) || parts.length === 0 || !parts.every((p) => typeof p === 'string')) return null;
    return (parts as string[]).map((p) => `'${p.replace(/'/g, `'\\''`)}'`).join(' ');
  } catch {
    return null;
  }
}

/** A TOML or YAML scalar: a quoted string, an argv array, or bare text. */
function scalar(value: string): string | null {
  if (value.startsWith('[')) return argv(value.replace(/'/g, '"'));
  const quoted = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(value);
  if (quoted) return quoted[1] ?? quoted[2] ?? null;
  const bare = value.replace(/\s+#.*$/, '').trim();
  return bare === '' || bare === '|' || bare === '>' ? null : bare;
}

/**
 * True when the declared run command executes a devDependency or cannot be fully read, false when it was
 * read and runs only production code (or no command is declared), null when there is no package.json.
 */
export function startRunsDevTooling(cwd: string): boolean | null {
  const parsed = readJson(join(cwd, 'package.json'));
  if (typeof parsed !== 'object' || parsed === null) return null;
  const manifest = parsed as Manifest;
  const reader = new Reader(cwd, manifest);
  const declared = [...(manifest.scripts?.start !== undefined ? [manifest.scripts.start] : []), ...declaredRunCommands(cwd)];

  return declared.some((command) => command === null || reader.unsafe(command));
}

/** Names package.json lists for production, whatever a (possibly stale) lockfile says about them. */
export function productionDependencyNames(cwd: string): Set<string> {
  const parsed = readJson(join(cwd, 'package.json'));
  if (typeof parsed !== 'object' || parsed === null) return new Set();
  const manifest = parsed as Manifest;

  return new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ]);
}
