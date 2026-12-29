// Dormant probes in a Docker image.
//
// The image's final stage holds the node_modules the app runs with. Where that stage installs them
// itself (`npm ci --omit=dev`, often with `--ignore-scripts`) or copies them from an earlier stage, no
// package.json step of the app has run on those files, and the app starts without probes. `protect` puts
// one RUN line after the stage's last install (or node_modules copy) that instruments them, under a
// comment that marks it as Connect's; removal takes both lines out.

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log, read } from './util.js';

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
const IGNORE_SCRIPTS = /--ignore-scripts\b|\bNPM_CONFIG_IGNORE_SCRIPTS\s*=\s*["']?(?:true|1)\b|\bignore-scripts\s*=\s*true\b/i;
// Images with no shell or no npx for a RUN line: distroless, Chainguard's (other than its -dev tags),
// scratch, and Bun's.
const NO_SHELL = /^(?:--\S+\s+)*(?:gcr\.io\/distroless\/|scratch(?:\s|$)|oven\/bun\b|cgr\.dev\/chainguard\/(?![^\s]*-dev\b))/i;

/**
 * The Dockerfiles in `cwd` and the folders up to two levels below it, relative to `cwd`. A folder with a
 * package.json of its own is another app's, and is left out.
 */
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
      else if (entry.isDirectory() && depth < 2 && !SKIP.has(entry.name) && !entry.name.startsWith('.') && !existsSync(join(cwd, path, 'package.json'))) walk(path, depth + 1);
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
  /** The instruction the instrument line goes after: that install or copy, or a later COPY of package.json. */
  installs: string;
  /** Whether a RUN after it instruments the dependencies. */
  instrumented: boolean;
  /** Whether the stage has no shell or no npx to run the instrument line (distroless, scratch, Bun). */
  noShell: boolean;
  /** Whether its node_modules come from an install that runs lifecycle scripts (and so the app's postinstall). */
  runsScripts: boolean;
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
  const installs = stage[anchor]!;
  const bun = installs.keyword === 'RUN' && /\bbun\s+(?:install|i)\b/.test(installs.text);
  // The step records the app's direct dependencies from its package.json: where the stage copies that in
  // only after node_modules, the line goes after that copy.
  const manifest = stage.slice(0, anchor).some(bringsManifest) ? undefined : stage.slice(anchor + 1).find(bringsManifest);
  // A RUN runs in the stage's working directory: before a later WORKDIR it runs where there is no app (`/`).
  const workdir = stage.map((ins) => ins.keyword).lastIndexOf('WORKDIR');
  const placed = manifest ?? installs;
  const place = workdir > stage.indexOf(placed) ? stage[workdir]! : placed;
  const runsFrom = Math.max(anchor, workdir);
  return {
    after: place.last,
    installs: place.text,
    instrumented: stage.slice(runsFrom + 1).some((ins) => ins.keyword === 'RUN' && INSTRUMENTS.test(ins.text)),
    noShell: bun || NO_SHELL.test(all[from]?.text ?? ''),
    runsScripts: installs.keyword === 'RUN' && !bun && !IGNORE_SCRIPTS.test(installs.text)
      && !stage.slice(0, anchor).some((ins) => ins.keyword === 'ENV' && IGNORE_SCRIPTS.test(ins.text)),
  };
}

/** A COPY or ADD that brings the app's package.json: `COPY . .`, `COPY package*.json ./`, `COPY --from=build /app/package.json ./`. */
function bringsManifest(ins: Instruction): boolean {
  if (ins.keyword !== 'COPY' && ins.keyword !== 'ADD') return false;
  const sources = ins.text.split(/\s+/).filter((word) => word !== '' && !word.startsWith('--')).slice(0, -1);
  // Any folder before it: `COPY --from=build /app/package.json ./`.
  return sources.some((source) => source === '.' || source === './' || /^package(?:\*)?\.json\*?$/.test(source.split('/').pop() ?? ''));
}

/** Whether the app's package.json runs `probes instrument` from an install script. */
export function instrumentsOnInstall(cwd: string): boolean {
  try {
    const scripts = (JSON.parse(read(join(cwd, 'package.json'))) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return ['postinstall', 'install', 'prepare'].some((name) => INSTRUMENTS.test(String(scripts[name] ?? '')));
  } catch {
    return false;
  }
}

/**
 * What a final stage needs: nothing (`ok`: it instruments after its install, or its install runs the
 * app's install script that does), the instrument line (`line`), or a change by hand where the stage has
 * no shell or npx for that line (`manual`).
 */
export function stageNeeds(stage: FinalStage, onInstall: boolean): 'ok' | 'line' | 'manual' {
  if (stage.instrumented || (onInstall && stage.runsScripts)) return 'ok';
  return stage.noShell ? 'manual' : 'line';
}

/** The change by hand for a final stage with no shell or npx. */
export function manualDockerHint(file: string, include: string): string {
  return `${file}: the final stage has no shell or npx to instrument its dependencies; run \`npx @patchstack/connect probes instrument --include "${include}"\` in the build stage before node_modules is copied, or start the app with the load-time hooks (\`node --import @patchstack/connect/probes/register\`)`;
}

/**
 * Put the instrument line in the final stage of each Dockerfile under `cwd` that installs or copies
 * node_modules there with nothing that instruments them. A stage with no shell or npx gets a hint instead.
 */
export function wireDockerfiles(cwd: string, include: string): { changed: string[]; hint: string | null } {
  const changed: string[] = [];
  const hints: string[] = [];
  const onInstall = instrumentsOnInstall(cwd);
  for (const file of dockerfilesIn(cwd)) {
    const read0 = read(join(cwd, file));
    // A line an earlier run put where it does not run (before the stage's WORKDIR) is put in its place.
    const text = finalStage(read0)?.instrumented === false ? withoutAdded(read0) : read0;
    const stage = finalStage(text);
    const needs = stage === null ? 'ok' : stageNeeds(stage, onInstall);
    if (needs === 'manual') {
      hints.push(manualDockerHint(file, include));
      log(manualDockerHint(file, include));
    }
    if (stage === null || needs !== 'line') {
      if (text !== read0) {
        writeFileSync(join(cwd, file), text);
        changed.push(file);
      }
      continue;
    }
    const lines = text.split('\n');
    lines.splice(stage.after + 1, 0, DOCKER_MARK, dockerInstrumentLine(include));
    writeFileSync(join(cwd, file), lines.join('\n'));
    changed.push(file);
  }
  return { changed, hint: hints.length > 0 ? hints.join('\n') : null };
}

/** `text` without the lines `wireDockerfiles` adds. */
function withoutAdded(text: string): string {
  const lines = text.split('\n');
  return lines.filter((line, i) => line.trim() !== DOCKER_MARK
    && !(i > 0 && lines[i - 1]!.trim() === DOCKER_MARK && /^\s*RUN\s+npx\s+--offline\s+@patchstack\/connect\s+probes\s+instrument\b/.test(line))).join('\n');
}

/** Take out the lines `wireDockerfiles` added. Returns the files changed. */
export function unwireDockerfiles(cwd: string): string[] {
  const changed: string[] = [];
  for (const file of dockerfilesIn(cwd)) {
    const path = join(cwd, file);
    if (!existsSync(path)) continue;
    const text = read(path);
    const kept = withoutAdded(text);
    if (kept === text) continue;
    writeFileSync(path, kept);
    changed.push(file);
  }
  return changed;
}
