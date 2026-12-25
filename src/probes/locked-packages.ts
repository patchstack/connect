// The packages an advisory lookup may name: those the lockfile records as installed from the public npm
// registry, by name and exact version. Everything else stays on this machine: workspace members, local
// folders and tarballs (`file:`, `link:`, `workspace:`, `portal:`), git dependencies, tarballs from any
// other host, packages from a private registry or a private scope, and entries that record no source where
// their format records one. Where a format cannot tell where a package came from, it is left out.
//
// Each format records the source its own way:
//   package-lock.json, npm-shrinkwrap.json  `resolved`, under a `node_modules/` path (v2, v3) or nested (v1)
//   pnpm-lock.yaml                          `resolution`: `integrity` alone is the configured registry,
//                                           `tarball` names the host; `directory`, `repo`, `type` are not
//   yarn.lock v1                            `resolved`
//   yarn.lock berry                         `resolution: "<name>@npm:<version>"`, the configured registry
//   bun.lock                                the second element: "" for the configured registry, else its URL
//   bun.lockb                               binary: nothing is read from it
//
// "The configured registry" is public unless `.npmrc` (the project's, the lockfile folder's or the user's),
// `.yarnrc.yml`, `bunfig.toml` or `npm_config_registry` names another one, for every package or for the
// package's scope.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { stripTrailingCommas } from '../parsers/bun.js';
import { scanLockfile } from '../parsers/index.js';
import { parseNpmLockfile } from '../parsers/npm.js';
import { parsePackageKey } from '../parsers/pnpm.js';
import { classifyDescriptor, splitDescriptors } from '../parsers/yarn.js';

/** Hosts of the public npm registry. */
const PUBLIC_HOSTS = new Set(['registry.npmjs.org', 'registry.yarnpkg.com']);

/** The lockfiles read, in the order npm, bun, pnpm and yarn take them. */
const LOCKFILES = ['npm-shrinkwrap.json', 'package-lock.json', 'bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock'] as const;
/** Registry settings beside a lockfile or the project. */
const REGISTRY_FILES = ['.npmrc', '.yarnrc.yml', 'bunfig.toml'] as const;

/** The files and settings that decide what is sent, read but not parsed. */
export interface LockfileInputs {
  /** The folder the lockfiles are in: the project's, else the workspace root's above it. */
  dir: string;
  /** Lockfile name to its text, for each one present. */
  lockfiles: Map<string, string>;
  /** A hash of everything that decides what is sent: the lockfiles, the package.json files, the registry settings. */
  digest: string;
}

const read = (file: string): string | null => {
  try {
    return statSync(file).isFile() ? readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
};

/** The user's `.npmrc` and `.yarnrc.yml`, as npm, pnpm, bun and yarn read them. */
function userFiles(env: Record<string, string | undefined>): string[] {
  let home = '';
  try {
    home = homedir();
  } catch {
    // No home folder: no user settings.
  }
  const npmrc = env.NPM_CONFIG_USERCONFIG ?? env.npm_config_userconfig ?? (home ? join(home, '.npmrc') : '');
  return [npmrc, home ? join(home, '.yarnrc.yml') : ''].filter((file) => file !== '');
}

/**
 * The lockfiles `readLockfileInputs` would read, and the package.json beside the folder asked about, as
 * they are on disk (size and modification time), without reading them: enough to tell that a lockfile
 * changed since an advisory list was looked up for it.
 */
export function lockfileStamp(given: string): string {
  const cwd = resolve(given);
  const parts: string[] = [];
  const stamp = (file: string) => {
    try {
      const stat = statSync(file);
      parts.push(`${file}\0${stat.size}\0${stat.mtimeMs}\0${stat.ino}`);
      return true;
    } catch {
      return false;
    }
  };
  stamp(join(cwd, 'package.json'));
  let dir = cwd;
  for (let depth = 0; depth < 9; depth++) {
    let found = false;
    for (const name of LOCKFILES) if (stamp(join(dir, name))) found = true;
    if (found) break;
    const parent = dirname(dir);
    if (parent === dir || existsSync(join(dir, '.git'))) break;
    dir = parent;
  }
  return parts.join('\n');
}

/**
 * A hash of the lockfiles that apply to `cwd` (as `readLockfileInputs` finds them), and nothing else: what
 * an advisory list looked up for them holds for. Null where there is none.
 */
export function lockfileDigest(cwd: string, digests?: Map<string, string | null>): string | null {
  const dir = lockfileDir(cwd);
  if (dir === null) return null;
  // Once per lockfile folder for whoever passes `digests`: every application of a workspace reads the root's.
  if (digests?.has(dir)) return digests.get(dir)!;
  const lockfiles = lockfilesIn(dir);
  let digest: string | null = null;
  if (lockfiles.size > 0) {
    const hash = createHash('sha256');
    for (const [name, text] of [...lockfiles].sort(([a], [b]) => (a < b ? -1 : 1))) hash.update(`${name}\0${text.length}\0${text}\0`);
    digest = hash.digest('hex');
  }
  digests?.set(dir, digest);
  return digest;
}

/**
 * The folder whose lockfiles apply to `cwd`, as `readLockfileInputs` finds it, without reading them: the
 * project folder when it has one, else the nearest above it, up to a repository root. Null where none.
 */
export function lockfileDir(given: string): string | null {
  let dir = resolve(given);
  for (let depth = 0; depth < 9; depth++) {
    if (LOCKFILES.some((name) => existsSync(join(dir, name)))) return dir;
    const parent = dirname(dir);
    if (parent === dir || existsSync(join(dir, '.git'))) return null;
    dir = parent;
  }
  return null;
}

/** The lockfiles in `dir` by name, as text (`bun.lockb`, which is binary, by its hash). */
function lockfilesIn(dir: string): Map<string, string> {
  const lockfiles = new Map<string, string>();
  for (const name of LOCKFILES) {
    if (name === 'bun.lockb') {
      // Binary, and never parsed here: its hash stands for it.
      try {
        lockfiles.set(name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex'));
      } catch {
        // Not there.
      }
      continue;
    }
    const text = read(join(dir, name));
    if (text !== null) lockfiles.set(name, text);
  }
  return lockfiles;
}

/**
 * Where the lockfiles are and what they hold, without parsing them. The project folder when it has a
 * lockfile, else the nearest folder above it that does, up to a repository root (a workspace member reads
 * its root's lockfile). Null where there is none.
 */
export function readLockfileInputs(given: string, env: Record<string, string | undefined> = process.env): LockfileInputs | null {
  // Walked up from an absolute folder: `dirname('.')` is `.`, which would stop the walk at once.
  const cwd = resolve(given);
  let dir = cwd;
  let lockfiles = new Map<string, string>();
  for (let depth = 0; depth < 9; depth++) {
    lockfiles = lockfilesIn(dir);
    if (lockfiles.size > 0) break;
    const parent = dirname(dir);
    if (parent === dir || existsSync(join(dir, '.git'))) return null;
    dir = parent;
  }
  if (lockfiles.size === 0) return null;
  const hash = createHash('sha256');
  const add = (label: string, text: string | null) => hash.update(`${label}\0${text === null ? '-' : `${text.length}\0${text}`}\0`);
  for (const [name, text] of lockfiles) add(name, text);
  for (const folder of new Set([cwd, dir])) {
    add(join(folder, 'package.json'), read(join(folder, 'package.json')));
    for (const name of REGISTRY_FILES) add(join(folder, name), read(join(folder, name)));
  }
  for (const file of userFiles(env)) add(file, read(file));
  for (const [name, value] of Object.entries(env)) if (/^npm_config_(?:@[^:]+:)?registry$/i.test(name)) add(name, value ?? null);
  return { dir, lockfiles, digest: hash.digest('hex') };
}

/** Which registry each package comes from where the lockfile records only "the configured one". */
interface RegistrySettings {
  /** The default registry is not the public one. */
  privateDefault: boolean;
  /** Scopes (`@acme`) set to a registry of their own. */
  privateScopes: Set<string>;
}

const isPublicRegistry = (value: string): boolean => {
  try {
    const url = new URL(value.trim().replace(/^["']|["']$/g, ''));
    return url.protocol === 'https:' && PUBLIC_HOSTS.has(url.hostname) && url.port === '';
  } catch {
    return false;
  }
};

/** The registry settings from the `.npmrc`, `.yarnrc.yml` and `bunfig.toml` files that apply, and the environment. */
function registrySettings(folders: string[], env: Record<string, string | undefined>): RegistrySettings {
  const settings: RegistrySettings = { privateDefault: false, privateScopes: new Set() };
  const scope = (name: string, value: string) => {
    if (!isPublicRegistry(value)) settings.privateScopes.add(name.startsWith('@') ? name : `@${name}`);
  };
  const npmrc = (text: string) => {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
      const match = /^(@[^:=\s]+:)?registry\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      if (match[1]) scope(match[1].slice(0, -1), match[2]!);
      else if (!isPublicRegistry(match[2]!)) settings.privateDefault = true;
    }
  };
  const yarnrc = (text: string) => {
    let inScopes = false;
    for (const raw of text.split(/\r?\n/)) {
      if (raw.trim() === '' || raw.trim().startsWith('#')) continue;
      const indent = raw.length - raw.trimStart().length;
      const line = raw.trim();
      if (indent === 0) {
        inScopes = /^npmScopes\s*:/.test(line);
        const server = /^npmRegistryServer\s*:\s*(.*)$/.exec(line);
        if (server && !isPublicRegistry(server[1]!)) settings.privateDefault = true;
        continue;
      }
      // Any scope listed: its registry can be set by a key this reader does not follow.
      const key = /^["']?(@?[^"':\s]+)["']?\s*:/.exec(line);
      if (inScopes && indent === 2 && key) settings.privateScopes.add(key[1]!.startsWith('@') ? key[1]! : `@${key[1]}`);
    }
  };
  const bunfig = (text: string) => {
    let section = '';
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) continue;
      const header = /^\[([^\]]+)\]$/.exec(line);
      if (header) {
        section = header[1]!.trim();
        continue;
      }
      const pair = /^["']?([^"'=\s]+)["']?\s*=\s*(.*)$/.exec(line);
      if (!pair) continue;
      if (section === 'install.scopes') settings.privateScopes.add(pair[1]!.startsWith('@') ? pair[1]! : `@${pair[1]}`);
      else if (section === 'install' && pair[1] === 'registry') {
        const url = /["']([^"']+)["']/.exec(pair[2]!)?.[1] ?? '';
        if (!isPublicRegistry(url)) settings.privateDefault = true;
      }
    }
  };
  for (const folder of folders) {
    const n = read(join(folder, '.npmrc'));
    if (n !== null) npmrc(n);
    const y = read(join(folder, '.yarnrc.yml'));
    if (y !== null) yarnrc(y);
    const b = read(join(folder, 'bunfig.toml'));
    if (b !== null) bunfig(b);
  }
  for (const file of userFiles(env)) {
    const text = read(file);
    if (text === null) continue;
    if (file.endsWith('.yarnrc.yml')) yarnrc(text);
    else npmrc(text);
  }
  for (const [name, value] of Object.entries(env)) {
    const match = /^npm_config_(@[^:]+:)?registry$/i.exec(name);
    if (!match || value === undefined || value === '') continue;
    if (match[1]) scope(match[1].slice(0, -1), value);
    else if (!isPublicRegistry(value)) settings.privateDefault = true;
  }
  return settings;
}

/** Whether the configured registry for `name` is the public one. */
const configuredIsPublic = (name: string, settings: RegistrySettings): boolean => {
  if (settings.privateDefault) return false;
  const slash = name.indexOf('/');
  return !(name.startsWith('@') && slash > 0 && settings.privateScopes.has(name.slice(0, slash)));
};

/** Whether `url` is a tarball of `name` on the public registry. */
function publicTarball(url: unknown, name: string): boolean {
  if (typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || !PUBLIC_HOSTS.has(parsed.hostname) || parsed.port !== '' || parsed.username !== '' || parsed.password !== '') return false;
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return false;
  }
  return path.startsWith(`/${name}/-/`);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `name@version` keys from an npm lockfile (v1, v2, v3). */
function fromNpm(text: string, into: Set<string>): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  if (!isObject(parsed)) return;
  if (isObject(parsed.packages)) {
    for (const [path, entry] of Object.entries(parsed.packages)) {
      // A path with no `node_modules/` segment is the project, or a workspace member or local folder.
      const parts = path.split('/');
      if (!isObject(entry) || !parts.includes('node_modules') || entry.link === true) continue;
      const at = parts.lastIndexOf('node_modules');
      const fromPath = parts[at + 1]?.startsWith('@') ? parts.slice(at + 1, at + 3).join('/') : parts[at + 1];
      const name = typeof entry.name === 'string' ? entry.name : fromPath;
      if (typeof name !== 'string' || typeof entry.version !== 'string') continue;
      if (publicTarball(entry.resolved, name)) into.add(`${name}@${entry.version}`);
    }
    return;
  }
  const walk = (deps: unknown) => {
    if (!isObject(deps)) return;
    for (const [name, entry] of Object.entries(deps)) {
      if (!isObject(entry)) continue;
      if (typeof entry.version === 'string' && publicTarball(entry.resolved, name)) into.add(`${name}@${entry.version}`);
      walk(entry.dependencies);
    }
  };
  walk(parsed.dependencies);
}

/** A flow mapping (`{integrity: x, tarball: y}`) or the block under a key, as flat key-value pairs. */
function yamlFields(lines: string[], start: number, indent: number, inline: string): Map<string, string> {
  const fields = new Map<string, string>();
  const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, '$2');
  const flow = inline.trim();
  if (flow.startsWith('{')) {
    for (const part of flow.replace(/^\{|\}$/g, '').split(',')) {
      const colon = part.indexOf(':');
      if (colon > 0) fields.set(part.slice(0, colon).trim(), unquote(part.slice(colon + 1)));
    }
    return fields;
  }
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    if (line.length - line.trimStart().length <= indent) break;
    const colon = line.indexOf(':');
    if (colon > 0) fields.set(line.slice(0, colon).trim(), unquote(line.slice(colon + 1)));
  }
  return fields;
}

/** `name@version` keys from pnpm-lock.yaml: the `packages:` block's entries that resolve from the public registry. */
function fromPnpm(text: string, settings: RegistrySettings, into: Set<string>): void {
  const lines = text.split(/\r?\n/);
  let inPackages = false;
  let entryIndent: number | null = null;
  let key: { name: string; version: string } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inPackages = /^packages\s*:/.test(line);
      entryIndent = null;
      key = null;
      continue;
    }
    if (!inPackages) continue;
    const trimmed = line.trim();
    entryIndent ??= indent;
    if (indent <= entryIndent) {
      key = null;
      if (indent !== entryIndent || !trimmed.endsWith(':')) continue;
      const parsed = parsePackageKey(trimmed.slice(0, -1));
      // A key whose version is a locator (a URL, `file:`, `link:`) did not come from a registry.
      key = parsed === null || /[:/]/.test(parsed.version) ? null : parsed;
      continue;
    }
    if (key === null) continue;
    const match = /^resolution\s*:(.*)$/.exec(trimmed);
    if (!match) continue;
    const fields = yamlFields(lines, i, indent, match[1]!);
    const { name, version } = key;
    key = null;
    if (fields.has('type') || fields.has('directory') || fields.has('repo') || fields.has('commit')) continue;
    const tarball = fields.get('tarball');
    const ok = tarball !== undefined ? publicTarball(tarball, name) : fields.has('integrity') && configuredIsPublic(name, settings);
    if (ok) into.add(`${name}@${version}`);
  }
}

/** `name@version` keys from yarn.lock, classic or berry. */
function fromYarn(text: string, settings: RegistrySettings, into: Set<string>): void {
  const berry = /^__metadata\s*:/m.test(text);
  const lines = text.split(/\r?\n/);
  let names: string[] = [];
  let fields = new Map<string, string>();
  const finish = () => {
    if (names.length === 0) return;
    const version = fields.get('version');
    if (berry) {
      // `resolution: "<name>@npm:<version>"` and nothing else: no patch, workspace, git or URL source.
      const resolution = /^(@?[^@]+)@npm:([^@:#/]+)$/.exec(fields.get('resolution') ?? '');
      if (resolution && resolution[2] === version && configuredIsPublic(resolution[1]!, settings)) into.add(`${resolution[1]}@${version}`);
    } else if (version !== undefined) {
      for (const name of names) if (publicTarball(fields.get('resolved'), name)) into.add(`${name}@${version}`);
    }
    names = [];
    fields = new Map();
  };
  for (const line of lines) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (indent === 0) {
      finish();
      if (!trimmed.endsWith(':')) continue;
      names = [...new Set(splitDescriptors(trimmed.slice(0, -1)).map((spec) => classifyDescriptor(spec).name).filter((name): name is string => name !== undefined))];
      continue;
    }
    if (indent !== 2) continue;
    const pair = berry ? /^([^:\s]+):\s*(.*)$/.exec(trimmed) : /^([^\s]+)\s+(.*)$/.exec(trimmed);
    if (pair) fields.set(pair[1]!, pair[2]!.trim().replace(/^(["'])(.*)\1$/, '$2'));
  }
  finish();
}

/** `name@version` keys from bun.lock: registry entries from the public registry. */
function fromBun(text: string, settings: RegistrySettings, into: Set<string>): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripTrailingCommas(text));
  } catch {
    return;
  }
  const packages = isObject(parsed) ? parsed.packages : null;
  if (!isObject(packages)) return;
  for (const value of Object.values(packages)) {
    // A registry entry is [descriptor, registry, info, integrity]; git, file, link and workspace entries are shorter.
    if (!Array.isArray(value) || value.length !== 4 || typeof value[0] !== 'string' || typeof value[1] !== 'string') continue;
    const at = value[0].lastIndexOf('@');
    if (at <= 0) continue;
    const name = value[0].slice(0, at);
    const version = value[0].slice(at + 1);
    if (version === '' || /[:/]/.test(version)) continue;
    const ok = value[1] === '' ? configuredIsPublic(name, settings) : isPublicRegistry(value[1]);
    if (ok) into.add(`${name}@${version}`);
  }
}

/** The `name@version` keys the lockfiles record as installed from the public registry. */
export function publicRegistryKeys(cwd: string, inputs: LockfileInputs, env: Record<string, string | undefined> = process.env): Set<string> {
  const settings = registrySettings([...new Set([inputs.dir, cwd])], env);
  const keys = new Set<string>();
  for (const [name, text] of inputs.lockfiles) {
    if (name === 'package-lock.json' || name === 'npm-shrinkwrap.json') fromNpm(text, keys);
    else if (name === 'pnpm-lock.yaml') fromPnpm(text, settings, keys);
    else if (name === 'yarn.lock') fromYarn(text, settings, keys);
    else if (name === 'bun.lock') fromBun(text, settings, keys);
    // bun.lockb is binary: none of its packages can be told to be public.
  }
  return keys;
}

/**
 * The packages to look up: what the lockfile lists (with its production and development scope), kept to
 * those it records as installed from the public registry. Null where no lockfile reads.
 */
export async function publicLockedPackages(
  cwd: string,
  inputs: LockfileInputs,
  env: Record<string, string | undefined> = process.env,
): Promise<Array<{ name: string; version: string; dev?: boolean }> | null> {
  let entries: Array<{ name: string; version: string; dev?: boolean }>;
  try {
    // npm prefers a shrinkwrap over a lockfile when a project has both.
    const shrinkwrap = join(cwd, 'npm-shrinkwrap.json');
    entries = existsSync(shrinkwrap) ? await parseNpmLockfile(shrinkwrap) : (await scanLockfile(cwd)).packages;
  } catch {
    return null;
  }
  const allowed = publicRegistryKeys(cwd, inputs, env);
  return entries.filter((entry) => allowed.has(`${entry.name}@${entry.version}`));
}
