// Dormant probes in a Docker image.
//
// The image's final stage holds the node_modules the app runs with. Where that stage installs them
// itself (`npm ci --omit=dev`, often with `--ignore-scripts`) or copies them from an earlier stage, no
// package.json step of the app has run on those files, and the app starts without probes. `protect` puts
// one RUN line after the stage's last install (or node_modules copy) that instruments them, under a
// comment that marks it as Connect's; removal takes both lines out.

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { read } from './util.js';

/** The comment above the RUN line `protect` adds: removal finds the line by it. */
export const DOCKER_MARK = '# Added by @patchstack/connect: instruments the installed dependencies for dormant probes.';

/** The RUN line that instruments the final stage's node_modules. */
export function dockerInstrumentLine(include: string): string {
  return `RUN npx --offline @patchstack/connect probes instrument --include "${include}" --best-effort`;
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.output', 'coverage']);
const IS_DOCKERFILE = /^Dockerfile(?:\..+)?$|\.Dockerfile$/i;
const INSTALLS = /(?:^|[\s;&|(])(?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)|bun\s+(?:install|i)|yarn(?:\s+install)?(?=\s*(?:$|[;&|)"']|--)))(?=\s|$|["';&|)])/;
const INSTRUMENTS = /probes\s+instrument\b/;

/** The Dockerfiles in `cwd` and the folders up to two levels below it, relative to `cwd`. */
export function dockerfilesIn(cwd: string): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(join(cwd, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isFile() && IS_DOCKERFILE.test(entry.name)) out.push(path);
      else if (entry.isDirectory() && depth < 2 && !SKIP.has(entry.name) && !entry.name.startsWith('.')) walk(path, depth + 1);
    }
  };
  walk('', 0);
  return out.sort();
}

interface Instruction {
  keyword: string;
  /** The instruction with its continuation lines joined, exec form as words. */
  text: string;
  /** The physical lines it spans, both inclusive. */
  first: number;
  last: number;
}

function instructions(lines: string[]): Instruction[] {
  const out: Instruction[] = [];
  for (let i = 0; i < lines.length; i++) {
    const first = i;
    if (/^\s*(?:#|$)/.test(lines[i]!)) continue;
    let text = lines[i]!;
    while (/\\\s*$/.test(lines[i]!) && i + 1 < lines.length) {
      i++;
      text = `${text.replace(/\\\s*$/, ' ')}${/^\s*#/.test(lines[i]!) ? '' : lines[i]}`;
    }
    const m = /^\s*([A-Za-z]+)\s*(.*)$/.exec(text);
    if (!m) continue;
    const body = m[2]!.trim().replace(/\s+/g, ' ');
    const exec = /^\[(.*)\]$/.exec(body);
    out.push({
      keyword: m[1]!.toUpperCase(),
      text: exec ? [...exec[1]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((s) => s[1]).join(' ') : body,
      first,
      last: i,
    });
  }
  return out;
}

export interface FinalStage {
  /** The last physical line of the stage's last install or node_modules copy (0-based). */
  after: number;
  /** That instruction. */
  installs: string;
  /** Whether a RUN after it instruments the dependencies. */
  instrumented: boolean;
}

/**
 * The final stage's node_modules: where it gets them (its last install, or COPY of node_modules), and
 * whether it instruments them after. Null where the final stage does neither (one that serves static
 * files, say).
 */
export function finalStage(text: string): FinalStage | null {
  const all = instructions(text.split('\n'));
  const from = all.map((ins) => ins.keyword).lastIndexOf('FROM');
  const stage = all.slice(from + 1);
  let anchor = -1;
  stage.forEach((ins, i) => {
    if ((ins.keyword === 'RUN' && INSTALLS.test(ins.text)) || ((ins.keyword === 'COPY' || ins.keyword === 'ADD') && /node_modules/.test(ins.text))) anchor = i;
  });
  if (anchor < 0) return null;
  return {
    after: stage[anchor]!.last,
    installs: stage[anchor]!.text,
    instrumented: stage.slice(anchor + 1).some((ins) => ins.keyword === 'RUN' && INSTRUMENTS.test(ins.text)),
  };
}

/**
 * Put the instrument line in the final stage of each Dockerfile under `cwd` that installs or copies
 * node_modules there without one after. Returns the files changed.
 */
export function wireDockerfiles(cwd: string, include: string): string[] {
  const changed: string[] = [];
  for (const file of dockerfilesIn(cwd)) {
    const text = read(join(cwd, file));
    const stage = finalStage(text);
    if (stage === null || stage.instrumented) continue;
    const lines = text.split('\n');
    lines.splice(stage.after + 1, 0, DOCKER_MARK, dockerInstrumentLine(include));
    writeFileSync(join(cwd, file), lines.join('\n'));
    changed.push(file);
  }
  return changed;
}

/** Take out the lines `wireDockerfiles` added. Returns the files changed. */
export function unwireDockerfiles(cwd: string): string[] {
  const changed: string[] = [];
  for (const file of dockerfilesIn(cwd)) {
    const path = join(cwd, file);
    if (!existsSync(path)) continue;
    const lines = read(path).split('\n');
    const kept = lines.filter((line, i) => line.trim() !== DOCKER_MARK
      && !(i > 0 && lines[i - 1]!.trim() === DOCKER_MARK && /^\s*RUN\s+npx\s+--offline\s+@patchstack\/connect\s+probes\s+instrument\b/.test(line)));
    if (kept.length === lines.length) continue;
    writeFileSync(path, kept.join('\n'));
    changed.push(file);
  }
  return changed;
}
