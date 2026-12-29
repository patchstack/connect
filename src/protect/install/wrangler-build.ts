// Dormant probes in a Cloudflare Worker deployed with `wrangler deploy`.
//
// wrangler bundles whatever is in node_modules on every deploy, and a Worker has no load-time hooks: a
// deploy from a folder whose node_modules were never instrumented ships no probes. wrangler runs its own
// build command (`[build] command` in wrangler.toml, `build.command` in wrangler.json/jsonc) before it
// bundles, on every deploy; `protect` puts `probes instrument` at the front of it.

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { read } from './util.js';

const CONFIGS = ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'];
const STEP = /npx --offline @patchstack\/connect probes instrument --include '[^']*' --best-effort/;

/** The instrument step put in front of wrangler's build command. */
export function wranglerInstrumentStep(include: string): string {
  return `npx --offline @patchstack/connect probes instrument --include '${include}' --best-effort`;
}

/** The app's wrangler config, if it has one. */
export function wranglerConfig(cwd: string): string | null {
  return CONFIGS.find((name) => existsSync(join(cwd, name))) ?? null;
}

/** A wrangler config deploys a Worker where it names a `main` script. */
export function deploysWorker(cwd: string): boolean {
  const file = wranglerConfig(cwd);
  if (file === null) return false;
  const text = read(join(cwd, file));
  return file.endsWith('.toml') ? /^\s*main\s*=/m.test(text) : /"main"\s*:/.test(text);
}

/** wrangler's build command in the config, or null. */
export function wranglerBuildCommand(cwd: string): string | null {
  const file = wranglerConfig(cwd);
  if (file === null) return null;
  const text = read(join(cwd, file));
  if (file.endsWith('.toml')) {
    const found = tomlBuildCommand(text);
    return found ? found.value : null;
  }
  const m = /"build"\s*:\s*\{[^{}]*?"command"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text);
  return m ? (JSON.parse(m[1]!) as string) : null;
}

/** The line of the top-level `[build]` table, or -1. */
function tomlBuildHeader(lines: string[]): number {
  return lines.findIndex((line) => /^\s*\[\s*build\s*\]\s*$/.test(line));
}

/** The `command` line of the `[build]` table, with its value. */
function tomlBuildCommand(text: string): { header: number; line: number; value: string } | null {
  const lines = text.split('\n');
  const header = tomlBuildHeader(lines);
  if (header < 0) return null;
  for (let i = header + 1; i < lines.length && !/^\s*\[/.test(lines[i]!); i++) {
    const m = /^\s*command\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(lines[i]!);
    if (m) return { header, line: i, value: m[1] !== undefined ? (JSON.parse(`"${m[1]}"`) as string) : m[2]! };
  }
  return null;
}

/** Put the instrument step in front of wrangler's build command, or make it the command. Returns the file changed. */
export function wireWranglerBuild(cwd: string, include: string): string[] {
  const file = wranglerConfig(cwd);
  if (file === null) return [];
  const path = join(cwd, file);
  const text = read(path);
  const existing = wranglerBuildCommand(cwd);
  if (existing !== null && STEP.test(existing)) return [];
  const step = wranglerInstrumentStep(include);
  const command = existing ? `${step} && ${existing}` : step;
  let out: string;
  if (file.endsWith('.toml')) {
    const lines = text.split('\n');
    const found = tomlBuildCommand(text);
    const header = tomlBuildHeader(lines);
    if (found) lines[found.line] = `command = ${JSON.stringify(command)}`;
    else if (header >= 0) lines.splice(header + 1, 0, `command = ${JSON.stringify(command)}`);
    else {
      // A top-level key after a table would belong to it, so the new table goes at the end.
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      lines.push('', '[build]', `command = ${JSON.stringify(command)}`, '');
    }
    out = lines.join('\n');
  } else if (existing !== null) {
    out = text.replace(/("build"\s*:\s*\{[^{}]*?"command"\s*:\s*)"(?:[^"\\]|\\.)*"/, (_, before: string) => `${before}${JSON.stringify(command)}`);
  } else if (/"build"\s*:\s*\{/.test(text)) {
    out = text.replace(/"build"\s*:\s*\{/, (open) => `${open} "command": ${JSON.stringify(command)},`).replace(/("command": "[^\n]*?"),(\s*\})/, '$1$2');
  } else {
    out = text.replace(/^(\s*)\{/, (open) => `${open}\n  "build": { "command": ${JSON.stringify(command)} },`);
  }
  if (out === text) return [];
  writeFileSync(path, out);
  return [file];
}

/** Take the instrument step out of wrangler's build command, and the command out where it was only that. */
export function unwireWranglerBuild(cwd: string): string[] {
  const file = wranglerConfig(cwd);
  if (file === null) return [];
  const existing = wranglerBuildCommand(cwd);
  if (existing === null || !STEP.test(existing)) return [];
  const path = join(cwd, file);
  const text = read(path);
  const rest = existing.replace(new RegExp(`${STEP.source}(?:\\s*&&\\s*)?`), '').trim();
  let out: string;
  if (file.endsWith('.toml')) {
    const lines = text.split('\n');
    const found = tomlBuildCommand(text)!;
    if (rest) lines[found.line] = `command = ${JSON.stringify(rest)}`;
    else {
      lines.splice(found.line, 1);
      // A [build] table left with nothing in it goes too.
      const next = lines.slice(found.header + 1).find((line) => line.trim() !== '');
      if (next === undefined || /^\s*\[/.test(next)) {
        lines.splice(found.header, 1);
        if (found.header > 0 && lines[found.header - 1] === '' && (lines[found.header] ?? '') === '') lines.splice(found.header - 1, 1);
      }
    }
    out = lines.join('\n');
  } else if (rest) {
    out = text.replace(/("build"\s*:\s*\{[^{}]*?"command"\s*:\s*)"(?:[^"\\]|\\.)*"/, (_, before: string) => `${before}${JSON.stringify(rest)}`);
  } else {
    out = text
      .replace(/\n?\s*"build"\s*:\s*\{\s*"command"\s*:\s*"(?:[^"\\]|\\.)*"\s*\},?/, '')
      .replace(/(\s*)"command"\s*:\s*"(?:[^"\\]|\\.)*"\s*,?/, '');
  }
  writeFileSync(path, out);
  return [file];
}

/**
 * The `protect --check` line for a Worker: probes reach it where wrangler's build command instruments,
 * or where node_modules carries them now. Null where the app deploys no Worker.
 */
export function workerCheck(cwd: string, instrumented: boolean, include: string): { label: string; ok: boolean; hint?: string } | null {
  if (!deploysWorker(cwd)) return null;
  const file = wranglerConfig(cwd)!;
  const label = `\`wrangler deploy\` bundles instrumented dependencies (${file})`;
  if (STEP.test(wranglerBuildCommand(cwd) ?? '') || instrumented) return { label, ok: true };
  return { label, ok: false, hint: `wrangler bundles node_modules as they are, and a Worker has no load-time hooks: run \`npx @patchstack/connect protect\` to put \`${wranglerInstrumentStep(include)}\` in wrangler's build command, or run \`npx @patchstack/connect probes instrument\` before each deploy` };
}
