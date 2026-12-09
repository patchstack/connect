import { readFileSync, readdirSync } from 'node:fs';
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
const SAFE_NODE_FLAGS = new Set(['--enable-source-maps', '--no-warnings', '--experimental-strip-types', '--no-experimental-strip-types']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const EXECUTION_ENV = /^(?:NODE_OPTIONS|NODE_PATH|PATH|ENV|BASH_ENV|npm_config_.+|BUN_OPTIONS)=./i;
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
  private readonly production: Set<string>;
  private readonly owners: Map<string, string>;

  constructor(cwd: string, private readonly manifest: Manifest) {
    this.production = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]);
    this.dev = new Set(Object.keys(manifest.devDependencies ?? {}).filter((name) => !this.production.has(name)));
    this.owners = binaryOwners(cwd, manifest);
  }

  /** True unless every command in the line is understood and runs nothing from devDependencies. */
  unsafe(line: string, depth = 0): boolean {
    if (depth > MAX_DEPTH || /\$\(|`/.test(line)) return true;
    return commands(line).some((words) => this.unsafeCommand(words, depth));
  }

  script(name: string, depth: number): boolean {
    const scripts = this.manifest.scripts;
    const body = scripts?.[name];
    if (typeof body !== 'string' || body.trim() === '') return true;
    return [`pre${name}`, name, `post${name}`].some((part) => {
      const command = scripts?.[part];
      return command !== undefined && (typeof command !== 'string' || this.unsafe(command, depth + 1));
    });
  }

  private binary(name: string): boolean {
    const owner = this.owners.get(name.replace(/^(?:\.\/)?node_modules\/\.bin\//, ''));
    return owner === undefined || this.dev.has(owner);
  }

  private unsafeCommand(input: string[], depth: number): boolean {
    if (depth > MAX_DEPTH) return true;
    const words = [...input];
    // Leading VAR=value assignments, and wrappers that run their arguments.
    for (;;) {
      if (words[0] !== undefined && ASSIGNMENT.test(words[0])) {
        if (EXECUTION_ENV.test(words[0])) return true;
        words.shift();
        continue;
      }
      if (words[0] !== undefined && WRAPPERS.has(words[0])) {
        if (words[0].startsWith('cross-env') && this.binary(words[0])) return true;
        words.shift();
        if (words[0] === '--') words.shift();
        else if (words[0]?.startsWith('-')) return true;
        continue;
      }
      break;
    }

    const [first, second, third] = words;
    if (first === undefined) return false;
    if (first === 'export') return words.slice(1).some((word) => EXECUTION_ENV.test(word));
    if (BUILTINS.has(first)) return false;

    // sh -c "…" runs the quoted line.
    if ((first === 'sh' || first === 'bash') && second === '-c') return third === undefined || this.unsafe(third, depth + 1);

    if (first === 'node') return this.unsafeNode(words.slice(1));
    if (first === 'dotenv' || first === 'dotenvx') return true;

    // Package managers: a script by name, or a binary through exec/dlx/x.
    if (first === 'npm') {
      const rest = words.slice(1);
      if (rest[0] === '--prefix' || rest[0]?.startsWith('--prefix=')) {
        const directory = rest[0] === '--prefix' ? (rest.splice(0, 2)[1]) : rest.shift()!.slice('--prefix='.length);
        if (directory !== '.' && directory !== './') return true;
      }
      if (rest.some((word) => word === '--prefix' || word.startsWith('--prefix='))) return true;
      if (rest[0] === 'run' || rest[0] === 'run-script') return rest[1] === undefined || this.script(rest[1], depth);
      if (rest[0] === 'start' || rest[0] === 'test') return this.script(rest[0], depth);
      if (rest[0] === 'exec' || rest[0] === 'x') return rest[1] === undefined || this.unsafeCommand(rest.slice(1).filter((w) => w !== '--'), depth + 1);
      return true;
    }
    if (first === 'npx' || first === 'bunx') {
      const rest = words.slice(1);
      while (rest[0] === '--yes' || rest[0] === '-y' || rest[0] === '--no-install' || rest[0] === '--') rest.shift();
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
        if (value.startsWith('node:')) continue;
        const dependencyPath = value.replaceAll('\\', '/');
        const at = dependencyPath.lastIndexOf('node_modules/');
        if (at === -1 && (dependencyPath.startsWith('.') || dependencyPath.startsWith('/') || dependencyPath.includes(':'))) return true;
        const specifier = at === -1 ? dependencyPath : dependencyPath.slice(at);
        const name = packageOf(specifier);
        if (this.dev.has(name) || !this.production.has(name)) return true;
        continue;
      }
      if (arg.startsWith('-')) {
        if (!SAFE_NODE_FLAGS.has(flag) && !/^--max-old-space-size=\d+$/.test(arg)) return true;
        continue;
      }
      // The script: a file inside a dev package is that package running.
      const script = arg.replaceAll('\\', '/');
      const at = script.lastIndexOf('node_modules/');
      return at !== -1 && !this.production.has(packageOf(script.slice(at)));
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
    // Every process type runs in production, not only `web`.
    for (const line of procfile.split(/\r?\n/)) {
      if (/^\s*(#|$)/.test(line)) continue;
      const match = /^\s*[\w.-]+\s*:\s*(.*)$/.exec(line);
      found.push(match ? match[1]!.trim() || null : null);
    }
  }

  // Container images: every CMD and ENTRYPOINT of every Dockerfile at the root or under docker/.
  for (const file of dockerfiles(cwd)) {
    const text = readText(file);
    if (text === null) continue;
    const lines = dockerLines(text);
    if (lines === null) {
      found.push(null);
      continue;
    }
    for (const line of lines) {
      if (/^\s*ENV\s+(?:.*\s)?(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|BUN_OPTIONS)(?:[=\s])/i.test(line)) found.push(null);
      const match = /^\s*(?:CMD|ENTRYPOINT)\s+(.+)$/i.exec(line);
      if (!match) continue;
      const value = match[1]!.trim();
      found.push(value.startsWith('[') ? argv(value) : value);
    }
  }

  // Compose files override an image's command.
  for (const name of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
    const text = readText(join(cwd, name));
    if (text !== null) found.push(...yamlKeyed(text, ['command', 'entrypoint']));
  }

  // Hosting configs that name a start command: Railway, Nixpacks, Render, Fly. A line that mentions a start
  // key but cannot be read exactly counts as unreadable, so syntax this does not model fails closed rather
  // than being skipped.
  const railwayToml = readText(join(cwd, 'railway.toml'));
  if (railwayToml !== null) found.push(...tomlKeyed(railwayToml, (path) => path.at(-1) === 'startCommand', /startCommand/));
  const nixpacksToml = readText(join(cwd, 'nixpacks.toml'));
  if (nixpacksToml !== null) found.push(...tomlKeyed(nixpacksToml, (path) => path.at(-1) === 'cmd', /\bcmd\b/));
  const flyToml = readText(join(cwd, 'fly.toml'));
  if (flyToml !== null) {
    found.push(...tomlKeyed(
      flyToml,
      // Every process group, whatever it is called, and an explicit `cmd`/`entrypoint`. Not `app`: the app's name.
      (path) => (path[0] === 'processes' && path.length === 2) || ['cmd', 'entrypoint'].includes(path.at(-1)!),
      /\bprocesses\b|\bcmd\b|\bentrypoint\b/,
    ));
  }
  for (const name of ['render.yaml', 'render.yml']) {
    const text = readText(join(cwd, name));
    if (text !== null) found.push(...yamlKeyed(text, ['startCommand', 'dockerCommand']));
  }
  for (const [name, key] of [['railway.json', 'startCommand'], ['nixpacks.json', 'cmd']] as const) {
    const text = readText(join(cwd, name));
    if (text === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      found.push(null); // comments, trailing commas: unread is not safe
      continue;
    }
    // Every occurrence, so `environments.production.deploy.startCommand` is read alongside `deploy`.
    found.push(...jsonValuesOf(parsed, key).map((v) => (typeof v === 'string' && v.trim() !== '' ? v : null)));
  }

  return found;
}

function dockerfiles(cwd: string): string[] {
  const out: string[] = [];
  for (const dir of [cwd, join(cwd, 'docker'), join(cwd, '.docker')]) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (/^(dockerfile|containerfile)([.-].+)?$/i.test(name) || /\.(dockerfile|containerfile)$/i.test(name)) out.push(join(dir, name));
    }
  }
  return out;
}

/**
 * A Dockerfile's logical lines: continuations joined, with blank and comment lines inside a continuation
 * skipped as Docker skips them. Null for a non-default escape character, which this does not model.
 */
function dockerLines(text: string): string[] | null {
  if (/^\s*#\s*escape\s*=/im.test(text.split(/\r?\n/).slice(0, 5).join('\n'))) return null;
  const out: string[] = [];
  let current: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    if (current !== null && /^\s*(#.*)?$/.test(raw)) continue;
    const continues = /\\\s*$/.test(raw);
    const body = continues ? raw.replace(/\\\s*$/, '') : raw;
    current = current === null ? body : `${current} ${body.trim()}`;
    if (!continues) {
      out.push(current);
      current = null;
    }
  }
  if (current !== null) out.push(current);
  return out;
}

function jsonValuesOf(node: unknown, key: string): unknown[] {
  if (Array.isArray(node)) return node.flatMap((n) => jsonValuesOf(n, key));
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => (k === key ? [v] : []).concat(jsonValuesOf(v, key)));
}

const unquoteKey = (k: string): string => k.trim().replace(/^"(.*)"$|^'(.*)'$/, '$1$2');

/**
 * Values of the TOML keys `wanted` selects, by full dotted path with sections included. A line mentioning
 * `mention` that is not such a key with a readable value comes back as null.
 */
function tomlKeyed(text: string, wanted: (path: string[]) => boolean, mention: RegExp): Array<string | null> {
  const out: Array<string | null> = [];
  let section: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, '');
    if (line === '' || line.startsWith('#')) continue;
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header) {
      section = header[1]!.split('.').map(unquoteKey);
      continue;
    }
    const kv = /^((?:"[^"]*"|'[^']*'|[\w-]+)(?:\s*\.\s*(?:"[^"]*"|'[^']*'|[\w-]+))*)\s*=\s*(.*)$/.exec(line);
    if (!kv) {
      if (mention.test(line)) out.push(null); // e.g. the rest of a multi-line value
      continue;
    }
    const path = [...section, ...kv[1]!.split(/\s*\.\s*/).map(unquoteKey)];
    const value = kv[2]!.trim();
    if (wanted(path)) out.push(scalar(value));
    else if (value.startsWith('{') && mention.test(value)) out.push(null); // an inline table holding the key
  }
  return out;
}

/** Values of the YAML keys named, anywhere; a mention this cannot read exactly comes back as null. */
function yamlKeyed(text: string, keys: string[]): Array<string | null> {
  const out: Array<string | null> = [];
  const names = keys.join('|');
  const mention = new RegExp(`\\b(${names})\\b`);
  const exact = new RegExp(`^\\s*(?:-\\s+)?["']?(?:${names})["']?\\s*:\\s*(.*)$`);
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line) || !mention.test(line)) continue;
    const match = exact.exec(line);
    out.push(match ? scalar(match[1]!.trim()) : null); // a flow map, or anything else unmodelled
  }
  return out;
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

/**
 * A TOML or YAML scalar: a quoted string, an argv array, or bare text. Null for anything not read
 * exactly: multi-line strings, block scalars, an empty value (a block list follows), text after the quote.
 */
function scalar(value: string): string | null {
  if (value.startsWith('"""') || value.startsWith("'''")) return null;
  if (value.startsWith('[')) return argv(value.replace(/'/g, '"'));
  const double = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(value);
  const single = /^'((?:[^']|'')*)'\s*(#.*)?$/.exec(value);
  if (double || single) {
    const text = double ? double[1]! : single![1]!.replace(/''/g, "'");
    return text.trim() === '' ? null : text;
  }
  if (/^["'{]/.test(value)) return null;
  const bare = value.replace(/\s+#.*$/, '').trim();
  return bare === '' || /^[|>]/.test(bare) ? null : bare;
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
  if (['prestart', 'start', 'poststart'].some((name) => manifest.scripts?.[name] !== undefined) && reader.script('start', 0)) return true;
  return declaredRunCommands(cwd).some((command) => command === null || command.trim() === '' || reader.unsafe(command));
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
