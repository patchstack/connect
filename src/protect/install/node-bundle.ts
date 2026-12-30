// webpack and rollup steps that bundle the server for Node.
//
// esbuild and ncc say so on the command line (`--platform=node`, `ncc build`). webpack and rollup mostly say
// it in their config, so the config is read as text, never run: a step counts only where the command or
// config clearly targets Node and nothing in the same config builds for the browser. Such a bundle carries
// the files as they are when it runs, so `probes instrument` has to run before it.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const EXTENSIONS = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'];
const WEBPACK = /(?:^|[\s;&|(/])webpack(?:-cli)?(?=\s|$)(?!\s+(?:serve|watch)\b)/;
const ROLLUP = /(?:^|[\s;&|(/])rollup(?=\s|$)/;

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

/** A rollup step whose config resolves packages for Node and leaves Node's built-ins out, with no browser output. */
function rollupForNode(cwd: string, step: string): boolean {
  if (!ROLLUP.test(step)) return false;
  const text = configText(cwd, step, 'rollup');
  if (text === null) return false;
  const browser = /\bformat\s*:\s*["'](?:iife|umd)["']/.test(text) || /\bbrowser\s*:\s*true\b/.test(text)
    || /exportConditions\s*:\s*\[[^\]]*["']browser["']/.test(text);
  const node = /exportConditions\s*:\s*\[[^\]]*["']node["']/.test(text) || /\bbuiltinModules\b/.test(text);
  return node && !browser;
}

/** Whether `step`, a part of a build script in `cwd`, bundles the server with webpack or rollup. */
export function nodeBundlerStep(cwd: string): (step: string) => boolean {
  return (step) => webpackForNode(cwd, step) || rollupForNode(cwd, step);
}

/** The webpack or rollup a build script runs where it cannot be told whether the bundle is the server's. */
export function unclearBundler(cwd: string, build: string): string | null {
  for (const part of build.split(' && ')) {
    if (nodeBundlerStep(cwd)(part)) continue;
    if (WEBPACK.test(part)) return 'webpack';
    if (ROLLUP.test(part)) return 'rollup';
  }
  return null;
}
