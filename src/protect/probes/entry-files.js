// The files a server's start entry runs: the entry, and the local files it loads by a literal relative
// specifier, a dynamic import() and require included. A bundler that splits its output leaves a small entry
// and puts the dependency code in chunks beside it, so what the entry holds says nothing about them.

import { PROBE_MAP_FILE } from './core.js';

const SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`](\.\.?\/[^"'`\n]+)["'`]/g;
/** What an `if` on NODE_ENV and nothing else guards, up to a specifier: its one statement, or its block so far. */
const NODE_ENV_IF = /[\n;{}][ \t]*if\s*\(\s*process\.env\.NODE_ENV\s*(===?|!==?)\s*["'](\w+)["']\s*\)\s*(?:\{[^{}]*|[^;{}\n]*)$/;
const SCRIPT = /\.[cm]?js$/;
export const MAX_FILES = 200;
const MAX_TOTAL = 64 * 1024 * 1024;

/**
 * Yields `{ file, size, text, entry }`, the entry first, nothing from node_modules. Stops at 200 files or
 * 64 MB, which an entry on its own may pass. A file loaded only where NODE_ENV has another value than
 * `nodeEnv` is left out; any other condition may hold, and does not leave one out. `fs` and `path` are Node's modules. Throws only for the entry.
 */
export function* entryFiles(fs, path, entry, nodeEnv) {
  const seen = new Set([entry]);
  const queue = [entry];
  let total = 0;
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    let size;
    let text;
    try {
      size = fs.statSync(file).size;
      if (i > 0 && total + size > MAX_TOTAL) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (i === 0) throw err;
      continue;
    }
    total += size;
    yield { file, size, text, entry: i === 0 };
    for (const { 1: specifier, index } of text.matchAll(SPECIFIER)) {
      if (seen.size >= MAX_FILES) break;
      const path0 = path.resolve(path.dirname(file), specifier.split(/[?#]/)[0]);
      const found = [path0, `${path0}.js`, `${path0}.cjs`, path.join(path0, 'index.js')].find((candidate) => SCRIPT.test(candidate) && fs.existsSync(candidate));
      if (found === undefined || seen.has(found) || /[\\/]node_modules[\\/]/.test(found)) continue;
      const guard = NODE_ENV_IF.exec(index > 1000 ? text.slice(index - 1000, index) : `\n${text.slice(0, index)}`);
      if (guard !== null && !guard[0].includes('*/') && (guard[1][0] === '=') !== (guard[2] === nodeEnv)) continue;
      seen.add(found);
      queue.push(found);
    }
  }
}

/** Runtimes and helpers bundlers put in their output. */
export const BUNDLER_RUNTIME = /__webpack_require__|__webpack_modules__|\b__commonJS\(|\b__toESM\(|\bgetDefaultExportFromCjs\b/;
/** A minified line. */
export const LONG_LINE = /^.{2000}/m;
const PACKAGE_SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`]([^."'`\n][^"'`\n]*)["'`]/g;
/** A line of a comment: bundlers keep those of the packages, whose examples import them. */
const COMMENT_LINE = /^\s*(?:\*(?!\/)|\/\/|\/\*(?!.*\*\/)).*$/gm;
const NOT_THE_APPS = ['@patchstack/connect', 'typescript'];
/** What builds a server into files of its own. Vite only where it is told to: most apps build their browser code with it. */
const BUNDLERS = /\b(?:rollup|webpack|rspack|esbuild|tsup|tsdown|rolldown|parcel|ncc|unbuild|pkgroll|microbundle|bun build|vite build\b[^"&|;]*--ssr)\b/;
/** Where a server is written rather than built: the project's top folder, or one of these. */
const SOURCE_ENTRY = /^(?:(?:src|server|app|api|lib|bin|backend)\/.*|[^/]+)$/;
/** The most code a server that imports no package is taken to have written itself. */
const OWN_CODE = 64 * 1024;

/**
 * Whether the files a start entry runs hold the app's dependencies or import them, where neither may show:
 * a minified bundle has no notes, and probes in node_modules say nothing about it. `add` takes each file of
 * `entryFiles`; `unseen` is then true where none imports a dependency and they are not plainly the app's own
 * code, in an app that has a bundler. `written` is true where the entry is the app's own source and imports one, however large it is: no
 * bundler's helper, nothing minified. `manifest` is the app's package.json, null where there is none, and `root` its folder.
 */
export function dependencyImports(path, isBuiltin, root, manifest) {
  // Not the development ones: a server's bundle can import its bundler in a branch production never takes.
  const names = new Set(['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((field) => Object.keys(manifest?.[field] ?? {})).filter((name) => !NOT_THE_APPS.includes(name)));
  // Without a bundler the files are as the app wrote them, whatever they load by a computed name. Where no
  // package.json says, they were copied without node_modules, as a bundle is.
  const bundles = manifest === null || BUNDLERS.test(JSON.stringify([manifest.scripts, manifest.dependencies, manifest.devDependencies]));
  let external = false;
  // A package package.json does not list: one another package brought, or an optional one a bundle asks for.
  let unlisted = false;
  let files = 0;
  let size = 0;
  let source = true;
  let minified = false;
  let bundled = false;
  return {
    add(part) {
      files++;
      size += part.size;
      if (part.entry && !SOURCE_ENTRY.test(path.relative(root, part.file).split(path.sep).join('/'))) source = false;
      bundled ||= BUNDLER_RUNTIME.test(part.text);
      minified ||= LONG_LINE.test(part.text);
      for (const [, specifier] of part.text.replace(COMMENT_LINE, '').matchAll(PACKAGE_SPECIFIER)) {
        const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
        // `#…` is the app's own `imports` map, which a bundler resolves.
        if (names.has(name) || specifier.startsWith('#')) external = true;
        else if (!NOT_THE_APPS.includes(name) && !isBuiltin(specifier)) unlisted = true;
      }
    },
    external: () => external,
    written: () => external && source && !minified && !bundled,
    unseen: () => bundles && !external && files < MAX_FILES && !((source || unlisted) && !minified && size < OWN_CODE),
  };
}

/**
 * Framework internals, left without probes unless `include` names them: they are a large share of a server
 * build (most of the modules of a Next.js build are `next/dist`) and are rarely where an advisory's fix lands.
 */
export const FRAMEWORK_PACKAGES = ['next', 'react', 'react-dom', 'react-server-dom-webpack', 'react-server-dom-turbopack', 'scheduler', '@swc/helpers', 'styled-jsx'];

/** Where a file's code starts in a bundle: esbuild's note, or webpack's module id with the function it opens (after a colon, or as a method since 5.114). */
const FILE_START = /^\/\/ (\S.*)$|^\/\*{3}\/ ?["'](\.\/[^"'\n]+)["']:?\s*(?:(?:\/\*[\s\S]*?\*\/|\/\/.*)\s*)*\(?(?:function\s*)?\([^)]*\)\s*(?:=>\s*)?\{/gm;
const TRIVIAL_BODY = '(?!\\s*(?:return\\b[^()\\n]*;?\\s*)?\\})';
/** A function that would carry a probe: one that does more than return a value it was given (`isTrivial` in src/probes/transform.ts). */
const PROBE_WORTHY = new RegExp([
  `(?:\\bfunction\\b[^(]*\\([^)]*\\)|=>)\\s*\\{${TRIVIAL_BODY}`,
  '=>\\s*[^\\s{(;,][^\\n;,]*[\\w$\\])]\\(',
  `^\\s+(?:static |async |get |set |\\*)*#?(?!(?:if|for|while|switch|catch|with)\\b)[\\w$]+\\([^()]*\\) \\{${TRIVIAL_BODY}`,
].join('|'), 'm');

/**
 * Nuxt's own code in the app (NuxtLink, its error pages) and the packages it always builds in with it. Its Vite
 * build runs before Nitro's, which the probes are in and which takes the result as the app's own code. Nitro
 * notes these files only where Nuxt's cache was there, so the same app would pass on its first build alone.
 */
const NUXT_APP = /(?:^|\/)node_modules\/nuxt\/dist\/(?:app|head|pages)\//;
const BUILT_WITH_NUXT = ['nuxt', '@unhead/vue', 'mocked-exports', 'std-env'];

/** The packages whose code a bundler's notes place in this file, where that code has functions a probe goes in. */
export function notedPackages(text) {
  const starts = [...text.matchAll(FILE_START)];
  const nuxt = starts.some((start) => NUXT_APP.test(start[1] ?? start[2]));
  const names = new Set();
  starts.forEach((start, i) => {
    const file = start[1] ?? start[2];
    const name = /^(?!\.)((?:@[^/]+\/)?[^/]+)\//.exec(file.slice(file.lastIndexOf('node_modules/') + 13))?.[1];
    if (!file.includes('node_modules/') || name === undefined || names.has(name) || NOT_THE_APPS.includes(name) || FRAMEWORK_PACKAGES.includes(name)) return;
    if (nuxt && BUILT_WITH_NUXT.includes(name)) return;
    if (PROBE_WORTHY.test(text.slice(start.index + start[0].length, starts[i + 1]?.index))) names.add(name);
  });
  return [...names];
}

/**
 * Whether the build that wrote `file` was told to leave packages without probes: the nearest probe map, in its
 * folder or up to five above it (as the runtime looks), says so. One an older version wrote says nothing.
 */
export function narrowedBuild(fs, path, file) {
  let dir = path.dirname(file);
  for (let i = 0; i < 6; i++, dir = path.dirname(dir)) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, PROBE_MAP_FILE), 'utf8'))?.narrowed === true;
    } catch (error) {
      if (error?.code !== 'ENOENT') return false;
    }
  }
  return false;
}

/** Whether the app's `probes instrument` step names fewer packages than all, so that code without probes can be meant. */
export function narrowStep(manifest) {
  const steps = Object.values(manifest?.scripts ?? {}).flatMap((script) => String(script).split('&&')).filter((part) => /probes\s+instrument\b/.test(part));
  return steps.some((step) => /--exclude\b/.test(step) || (/--include\b/.test(step) && !/--include[= ]\s*["']?(?:[^"'\s]*,)?\*(?=[,"'\s]|$)/.test(step)));
}
