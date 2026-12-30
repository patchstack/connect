// webpack, rollup and tsup steps that bundle the server for Node.
//
// esbuild and ncc say so on the command line (`--platform=node`, `ncc build`). The others mostly say it in their config, so the config is read as text, never run: a step counts only where the command or
// config clearly targets Node and nothing in the same config builds for the browser. Such a bundle carries
// the files as they are when it runs, so `probes instrument` has to run before it.

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const EXTENSIONS = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'];
const WEBPACK = /(?:^|[\s;&|(/])webpack(?:-cli)?(?=\s|$)(?!\s+(?:serve|watch)\b)/;
const ROLLUP = /(?:^|[\s;&|(/])rollup(?=\s|$)/;
const TSUP = /(?:^|[\s;&|(/])tsup(?=\s|$)/;
/** An input named as browser code: a build with one is not the server's alone. */
const BROWSER_INPUT = /client|browser|front|widget|public|\.(?:[jt]sx|vue|svelte)$/i;
/** `external` naming Node's built-ins: nothing that runs in a browser is built so. */
const NODE_EXTERNAL = /\bexternal\s*:[^\n]*(?:["'`^/]node:|["'`](?:https?|net|fs)["'`])/;

function configText(cwd: string, step: string, name: string): string | null {
  const given = /\s(?:--config|-c)[= ]["']?([^\s"';&|]+)/.exec(step)?.[1];
  const files = given !== undefined ? [given] : EXTENSIONS.map((ext) => `${name}.config.${ext}`);
  for (const file of files) {
    try {
      if (existsSync(join(cwd, file))) return readFileSync(join(cwd, file), 'utf8');
    } catch {
      return null;
    }
  }
  return null;
}

/** A webpack step whose command or config targets Node, and only Node. */
function webpackForNode(cwd: string, step: string): boolean {
  if (!WEBPACK.test(step)) return false;
  if (/\s--target[= ]["']?(?:async-)?node\b/.test(step)) return true;
  const text = configText(cwd, step, 'webpack');
  if (text === null) return false;
  const targets = [...text.matchAll(/\btarget\s*:\s*["'`]([^"'`]+)["'`]/g)].map((match) => match[1]!);
  // Each config in an array has its own target; one with none builds for the browser.
  const entries = (text.match(/\bentry\s*:/g) ?? []).length;
  return targets.length > 0 && targets.length >= entries && targets.every((target) => /^(?:async-)?node\b/.test(target));
}

/** A rollup step with no browser output whose config resolves for Node or leaves its built-ins out, or whose output the start script runs. */
function rollupForNode(cwd: string, step: string): boolean {
  if (!ROLLUP.test(step)) return false;
  const text = configText(cwd, step, 'rollup');
  if (text === null) return false;
  const browser = /\bformat\s*:\s*["'](?:iife|umd)["']/.test(text) || /\bbrowser\s*:\s*true\b/.test(text)
    || /exportConditions\s*:\s*\[[^\]]*["']browser["']/.test(text);
  const node = /exportConditions\s*:\s*\[[^\]]*["']node["']/.test(text) || /\bbuiltinModules\b/.test(text);
  const output = [...text.matchAll(/\b(?:dir|file)\s*:\s*["'`](?:\.\/)?([^"'`]+?)\/?["'`]/g)].map((match) => match[1]!);
  return !browser && (node || (output.length === 1 && startsOutput(cwd, text, 'input', output[0]!, NODE_EXTERNAL.test(text))));
}

/**
 * A tsup step that puts dependencies in its output (`noExternal`; it leaves them out by default) for Node only:
 * each config says `platform: 'node'`, or none names a platform (tsup's default is Node) and the start script
 * runs the output.
 */
function tsupForNode(cwd: string, step: string): boolean {
  if (!TSUP.test(step)) return false;
  const text = configText(cwd, step, 'tsup');
  if (text === null || !/\bnoExternal\s*:/.test(text) || /["'`]iife["'`]/.test(text)) return false;
  const platforms = [...`${text} ${step}`.matchAll(/(?:\bplatform\s*:\s*["'`]|--platform[= ]["']?)(\w+)/g)].map((match) => match[1]);
  if (platforms.some((platform) => platform !== 'node')) return false;
  if (platforms.length > 0 && (/--platform\b/.test(step) || platforms.length >= (text.match(/\bentry\s*:/g) ?? []).length)) return true;
  return startsOutput(cwd, text, 'entry', /\boutDir\s*:\s*["'`](?:\.\/)?([^"'`]+?)\/?["'`]/.exec(text)?.[1] ?? 'dist', true);
}

/** The inputs of the config's one `key`, by the name of the file made from each, or null where they cannot be read. */
function inputsOf(text: string, key: string): Array<{ name: string; file: string }> | null {
  if ((text.match(new RegExp(`\\b${key}\\s*:`, 'g')) ?? []).length !== 1) return null;
  const value = new RegExp(`\\b${key}\\s*:\\s*(?:(["'\`][^"'\`]+["'\`])|\\[([^\\]]*)\\]|\\{([^}]*)\\})`).exec(text);
  if (value === null) return null;
  const list = (value[1] ?? value[2] ?? value[3])!.split(',').map((part) => part.trim()).filter(Boolean);
  const inputs = list.map((part) => {
    const [, name, file] = /^(?:["']?([^"'`:]+?)["']?\s*:\s*)?["'`]([^"'`]+)["'`]$/.exec(part) ?? [];
    return file === undefined || (name === undefined) !== (value[3] === undefined) ? null : { name: name ?? stem(file), file };
  });
  return inputs.length === 0 || inputs.includes(null) ? null : (inputs as Array<{ name: string; file: string }>);
}

const stem = (path: string) => basename(path).replace(/\.[^.]+$/, '');

/**
 * Whether the start script runs `node` on the file one of the config's inputs makes in `output`. With more
 * inputs than one, the build must be known to be for Node (`node`), and no input named as browser code.
 */
function startsOutput(cwd: string, text: string, key: 'input' | 'entry', output: string, node: boolean): boolean {
  const inputs = inputsOf(text, key);
  if (inputs === null || (inputs.length > 1 && (!node || inputs.some(({ name, file }) => BROWSER_INPUT.test(name) || BROWSER_INPUT.test(file))))) return false;
  try {
    const start = (JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { scripts?: { start?: unknown } }).scripts?.start;
    const file = /(?:^|\s)node\s+(?:-\S+\s+)*(?:\.\/)?([^\s&|;]+)/.exec(typeof start === 'string' ? start : '')?.[1];
    if (file === undefined || file === output) return file !== undefined;
    // A folder: the start script's file in it is the one made from an input.
    return file.startsWith(`${output}/`) && inputs.some(({ name }) => name === stem(file));
  } catch {
    return false;
  }
}

/** Whether `step`, a part of a build script in `cwd`, bundles the server with webpack, rollup or tsup. */
export function nodeBundlerStep(cwd: string): (step: string) => boolean {
  return (step) => webpackForNode(cwd, step) || rollupForNode(cwd, step) || tsupForNode(cwd, step);
}

/** The webpack, rollup or tsup (one that bundles dependencies) a build script runs where it cannot be told whether the bundle is the server's. */
export function unclearBundler(cwd: string, build: string): string | null {
  for (const part of build.split(' && ')) {
    if (nodeBundlerStep(cwd)(part)) continue;
    if (WEBPACK.test(part)) return 'webpack';
    if (ROLLUP.test(part)) return 'rollup';
    if (TSUP.test(part) && /\bnoExternal\s*:/.test(configText(cwd, part, 'tsup') ?? '')) return 'tsup';
  }
  return null;
}
