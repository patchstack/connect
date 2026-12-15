import { closeSync, constants, fstatSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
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
/** Environment a config can set for the live process that makes `node` or the shell load other code. */
const NODE_ENV_VARS = /\b(?:NODE_OPTIONS|NODE_PATH|BUN_OPTIONS|BASH_ENV)\b/;
/**
 * Binaries that start commands of their own (`concurrently "vite" "node server.js"`, a pm2 ecosystem
 * file): what they run is not read here, so they are unsafe whichever group installs them.
 */
const RUNNERS = new Set([
  'concurrently', 'npm-run-all', 'run-p', 'run-s', 'pm2', 'pm2-runtime', 'forever', 'nodemon', 'ts-node-dev',
  'start-server-and-test', 'webpack-dev-server',
]);
/**
 * Framework subcommands that serve through the dev pipeline, which loads the build config and its plugins
 * (postcss, the TypeScript compiler, bundler plugins) live, whichever group installs the framework. `''` is
 * the binary with no subcommand: bare `next` is `next dev`.
 */
const DEV_SUBCOMMANDS = new Map<string, string[]>(Object.entries({
  next: ['', 'dev'], nuxt: ['dev'], nuxi: ['dev'], astro: ['dev'], remix: ['dev'], 'react-router': ['dev'],
  'svelte-kit': ['dev'], gatsby: ['develop'], webpack: ['serve', 's', 'server'], ng: ['serve', 's'],
  'react-scripts': ['start'], 'vue-cli-service': ['serve'],
}));

/** A dev server, watcher or command runner, by binary (or package) name and its arguments. */
function devServer(words: string[]): boolean {
  const binary = words[0]!.replace(/^(?:\.\/)?node_modules\/\.bin\//, '');
  const subcommand = words[1] === undefined || words[1].startsWith('-') ? '' : words[1];
  // Every vite command but a one-off build serves through the config's plugins, `vite preview` included.
  if (binary === 'vite') return subcommand !== 'build';
  // A Map, not an object: a command named `toString` or `__proto__` must not reach Object.prototype.
  return RUNNERS.has(binary) || (DEV_SUBCOMMANDS.get(binary)?.includes(subcommand) ?? false);
}

/** Larger than any real config or manifest; a bigger file is not read. */
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * A file's text: `undefined` when there is no such file, `null` when there is one but it is not read (not a
 * regular file, larger than MAX_FILE_BYTES, or failing to open). A committed `Procfile -> /dev/zero` or a
 * FIFO must neither hang the scan nor read as absent, because for a run-command config absence means safe.
 */
export function readText(path: string): string | null | undefined {
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : null;
  }
  if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return null;
  let fd: number | undefined;
  try {
    // Non-blocking, and checked again once open, so a path swapped for a FIFO in between cannot block.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_FILE_BYTES) return null;
    const text = readFileSync(fd, 'utf8');
    return text.length > MAX_FILE_BYTES ? null : text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Parsed JSON, or null when the file is absent, unreadable or not JSON. */
function readJson(path: string): unknown {
  const text = readText(path);
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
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

interface BinaryOwners {
  /** Every package whose installed package.json declares the binary. */
  claimed: Map<string, Set<string>>;
  /** Every package whose name, scope stripped, is the binary's: the fallback when nothing installed claims it. */
  guessed: Map<string, Set<string>>;
  /** Packages whose installed package.json exists but cannot be read: their binaries are unknown. */
  unreadable: Set<string>;
}

/**
 * The packages that can install each binary name. Every owner is kept, not the last group read: with
 * `@remix-run/serve` in dependencies and `serve` in devDependencies, `serve` must still resolve to the dev
 * package.
 */
function binaryOwners(cwd: string, manifest: Manifest): BinaryOwners {
  const owners: BinaryOwners = { claimed: new Map(), guessed: new Map(), unreadable: new Set() };
  const add = (map: Map<string, Set<string>>, binary: string, name: string) => {
    const set = map.get(binary);
    if (set === undefined) map.set(binary, new Set([name]));
    else set.add(name);
  };
  const groups = [manifest.devDependencies, manifest.dependencies, manifest.optionalDependencies];
  for (const group of groups) {
    for (const name of Object.keys(group ?? {})) {
      const unscoped = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name;
      add(owners.guessed, unscoped, name);
      const text = readText(join(cwd, 'node_modules', name, 'package.json'));
      if (text === undefined) continue;
      let pkg: unknown = null;
      try {
        if (text !== null) pkg = JSON.parse(text);
      } catch { /* unreadable below */ }
      if (typeof pkg !== 'object' || pkg === null) {
        owners.unreadable.add(name);
        continue;
      }
      const bin = (pkg as { bin?: unknown }).bin;
      if (typeof bin === 'string') add(owners.claimed, unscoped, name);
      else if (typeof bin === 'object' && bin !== null) for (const key of Object.keys(bin)) add(owners.claimed, key, name);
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
  private readonly owners: BinaryOwners;
  /** Each script's answer, once known: a script fanned out to many times is still read once. */
  private readonly scripts = new Map<string, boolean>();
  /** Scripts being read now; meeting one again is a cycle. */
  private readonly reading = new Set<string>();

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
    // After `cd` elsewhere, a script name or a binary resolves against another package.json and
    // node_modules than the ones read here. Only `node` running a file, and builtins, still read the same.
    let moved = false;
    return commands(line).some((words) => {
      const head = words.find((word) => !ASSIGNMENT.test(word));
      if (moved && head !== undefined && head !== 'node' && !BUILTINS.has(head)) return true;
      if (words[0] === 'cd' && !['.', './'].includes(words[1] ?? '')) moved = true;
      return this.unsafeCommand(words, depth);
    });
  }

  /** The script body package.json declares under this name, only as an own property. */
  scriptBody(name: string): unknown {
    const scripts = this.manifest.scripts;
    return typeof scripts === 'object' && scripts !== null && Object.hasOwn(scripts, name) ? scripts[name] : undefined;
  }

  script(name: string, depth: number): boolean {
    // A script's answer does not depend on where it is run from, and any `true` makes the whole answer
    // `true`, so one read per script is exact. A script already being read is a cycle: unsafe.
    const known = this.scripts.get(name);
    if (known !== undefined) return known;
    if (this.reading.has(name)) return true;
    this.reading.add(name);
    let result: boolean;
    try {
      const body = this.scriptBody(name);
      result = typeof body !== 'string' || body.trim() === '' || [`pre${name}`, name, `post${name}`].some((part) => {
        const command = this.scriptBody(part);
        return command !== undefined && (typeof command !== 'string' || this.unsafe(command, depth + 1));
      });
    } finally {
      this.reading.delete(name);
    }
    this.scripts.set(name, result);
    return result;
  }

  private binary(name: string): boolean {
    // A dev package whose installed manifest cannot be read could install any binary.
    if ([...this.owners.unreadable].some((owner) => this.dev.has(owner))) return true;
    const binary = name.replace(/^(?:\.\/)?node_modules\/\.bin\//, '');
    const owners = this.owners.claimed.get(binary) ?? this.owners.guessed.get(binary);
    return owners === undefined || [...owners].some((owner) => this.dev.has(owner));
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
      // Flags before `--` are npm's own, and `-w`/`--workspace` runs another package's script of that name.
      const separator = rest.indexOf('--');
      const own = separator === -1 ? rest : rest.slice(0, separator);
      if (own.slice(1).some((word) => word.startsWith('-') && !['--silent', '-s', '--if-present'].includes(word))) return true;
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
      if (this.scriptBody(rest[0]) !== undefined) return this.script(rest[0], depth);
      if (first === 'bun' && /\.[cm]?[jt]sx?$/.test(rest[0])) return false;
      return devServer(rest) || this.binary(rest[0]);
    }

    return devServer(words) || this.binary(first);
  }

  private unsafeNode(args: string[]): boolean {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      // `node $FLAGS server.js`: an expansion can be any option, a loader included.
      if (arg.includes('$')) return true;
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
      if (at === -1) return false;
      const name = packageOf(script.slice(at));
      return !this.production.has(name) || devServer([name, ...args.slice(i + 1)]);
    }

    return false; // `node` alone, or only flags
  }
}

/** Run commands declared outside package.json. Unparseable declarations come back as `null`. */
function declaredRunCommands(cwd: string): Array<string | null> {
  const found: Array<string | null> = [];
  // Pushed one by one: spreading the list a 1 MiB config can yield into push() overflows the call stack.
  const add = (values: Iterable<string | null>) => {
    for (const value of values) found.push(value);
  };
  // A config that exists but is not read (a special file, oversized) is unread, not absent: null.
  const config = (path: string): string | null => {
    const text = readText(path);
    if (text === null) found.push(null);
    return text ?? null;
  };

  const replit = config(join(cwd, '.replit'));
  if (replit !== null) {
    // `run = "npm run dev"` or `run = ["sh", "-c", "npm run start"]`, possibly across lines, top level or
    // under [deployment].
    const before = found.length;
    for (const value of replitRunValues(replit)) {
      if (value.startsWith('[')) {
        const parts = [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? '');
        // An argv array: quote each part so `sh -c "…"` survives as one argument.
        found.push(parts.length === 0 ? null : parts.map((p) => `'${p.replace(/'/g, `'\\''`)}'`).join(' '));
      } else {
        found.push(value.slice(1, -1));
      }
    }
    if (/^[ \t]*run\s*=/m.test(replit) && found.length === before) found.push(null);
    if (NODE_ENV_VARS.test(replit)) found.push(null);
  }

  // npm hands `node-options` to every script it runs, as NODE_OPTIONS.
  const npmrc = config(join(cwd, '.npmrc'));
  if (npmrc !== null && /^[ \t]*node[-_]options\s*=/im.test(npmrc)) found.push(null);

  const procfile = config(join(cwd, 'Procfile'));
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
    const text = config(file);
    if (text === null) continue;
    const lines = dockerLines(text);
    if (lines === null) {
      found.push(null);
      continue;
    }
    for (const line of lines) {
      if (/^\s*ENV\s(?:.*\s)?(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|BUN_OPTIONS)(?:[=\s])/i.test(line)) found.push(null);
      const match = /^\s*(?:CMD|ENTRYPOINT)\s([\s\S]*)$/i.exec(line);
      if (!match) continue;
      const value = match[1]!.trim();
      if (value === '') continue;
      found.push(value.startsWith('[') ? argv(value) : value);
    }
  }

  // Compose files override an image's command.
  for (const name of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
    const text = config(join(cwd, name));
    if (text !== null) add([...yamlKeyed(text, ['command', 'entrypoint']), ...nodeOptionsIn(text)]);
  }

  // Hosting configs that name a start command: Railway, Nixpacks, Render, Fly. A line that mentions a start
  // key but cannot be read exactly counts as unreadable, so syntax this does not model fails closed rather
  // than being skipped.
  const railwayToml = config(join(cwd, 'railway.toml'));
  if (railwayToml !== null) add([...tomlKeyed(railwayToml, (path) => path.at(-1) === 'startCommand', /startCommand/), ...nodeOptionsIn(railwayToml)]);
  const nixpacksToml = config(join(cwd, 'nixpacks.toml'));
  if (nixpacksToml !== null) add([...tomlKeyed(nixpacksToml, (path) => path.at(-1) === 'cmd', /\bcmd\b/), ...nodeOptionsIn(nixpacksToml)]);
  const flyToml = config(join(cwd, 'fly.toml'));
  if (flyToml !== null) {
    add([...tomlKeyed(
      flyToml,
      // Every process group, whatever it is called, and an explicit `cmd`/`entrypoint`. Not `app`: the app's name.
      (path) => (path[0] === 'processes' && path.length === 2) || ['cmd', 'entrypoint'].includes(path.at(-1)!),
      /\bprocesses\b|\bcmd\b|\bentrypoint\b/,
    ), ...nodeOptionsIn(flyToml)]);
  }
  for (const name of ['render.yaml', 'render.yml']) {
    const text = config(join(cwd, name));
    if (text !== null) add([...yamlKeyed(text, ['startCommand', 'dockerCommand']), ...nodeOptionsIn(text)]);
  }
  for (const [name, key] of [['railway.json', 'startCommand'], ['nixpacks.json', 'cmd']] as const) {
    const text = config(join(cwd, name));
    if (text === null) continue;
    add(nodeOptionsIn(text));
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      found.push(null); // comments, trailing commas: unread is not safe
      continue;
    }
    // Every occurrence, so `environments.production.deploy.startCommand` is read alongside `deploy`.
    add(jsonValuesOf(parsed, key).map((v) => (typeof v === 'string' && v.trim() !== '' ? v : null)));
  }

  return found;
}

/**
 * The raw values of `.replit`'s `run = …` keys: a quoted string or a `[…]` array, as written. Scanned by
 * hand rather than with one regex: a lazy `[\s\S]*?\]` rescans the rest of the file from every unclosed
 * `run = [`, which is quadratic in a crafted file.
 */
function replitRunValues(text: string): string[] {
  const out: string[] = [];
  const key = /^[ \t]*run\s*=\s*/gm;
  const double = /"(?:[^"\\]|\\.)*"/y;
  let noClosingBracket = false;
  let noClosingQuote = false;
  for (let match = key.exec(text); match !== null; match = key.exec(text)) {
    const at = key.lastIndex;
    let end = -1;
    if (text[at] === '[' && !noClosingBracket) {
      const close = text.indexOf(']', at);
      if (close === -1) noClosingBracket = true;
      else end = close + 1;
    } else if (text[at] === "'" && !noClosingQuote) {
      const close = text.indexOf("'", at + 1);
      if (close === -1) noClosingQuote = true;
      else end = close + 1;
    } else if (text[at] === '"') {
      double.lastIndex = at;
      if (double.test(text)) end = double.lastIndex;
    }
    if (end === -1) {
      // As a global regex would: try again from the next character, which may start another line's key.
      key.lastIndex = match.index + 1;
      continue;
    }
    out.push(text.slice(at, end));
    key.lastIndex = end;
  }
  return out;
}

/** An unreadable entry when a config sets the live process's node options (an `[env]`, `environment:`, `envVars`). */
function nodeOptionsIn(text: string): Array<null> {
  return NODE_ENV_VARS.test(text) ? [null] : [];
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

/** Every value under `key`, at any depth. Walked with a stack: thousands of nested arrays must not overflow. */
function jsonValuesOf(root: unknown, key: string): unknown[] {
  const out: unknown[] = [];
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
    } else if (typeof node === 'object' && node !== null) {
      const entries = Object.entries(node);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [k, v] = entries[i]!;
        stack.push(v);
        if (k === key) out.push(v);
      }
    }
  }
  return out;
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
    // One class for the name, trimmed after: `\s*([^\]]+?)\s*` lets both sides claim the same spaces,
    // which backtracks quadratically on `[a` followed by a long run of spaces.
    const header = /^\[\[?([^\]]+)\]\]?\s*(#.*)?$/.exec(line);
    if (header) {
      section = header[1]!.trim().split('.').map(unquoteKey);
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
  const bare = withoutComment(value).trim();
  return bare === '' || /^[|>]/.test(bare) ? null : bare;
}

/**
 * `value` up to a `#` that follows whitespace, as `value.replace(/\s+#.*$/, '')` would cut it, without that
 * regex retrying its `\s+` from every space of a long run.
 */
function withoutComment(value: string): string {
  // `.*$` cannot cross a line terminator, so only a `#` after the last one can start the comment.
  const lastBreak = Math.max(...['\n', '\r', '\u2028', '\u2029'].map((c) => value.lastIndexOf(c)));
  for (let at = value.indexOf('#', lastBreak + 1); at > 0; at = value.indexOf('#', at + 1)) {
    if (/\s/.test(value[at - 1]!)) return value.slice(0, at);
  }
  return value;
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
  if (['prestart', 'start', 'poststart'].some((name) => reader.scriptBody(name) !== undefined) && reader.script('start', 0)) return true;
  return declaredRunCommands(cwd).some((command) => command === null || command.trim() === '' || reader.unsafe(command));
}

/**
 * Names package.json lists for production, whatever a (possibly stale) lockfile says about them. Peers
 * can be left out: a lockfile records an importer's peer only when the package manager installed it.
 */
export function productionDependencyNames(cwd: string, { peers = true }: { peers?: boolean } = {}): Set<string> {
  const parsed = readJson(join(cwd, 'package.json'));
  if (typeof parsed !== 'object' || parsed === null) return new Set();
  const manifest = parsed as Manifest;

  return new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...(peers ? Object.keys(manifest.peerDependencies ?? {}) : []),
  ]);
}
