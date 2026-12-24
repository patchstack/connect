// Eleventy keeps the page document in a layout with a name of its own, so the widget's file is found
// from the templates. The project's config is read as text and never run.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { detectStack } from './stack.js';

const CONFIG_FILES = ['.eleventy.js', 'eleventy.config.js', 'eleventy.config.mjs', 'eleventy.config.cjs'];
const TEMPLATE_RE = /\.(njk|liquid|html)$/i;
const SKIPPED_DIRS = new Set(['node_modules', '_site']);
const MAX_DEPTH = 4;
const MAX_FILES = 300;
const MAX_BYTES = 512 * 1024;

export interface EleventyLayouts {
  /** The template the widget belongs in, or null when the project does not settle on one. */
  shell: string | null;
  /** Layouts that close `<body>`. */
  candidates: string[];
  /** Every template that can hold the widget tag. */
  files: string[];
}

/** True for a template that is built into static HTML. */
export function isHtmlTemplate(file: string): boolean {
  return TEMPLATE_RE.test(file);
}

/** The line that introduces the widget tag when a person has to add it. */
export function handAddLine(candidates: string[]): string {
  return candidates.length > 0
    ? `Add this to the layout your pages use (${candidates.join(', ')}), just before </body>:`
    : 'Add this to your main page layout, just before </body>:';
}

/** The project's Eleventy templates, or null when Eleventy is not what builds its pages. */
export function findEleventyLayouts(cwd: string): EleventyLayouts | null {
  if (!usesEleventy(cwd)) return null;

  const dirs = configuredDirs(cwd);
  const input = inside('.', dirs.input) ?? '.';
  const includes = inside(input, dirs.includes) ?? inside(input, '_includes')!;
  const layoutsDir = inside(input, dirs.layouts);

  const layouts = [...new Set([includes, layoutsDir].flatMap((dir) => (dir === null ? [] : templatesIn(cwd, dir))))].sort();
  const home = ['md', 'njk', 'liquid', 'html']
    .map((extension) => path.posix.join(input, `index.${extension}`))
    .find((file) => existsSync(path.join(cwd, file)));
  const files = home === undefined ? layouts : [...new Set([home, ...layouts])];
  const candidates = layouts.filter((file) => closesBody(read(cwd, file)));

  // A tag that is already there wins, so a second one is never added somewhere else.
  const shell =
    files.find((file) => isHtmlTemplate(file) && read(cwd, file).includes('patchstack-widget')) ??
    (home === undefined ? null : documentOf(cwd, home, layoutsDir ?? includes)) ??
    (candidates.length === 1 ? candidates[0]! : null);

  return { shell, candidates, files };
}

/** Follow a page's `layout` chain to the template that closes `<body>`. */
function documentOf(cwd: string, page: string, layoutsDir: string): string | null {
  let file = page;
  for (let step = 0; step < 5; step += 1) {
    const source = read(cwd, file);
    if (isHtmlTemplate(file) && closesBody(source)) return file;

    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1] ?? '';
    const name = /^layout:[ \t]*["']?([^"'#\r\n]+?)["']?[ \t]*(?:#.*)?$/m.exec(frontMatter)?.[1];
    const next = ['', '.njk', '.liquid', '.html']
      .map((extension) => (name === undefined ? null : inside(layoutsDir, `${name}${extension}`)))
      .find((candidate) => candidate !== null && isHtmlTemplate(candidate) && existsSync(path.join(cwd, candidate)));
    if (next === undefined || next === null) return null;
    file = next;
  }
  return null;
}

/** `value` resolved against `base`, or null when it is unset or leaves the project. */
function inside(base: string, value: string | undefined): string | null {
  if (value === undefined || path.posix.isAbsolute(value)) return null;
  const joined = path.posix.join(base, value).replace(/\/$/, '');
  return joined === '..' || joined.startsWith('../') ? null : joined;
}

interface Dirs {
  input?: string;
  includes?: string;
  layouts?: string;
}

/** Directories the config names as plain strings; anything computed is left at Eleventy's default. */
function configuredDirs(cwd: string): Dirs {
  const file = CONFIG_FILES.find((name) => existsSync(path.join(cwd, name)));
  if (file === undefined) return {};

  const source = read(cwd, file).replace(/^\s*\/\/.*$/gm, '');
  const block = /\bdir\s*[:=]\s*\{([^{}]*)\}/.exec(source)?.[1] ?? '';
  const dirs: Dirs = {};
  for (const key of ['input', 'includes', 'layouts'] as const) {
    const setter = `set${key[0]!.toUpperCase()}${key.slice(1)}Directory`;
    const value =
      new RegExp(`\\b${key}\\s*:\\s*(["'\`])([^"'\`$\\n]*)\\1`).exec(block)?.[2] ??
      new RegExp(`\\b${setter}\\(\\s*(["'\`])([^"'\`$\\n]*)\\1`).exec(source)?.[2];
    if (value !== undefined) dirs[key] = value;
  }
  return dirs;
}

function usesEleventy(cwd: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    return detectStack(names.map((name) => ({ name, version: '' })), {}).framework === 'eleventy';
  } catch {
    return false;
  }
}

function templatesIn(cwd: string, dir: string): string[] {
  const found: string[] = [];
  const walk = (relative: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(path.join(cwd, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_FILES) return;
      const file = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(file, depth + 1);
      } else if (entry.isFile() && isHtmlTemplate(entry.name)) {
        found.push(file);
      }
    }
  };
  walk(dir, 0);
  return found;
}

function read(cwd: string, file: string): string {
  try {
    const full = path.join(cwd, file);
    return statSync(full).size > MAX_BYTES ? '' : readFileSync(full, 'utf8');
  } catch {
    return '';
  }
}

function closesBody(source: string): boolean {
  return /<\/body>/i.test(source);
}
