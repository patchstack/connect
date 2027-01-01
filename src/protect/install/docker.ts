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
import { writeProjectFileSync } from '../../safe-file.js';
import { expandScripts } from './deploy-paths.js';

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
    // A heredoc (`RUN <<EOF` ... `EOF`): its lines are the instruction's, joined as one command list.
    const heredoc = /<<(-?)\s*["']?([A-Za-z_][\w]*)["']?/.exec(text);
    if (heredoc) {
      const body: string[] = [];
      while (i + 1 < lines.length) {
        i++;
        if ((heredoc[1] ? lines[i]!.replace(/^\t+/, '') : lines[i]!).trimEnd() === heredoc[2]) break;
        body.push(lines[i]!);
      }
      text = `${text.replace(heredoc[0], '')} ${body.join(' ; ')}`;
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
  /** The last physical line of the instruction the instrument line goes after (0-based). */
  after: number;
  /** That instruction: the install or copy, a later COPY of package.json or WORKDIR, or the last build. */
  installs: string;
  /** Whether a RUN after it instruments the dependencies, after any build in the stage (or the stage it copies them from did). */
  instrumented: boolean;
  /** Whether the stage has no shell or no npx to run the instrument line (distroless, scratch, Bun). */
  noShell: boolean;
  /** Whether its node_modules come from an install that runs lifecycle scripts (and so the app's postinstall). */
  runsScripts: boolean;
  /** Why what the stage runs with cannot be told from this file: it copies node_modules from an image built elsewhere. */
  unknown?: string;
}

/** An install of the app's dependencies, by any package manager: not a global one (`npm install -g serve`). */
function installsApp(command: string): boolean {
  return command.split(/&&|\|\||;/).some((part) => INSTALLS.test(part) && !/\s(?:-g|--global)(?=\s|$)/.test(part));
}

// A build in the stage: the package's build script, a framework's build, or a bundler.
const BUILDS = /(?:^|[\s;&|(])(?:(?:(?:npm|bun)\s+run(?:-script)?|pnpm(?:\s+run)?|yarn(?:\s+run)?)\s+[\w:.-]*build\b|(?:next|nuxt|nuxi|astro|remix|react-router|svelte-kit|vinxi|ng|gatsby|vite)\s+build\b|(?:vite|esbuild|webpack|rollup|parcel|tsup|ncc)(?=\s|$))/;

interface Stage {
  name: string | null;
  /** The FROM line's image (or the stage it builds on). */
  image: string;
  body: Instruction[];
}

function stagesOf(all: Instruction[]): Stage[] {
  const stages: Stage[] = [];
  for (const ins of all) {
    if (ins.keyword === 'FROM') {
      const words = ins.text.split(' ').filter((word) => !word.startsWith('--'));
      stages.push({ image: words[0] ?? '', name: /^as$/i.test(words[1] ?? '') ? (words[2] ?? '').toLowerCase() : null, body: [] });
    } else stages.at(-1)?.body.push(ins);
  }
  return stages;
}

/** The image a stage runs on, following `FROM <earlier stage>` to the image behind it. */
function baseImage(stages: Stage[], index: number): string {
  let image = stages[index]?.image ?? '';
  for (let hops = 0; hops < 10; hops++) {
    const earlier = stages.findIndex((stage, i) => i < index && stage.name === image.toLowerCase());
    if (earlier < 0) break;
    image = stages[earlier]!.image;
    index = earlier;
  }
  return image;
}

const lastWorkdir = (body: Instruction[], before = body.length) =>
  body.slice(0, before).filter((ins) => ins.keyword === 'WORKDIR').at(-1)?.text.replace(/\/+$/, '') ?? null;

/**
 * Where a COPY or ADD brings node_modules: the stage it copies from (null for the build context), and
 * whether it is node_modules at all. A copy of a folder ending in node_modules counts, and so does a
 * whole-app copy from a stage (`COPY --from=deps /app /app`, where /app is that stage's WORKDIR).
 */
function copiesModules(ins: Instruction, stages: Stage[], before: number): { from: string | null } | null {
  if (ins.keyword !== 'COPY' && ins.keyword !== 'ADD') return null;
  const words = ins.text.split(' ');
  const from = /^--from=(\S+)$/.exec(words.find((word) => word.startsWith('--from=')) ?? '')?.[1]?.toLowerCase() ?? null;
  const sources = words.filter((word) => word !== '' && !word.startsWith('--')).slice(0, -1);
  if (sources.some((source) => /(?:^|\/)node_modules\/?$/.test(source))) return { from };
  if (from === null) return null;
  const at = stages.findIndex((stage, i) => i < before && stage.name === from);
  if (at < 0) return null;
  const workdir = lastWorkdir(stages[at]!.body);
  return sources.some((source) => source === '.' || source === './' || source === '/' || (workdir !== null && source.replace(/\/+$/, '') === workdir)) ? { from } : null;
}

interface Judged {
  anchor: number;
  instrumented: boolean;
  runsScripts: boolean;
  unknown?: string;
}

/** A stage's node_modules: where it gets them, and whether they are instrumented by the end of it. */
function judgeStage(stages: Stage[], index: number, expand: (command: string) => string, depth = 0): Judged | null {
  const body = stages[index]!.body;
  let anchor = -1;
  let copied: { from: string | null } | null = null;
  body.forEach((ins, i) => {
    if (ins.keyword === 'RUN' && installsApp(ins.text)) {
      anchor = i;
      copied = null;
    } else {
      const copy = copiesModules(ins, stages, index);
      if (copy) {
        anchor = i;
        copied = copy;
      }
    }
  });
  if (anchor < 0) return null;
  const workdir = body.map((ins) => ins.keyword).lastIndexOf('WORKDIR');
  const builds = body.reduce((last, ins, i) => (i > anchor && ins.keyword === 'RUN' && BUILDS.test(expand(ins.text)) ? i : last), -1);
  const instrumentedHere = body.some((ins, i) => i > Math.max(anchor, workdir) && i >= builds && ins.keyword === 'RUN' && INSTRUMENTS.test(expand(ins.text)));
  const install = body[anchor]!;
  const from = (copied as { from: string | null } | null)?.from;
  if (from !== undefined && from !== null) {
    const source = stages.findIndex((stage, i) => i < index && stage.name === from);
    if (source < 0) return { anchor, instrumented: instrumentedHere, runsScripts: false, unknown: `it copies node_modules from \`${from}\`, an image built elsewhere` };
    const upstream = depth < 5 ? judgeStage(stages, source, expand, depth + 1) : null;
    return { anchor, instrumented: instrumentedHere || (upstream?.instrumented ?? false), runsScripts: upstream?.runsScripts ?? false, unknown: upstream?.unknown };
  }
  const bun = install.keyword === 'RUN' && /\bbun\s+(?:install|i)\b/.test(install.text);
  return {
    anchor,
    instrumented: instrumentedHere,
    runsScripts: install.keyword === 'RUN' && !bun && !IGNORE_SCRIPTS.test(install.text)
      && !body.slice(0, anchor).some((ins) => ins.keyword === 'ENV' && IGNORE_SCRIPTS.test(ins.text))
      ,
  };
}

/**
 * The final stage's node_modules: where it gets them (its last install of the app's dependencies, or copy
 * of node_modules), and whether they are instrumented. Null where the final stage does neither (one that
 * serves static files, say). `expand` writes out the package scripts a RUN line runs.
 */
export function finalStage(text: string, expand: (command: string) => string = (command) => command): FinalStage | null {
  const stages = stagesOf(instructions(text.split('\n')));
  if (stages.length === 0) return null;
  const index = stages.length - 1;
  const judged = judgeStage(stages, index, expand);
  if (judged === null) return null;
  const stage = stages[index]!.body;
  const { anchor } = judged;
  const installs = stage[anchor]!;
  const bun = installs.keyword === 'RUN' && /\bbun\s+(?:install|i)\b/.test(installs.text);
  // The step records the app's direct dependencies from its package.json: where the stage copies that in
  // only after node_modules, the line goes after that copy.
  const manifest = stage.slice(0, anchor).some(bringsManifest) ? undefined : stage.slice(anchor + 1).find(bringsManifest);
  // A RUN runs in the stage's working directory: before a later WORKDIR it runs where there is no app (`/`).
  // And it goes after the stage's last build, so a browser build reads the original files.
  const workdir = stage.map((ins) => ins.keyword).lastIndexOf('WORKDIR');
  const build = stage.reduce((last, ins, i) => (i > anchor && ins.keyword === 'RUN' && BUILDS.test(expand(ins.text)) ? i : last), -1);
  const place = stage[Math.max(stage.indexOf(manifest ?? installs), workdir, build)]!;
  return {
    after: place.last,
    installs: place.text,
    instrumented: judged.instrumented,
    noShell: bun || NO_SHELL.test(baseImage(stages, index)),
    runsScripts: judged.runsScripts,
    ...(judged.unknown ? { unknown: judged.unknown } : {}),
  };
}

/** A COPY or ADD that brings the app's package.json: `COPY . .`, `COPY package*.json ./`, `COPY --from=build /app/package.json ./`. */
function bringsManifest(ins: Instruction): boolean {
  if (ins.keyword !== 'COPY' && ins.keyword !== 'ADD') return false;
  const sources = ins.text.split(/\s+/).filter((word) => word !== '' && !word.startsWith('--')).slice(0, -1);
  // Any folder before it: `COPY --from=build /app/package.json ./`.
  return sources.some((source) => source === '.' || source === './' || /^package(?:\*)?\.json\*?$/.test(source.split('/').pop() ?? ''));
}

/** Writes out the app's package.json scripts that a RUN line runs (`npm run build`). */
export function scriptExpander(cwd: string): (command: string) => string {
  let scripts: Record<string, unknown> = {};
  try {
    scripts = (JSON.parse(read(join(cwd, 'package.json'))) as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    // No scripts to write out.
  }
  return (command) => expandScripts(command, scripts);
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
 * app's install script that does), the instrument line (`line`), a change by hand where the stage has no
 * shell or npx for that line (`manual`), or a look by hand where this file does not say what the stage's
 * node_modules hold (`unknown`).
 */
export function stageNeeds(stage: FinalStage, onInstall: boolean): 'ok' | 'line' | 'manual' | 'unknown' {
  if (stage.instrumented || (onInstall && stage.runsScripts)) return 'ok';
  // A stage with a shell gets the line whatever its node_modules came from.
  if (!stage.noShell) return 'line';
  return stage.unknown ? 'unknown' : 'manual';
}

/** The change by hand for a final stage with no shell or npx, or one whose node_modules this cannot read. */
export function manualDockerHint(file: string, include: string, stage?: FinalStage): string {
  const how = `run \`npx @patchstack/connect probes instrument --include "${include}"\` in the build stage before node_modules is copied, or start the app with the load-time hooks (\`node --import @patchstack/connect/probes/register\`)`;
  return stage?.unknown
    ? `${file}: the final stage ${stage.unknown.replace(/^it /, '')}, so whether they carry probes cannot be told from here; ${how}`
    : `${file}: the final stage has no shell or npx to instrument its dependencies; ${how}`;
}

/**
 * Put the instrument line in the final stage of each Dockerfile under `cwd` that installs or copies
 * node_modules there with nothing that instruments them. A stage with no shell or npx gets a hint instead.
 */
export function wireDockerfiles(cwd: string, include: string): { changed: string[]; hint: string | null } {
  const changed: string[] = [];
  const hints: string[] = [];
  const onInstall = instrumentsOnInstall(cwd);
  const expand = scriptExpander(cwd);
  for (const file of dockerfilesIn(cwd)) {
    const read0 = read(join(cwd, file));
    // A line an earlier run put where it does not run (before the stage's WORKDIR, or before a build) is put in its place.
    const text = finalStage(read0, expand)?.instrumented === false ? withoutAdded(read0) : read0;
    const stage = finalStage(text, expand);
    const needs = stage === null ? 'ok' : stageNeeds(stage, onInstall);
    if (needs === 'manual' || needs === 'unknown') {
      hints.push(manualDockerHint(file, include, stage!));
      log(manualDockerHint(file, include, stage!));
    }
    if (stage === null || needs !== 'line') {
      if (text !== read0) {
        writeProjectFileSync(cwd, file, text);
        changed.push(file);
      }
      continue;
    }
    const lines = text.split('\n');
    lines.splice(stage.after + 1, 0, DOCKER_MARK, dockerInstrumentLine(include));
    writeProjectFileSync(cwd, file, lines.join('\n'));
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
