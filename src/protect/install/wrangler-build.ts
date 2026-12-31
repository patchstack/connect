// Dormant probes in a Cloudflare Worker deployed with `wrangler deploy`.
//
// wrangler bundles whatever is in node_modules on every deploy, and a Worker has no load-time hooks: a
// deploy from a folder whose node_modules were never instrumented ships no probes. wrangler runs its own
// build command (the top-level `[build] command` in wrangler.toml, `build.command` in wrangler.json/jsonc)
// before it bundles, on every deploy; `protect` puts `probes instrument` at the front of it.
//
// Edits are small and textual, so comments and layout stay. A JSON config is parsed again after the edit
// and written only where everything but the build command is as it was; a config this cannot edit that
// way is left alone, with the step to add by hand.

import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { log, read } from './util.js';
import { writeProjectFileSync } from '../../safe-file.js';

/** A config that is a link to a file elsewhere: an edit through it would change that file, outside the project. */
const linked = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Cloudflare's own CLI, and its Vite plugin, read this file and no wrangler config. */
export const CF_CONFIG = 'cloudflare.config.ts';
const CONFIGS = ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'];
const STEP = /npx --offline @patchstack\/connect probes instrument --include "[^"]*" --best-effort/;
const TOML_HEADER = /^\s*\[\s*build\s*\]\s*(?:#.*)?$/;
const TOML_TABLE = /^\s*\[/;

/** The instrument step put in front of wrangler's build command. */
export function wranglerInstrumentStep(include: string): string {
  return `npx --offline @patchstack/connect probes instrument --include "${include}" --best-effort`;
}

/** The app's wrangler config, if it has one. */
export function wranglerConfig(cwd: string): string | null {
  return CONFIGS.find((name) => existsSync(join(cwd, name))) ?? null;
}

/**
 * A config as a value: JSON as it is, JSONC with comments and trailing commas outside strings left out.
 * Null where it does not parse.
 */
function parseConfig(text: string, jsonc = true): Record<string, unknown> | null {
  if (!jsonc) return asObject(() => JSON.parse(text) as unknown);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const end = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(i));
      if (!end) return null;
      out += end[0];
      i += end[0].length - 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) return null;
      i = close + 1;
    } else if (c === ',' && /^,\s*[}\]]/.test(text.slice(i).replace(/^,(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*/, ','))) {
      // A trailing comma: left out.
    } else out += c;
  }
  return asObject(() => JSON.parse(out) as unknown);
}

function asObject(parse: () => unknown): Record<string, unknown> | null {
  try {
    const value = parse();
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const topBuild = (config: Record<string, unknown> | null): Record<string, unknown> | null => {
  const build = config?.build;
  return build !== null && typeof build === 'object' && !Array.isArray(build) ? (build as Record<string, unknown>) : null;
};

/** The top-level `[build]` table's command line: its value where it is a one-line string, `unreadable` where it is not. */
function tomlBuild(lines: string[]): { header: number; line: number; value: string | null; literal: boolean } | null {
  const header = lines.findIndex((line) => TOML_HEADER.test(line));
  if (header < 0) return null;
  for (let i = header + 1; i < lines.length && !TOML_TABLE.test(lines[i]!); i++) {
    if (!/^\s*command\s*=/.test(lines[i]!)) continue;
    const m = /^\s*command\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(lines[i]!);
    let value: string | null = null;
    if (m) {
      try {
        value = m[1] !== undefined ? (JSON.parse(`"${m[1]}"`) as string) : m[2]!;
      } catch {
        value = null;
      }
    }
    return { header, line: i, value, literal: m?.[2] !== undefined };
  }
  return { header, line: -1, value: null, literal: true };
}

/**
 * A TOML string for `value`, in the quoting the line had: a literal string (where `value` allows one), so
 * the step's double quotes stay as they are, or a basic string with them escaped.
 */
const tomlString = (value: string, literal: boolean) => (literal && !/['\n\r]/.test(value) ? `'${value}'` : JSON.stringify(value));

/**
 * The line of a top-level dotted `build.command = …` or inline `build = { … }` before the first table, or
 * -1. Such a build is not edited: a `[build]` table beside it would not be valid TOML.
 */
function tomlTopLevelBuild(lines: string[]): number {
  const firstTable = lines.findIndex((line) => TOML_TABLE.test(line));
  return lines.slice(0, firstTable < 0 ? lines.length : firstTable).findIndex((line) => /^\s*build\s*[.=]/.test(line));
}

/** Where the config gives an environment a build of its own, or runs the build in another folder: what it does. */
function buildOverride(file: string, text: string): string | null {
  if (file.endsWith('.toml')) {
    const lines = text.split('\n');
    // `[env.production.build]`, or a dotted `build.command` / inline `build = {…}` in an `[env.*]` table.
    let table = '';
    const envBuild = lines.find((line) => {
      if (TOML_TABLE.test(line)) table = line.trim();
      return /^\s*\[\s*env\.[^\]]+\.build\s*\]/.test(line) || (/^\[\s*env\./.test(table) && /^\s*build\s*[.=]/.test(line));
    });
    if (envBuild) return `${file} gives an environment its own build (\`${envBuild.trim()}\`)`;
    const found = tomlBuild(lines);
    if (found) {
      for (let i = found.header + 1; i < lines.length && !TOML_TABLE.test(lines[i]!); i++) {
        if (/^\s*cwd\s*=/.test(lines[i]!) && !/^\s*cwd\s*=\s*["']\.\/?["']/.test(lines[i]!)) return `${file} runs the build command in another folder (\`${lines[i]!.trim()}\`)`;
      }
    }
    return null;
  }
  const config = parseConfig(text, file.endsWith('.jsonc'));
  const envs = config?.env !== null && typeof config?.env === 'object' ? Object.entries(config.env as Record<string, unknown>) : [];
  const named = envs.find(([, value]) => value !== null && typeof value === 'object' && 'build' in (value as object));
  if (named) return `${file} gives the \`${named[0]}\` environment its own build`;
  const cwd = topBuild(config)?.cwd;
  if (typeof cwd === 'string' && cwd !== '.' && cwd !== './') return `${file} runs the build command in another folder (\`cwd: ${cwd}\`)`;
  return null;
}

/** A Worker: a wrangler config that names a `main` script. */
export function deploysWorker(cwd: string): boolean {
  // Not told from a wrangler config that is there and no longer read.
  if (existsSync(join(cwd, CF_CONFIG))) return false;
  const file = wranglerConfig(cwd);
  if (file === null) return false;
  const text = read(join(cwd, file));
  if (file.endsWith('.toml')) {
    const lines = text.split('\n');
    const firstTable = lines.findIndex((line) => TOML_TABLE.test(line));
    return lines.slice(0, firstTable < 0 ? lines.length : firstTable).some((line) => /^\s*main\s*=/.test(line));
  }
  return typeof parseConfig(text, file.endsWith('.jsonc'))?.main === 'string';
}

/**
 * wrangler's build command: null where there is none, and the text of the command line where it is not
 * one this reads (a multi-line TOML string).
 */
export function wranglerBuildCommand(cwd: string): string | null {
  const file = wranglerConfig(cwd);
  if (file === null) return null;
  const text = read(join(cwd, file));
  if (file.endsWith('.toml')) {
    const lines = text.split('\n');
    const topLevel = tomlTopLevelBuild(lines);
    if (topLevel >= 0) return lines[topLevel]!;
    const found = tomlBuild(lines);
    if (!found || found.line < 0) return null;
    if (found.value !== null) return found.value;
    let end = found.line + 1;
    while (end < lines.length && !TOML_TABLE.test(lines[end]!)) end++;
    return lines.slice(found.line, end).join('\n');
  }
  const command = topBuild(parseConfig(text, file.endsWith('.jsonc')))?.command;
  return typeof command === 'string' ? command : null;
}

/** The JSON config with the top-level build command `command` (or none, for null), everything else unchanged. */
function withCommand(config: Record<string, unknown>, command: string | null, dropEmptyBuild: boolean): Record<string, unknown> {
  const build = { ...(topBuild(config) ?? {}) };
  if (command === null) delete build.command;
  else build.command = command;
  const out = { ...config };
  if (command === null && dropEmptyBuild && Object.keys(build).length === 0) delete out.build;
  else out.build = build;
  return out;
}

/** The first edit of `text` whose result parses (as `file` is read) to one of `expected`, or null. */
function firstThatParses(file: string, text: string, edits: string[], ...expected: Record<string, unknown>[]): string | null {
  return edits.find((edit) => edit !== text && expected.some((want) => isDeepStrictEqual(parseConfig(edit, file.endsWith('.jsonc')), want))) ?? null;
}

/** Each place `pattern` matches in `text`, with `replace` applied there alone. */
function eachMatch(text: string, pattern: RegExp, replace: (match: RegExpExecArray) => string): string[] {
  const out: string[] = [];
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    out.push(text.slice(0, m.index) + replace(m) + text.slice(m.index + m[0].length));
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}

const manual = (file: string, step: string) => {
  const hint = `dormant probes: ${file} has a build command this cannot edit safely; put \`${step} && \` at the front of it, so every \`wrangler deploy\` instruments node_modules first`;
  log(hint);
  return { changed: [], hint };
};

/** Whether wrangler's build command runs the instrument step. */
export const instrumentsInWrangler = (cwd: string): boolean => deploysWorker(cwd) && STEP.test(wranglerBuildCommand(cwd) ?? '');

/** Put the instrument step in front of wrangler's build command, or make it the command. */
export function wireWranglerBuild(cwd: string, include: string): { changed: string[]; hint: string | null } {
  const file = wranglerConfig(cwd);
  if (file === null) return { changed: [], hint: null };
  const path = join(cwd, file);
  const text = read(path);
  const step = wranglerInstrumentStep(include);
  if (linked(path)) return STEP.test(text) ? { changed: [], hint: null } : manual(file, step);
  let out: string | null;
  if (file.endsWith('.toml')) {
    const lines = text.split('\n');
    // A file with CRLF line endings keeps them on the lines written.
    const cr = text.includes('\r\n') ? '\r' : '';
    const topLevel = tomlTopLevelBuild(lines);
    if (topLevel >= 0) return STEP.test(lines[topLevel]!) ? { changed: [], hint: null } : manual(file, step);
    const found = tomlBuild(lines);
    if (found && found.line >= 0) {
      if (found.value === null) return STEP.test(lines.slice(found.line).join('\n')) ? { changed: [], hint: null } : manual(file, step);
      if (STEP.test(found.value)) return { changed: [], hint: null };
      lines[found.line] = `command = ${tomlString(`${step} && ${found.value}`, found.literal)}${cr}`;
    } else if (found) {
      lines.splice(found.header + 1, 0, `command = ${tomlString(step, true)}${cr}`);
    } else {
      // A top-level key after a table would belong to it, so the new table goes at the end.
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      lines.push(cr, `[build]${cr}`, `command = ${tomlString(step, true)}${cr}`, '');
    }
    out = lines.join('\n');
  } else {
    const config = parseConfig(text, file.endsWith('.jsonc'));
    if (config === null) return manual(file, step);
    const existing = topBuild(config)?.command;
    if (typeof existing === 'string' && STEP.test(existing)) return { changed: [], hint: null };
    const command = typeof existing === 'string' ? `${step} && ${existing}` : step;
    const want = withCommand(config, command, false);
    const value = JSON.stringify(command);
    out = typeof existing === 'string'
      ? firstThatParses(file, text, eachMatch(text, /("command"\s*:\s*)"((?:[^"\\]|\\.)*)"/, (m) => `${m[1]}"${JSON.stringify(step).slice(1, -1)} && ${m[2]}"`), want)
      : topBuild(config)
        ? firstThatParses(file, text, eachMatch(text, /"build"\s*:\s*\{(\s*)(\}?)/, (m) => `"build": {${m[1]}"command": ${value}${m[2] ? ' ' : ', '}${m[2]}`), want)
        : firstThatParses(file, text, [text.replace(/^(\s*)\{(\s*)(\}?)/, (_, lead: string, space: string, close: string) => `${lead}{\n  "build": { "command": ${value} }${close ? '\n' : `,${space}`}${close}`)], want);
    if (out === null) return manual(file, step);
  }
  if (out === text) return { changed: [], hint: null };
  writeProjectFileSync(cwd, file, out, { encoding: 'utf8' });
  return { changed: [file], hint: null };
}

/** Take the instrument step out of wrangler's build command, and the command out where it was only that. */
export function unwireWranglerBuild(cwd: string): string[] {
  const file = wranglerConfig(cwd);
  if (file === null) return [];
  const existing = wranglerBuildCommand(cwd);
  const found = existing === null ? null : STEP.exec(existing);
  if (found === null || existing === null) return [];
  const rest = existing.replace(new RegExp(`${STEP.source}(?:\\s*&&\\s*)?`), '').trim();
  const path = join(cwd, file);
  const text = read(path);
  if (linked(path)) {
    log(`dormant probes: remove \`${found[0]}\` from the build command in ${file} by hand`);
    return [];
  }
  let out: string | null;
  if (file.endsWith('.toml')) {
    const lines = text.split('\n');
    const at = tomlBuild(lines);
    if (tomlTopLevelBuild(lines) >= 0 || !at || at.line < 0 || at.value === null) {
      log(`dormant probes: remove \`${found[0]}\` from the build command in ${file} by hand`);
      return [];
    }
    if (rest) lines[at.line] = `command = ${tomlString(rest, at.literal)}${text.includes('\r\n') ? '\r' : ''}`;
    else {
      lines.splice(at.line, 1);
      // A [build] table left with nothing in it goes too.
      const next = lines.slice(at.header + 1).find((line) => line.trim() !== '');
      if (next === undefined || TOML_TABLE.test(next)) {
        lines.splice(at.header, 1);
        if (at.header > 0 && lines[at.header - 1]!.trim() === '' && (lines[at.header] ?? '') === '') lines.splice(at.header - 1, 1);
      }
    }
    out = lines.join('\n');
  } else {
    const config = parseConfig(text, file.endsWith('.jsonc'));
    if (config === null) return [];
    const inJson = JSON.stringify(found[0]).slice(1, -1);
    if (rest) {
      out = firstThatParses(file, text, [text.split(`${inJson} && `).join('')].filter((edit) => text.split(`${inJson} && `).length === 2), withCommand(config, rest, false));
    } else {
      const value = JSON.stringify(existing).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = firstThatParses(file, text, [
        // The entry `protect` added, with the comma after it or before it.
        ...eachMatch(text, new RegExp(`\\s*"build"\\s*:\\s*\\{\\s*"command"\\s*:\\s*${value}\\s*\\}\\s*,`), () => ''),
        ...eachMatch(text, new RegExp(`,\\s*"build"\\s*:\\s*\\{\\s*"command"\\s*:\\s*${value}\\s*\\}`), () => ''),
        ...eachMatch(text, new RegExp(`\\s*"build"\\s*:\\s*\\{\\s*"command"\\s*:\\s*${value}\\s*\\}`), () => ''),
        // The command alone, in a build that has more.
        ...eachMatch(text, new RegExp(`"command"\\s*:\\s*${value}\\s*,\\s*`), () => ''),
        ...eachMatch(text, new RegExp(`,\\s*"command"\\s*:\\s*${value}`), () => ''),
        ...eachMatch(text, new RegExp(`"command"\\s*:\\s*${value}\\s*`), () => ''),
      ], withCommand(config, null, true), withCommand(config, null, false));
    }
    if (out === null) {
      log(`dormant probes: remove \`${found[0]}\` from the build command in ${file} by hand`);
      return [];
    }
  }
  writeProjectFileSync(cwd, file, out, { encoding: 'utf8' });
  return [file];
}

/**
 * The `protect --check` line for a Worker: probes reach it where wrangler's build command instruments,
 * or where node_modules carries them now. Null where the app deploys no Worker.
 */
export function workerCheck(cwd: string, instrumented: boolean, include: string): { label: string; ok: boolean; unknown?: true; hint?: string } | null {
  if (!deploysWorker(cwd)) return null;
  const file = wranglerConfig(cwd)!;
  const label = `\`wrangler deploy\` bundles instrumented dependencies (${file})`;
  if (instrumented) return { label, ok: true };
  const step = STEP.test(wranglerBuildCommand(cwd) ?? '');
  // The top-level build command is not the one that runs where an environment has its own, or where it
  // runs in another folder: whether that one instruments is not told here.
  const override = step ? buildOverride(file, read(join(cwd, file))) : null;
  if (override) return { label, ok: false, unknown: true, hint: `${override}, so whether the deploy runs \`probes instrument\` in this app's folder is not told here: put \`${wranglerInstrumentStep(include)} && \` in front of the command that deploy runs, in this folder, or run \`npx @patchstack/connect probes instrument\` before each deploy` };
  if (step) return { label, ok: true };
  return { label, ok: false, hint: `wrangler bundles node_modules as they are, and a Worker has no load-time hooks: run \`npx @patchstack/connect protect\` to put \`${wranglerInstrumentStep(include)}\` in wrangler's build command, or run \`npx @patchstack/connect probes instrument\` before each deploy` };
}
