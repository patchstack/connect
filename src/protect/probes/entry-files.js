// The files a server's start entry runs: the entry, and the local files it loads by a literal relative
// specifier, a dynamic import() and require included. A bundler that splits its output leaves a small entry
// and puts the dependency code in chunks beside it, so what the entry holds says nothing about them.

const SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`](\.\.?\/[^"'`\n]+)["'`]/g;
const SCRIPT = /\.[cm]?js$/;
export const MAX_FILES = 200;
const MAX_TOTAL = 64 * 1024 * 1024;

/**
 * Yields `{ file, size, text, entry }`, the entry first, nothing from node_modules. Stops at 200 files or
 * 64 MB, which an entry on its own may pass. `fs` and `path` are Node's modules. Throws only for the entry.
 */
export function* entryFiles(fs, path, entry) {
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
    for (const [, specifier] of text.matchAll(SPECIFIER)) {
      if (seen.size >= MAX_FILES) break;
      const path0 = path.resolve(path.dirname(file), specifier.split(/[?#]/)[0]);
      const found = [path0, `${path0}.js`, `${path0}.cjs`, path.join(path0, 'index.js')].find((candidate) => SCRIPT.test(candidate) && fs.existsSync(candidate));
      if (found === undefined || seen.has(found) || /[\\/]node_modules[\\/]/.test(found)) continue;
      seen.add(found);
      queue.push(found);
    }
  }
}

/** A minified line. */
export const LONG_LINE = /^.{2000}/m;
const PACKAGE_SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`]([^."'`\n][^"'`\n]*)["'`]/g;
/** A line of a comment: bundlers keep those of the packages, whose examples import them. */
const COMMENT_LINE = /^\s*(?:\*(?!\/)|\/\/|\/\*(?!.*\*\/)).*$/gm;
const NOT_THE_APPS = ['@patchstack/connect', 'typescript'];
const BUNDLERS = /\b(?:rollup|webpack|rspack|esbuild|tsup|tsdown|rolldown|vite|parcel|ncc|unbuild|bun build)\b/;
/** Where a server is written rather than built: the project's top folder, or one of these. */
const SOURCE_ENTRY = /^(?:(?:src|server|app|api|lib|bin|backend)\/.*|[^/]+)$/;
/** The most code a server that imports no package is taken to have written itself. */
const OWN_CODE = 64 * 1024;

/**
 * Whether the files a start entry runs hold the app's dependencies or import them, where neither may show:
 * a minified bundle has no notes, and probes in node_modules say nothing about it. `add` takes each file of
 * `entryFiles`; `unseen` is then true where none imports a dependency and they are not plainly the app's own
 * code. `manifest` is the app's package.json, null where there is none, and `root` its folder.
 */
export function dependencyImports(path, isBuiltin, root, manifest) {
  // Not the development ones: a server's bundle can import its bundler in a branch production never takes.
  const names = new Set(['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap((field) => Object.keys(manifest?.[field] ?? {})).filter((name) => !NOT_THE_APPS.includes(name)));
  // An app that lists none and runs no bundler has none to look for.
  const some = manifest === null || names.size > 0 || BUNDLERS.test(JSON.stringify([manifest.scripts, manifest.devDependencies]));
  let external = false;
  // A package package.json does not list: one another package brought, or an optional one a bundle asks for.
  let unlisted = false;
  let files = 0;
  let size = 0;
  let source = true;
  let minified = false;
  return {
    add(part) {
      files++;
      size += part.size;
      if (part.entry && !SOURCE_ENTRY.test(path.relative(root, part.file).split(path.sep).join('/'))) source = false;
      minified ||= LONG_LINE.test(part.text);
      for (const [, specifier] of part.text.replace(COMMENT_LINE, '').matchAll(PACKAGE_SPECIFIER)) {
        const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
        // `#…` is the app's own `imports` map, which a bundler resolves.
        if (names.has(name) || specifier.startsWith('#')) external = true;
        else if (!NOT_THE_APPS.includes(name) && !isBuiltin(specifier)) unlisted = true;
      }
    },
    external: () => external,
    unseen: () => some && !external && files < MAX_FILES && !((source || unlisted) && !minified && size < OWN_CODE),
  };
}
