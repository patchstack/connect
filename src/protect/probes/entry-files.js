// The files a server's start entry runs: the entry, and the local files it loads by a literal relative
// specifier, a dynamic import() and require included. A bundler that splits its output leaves a small entry
// and puts the dependency code in chunks beside it, so what the entry holds says nothing about them.

const SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`](\.\.?\/[^"'`\n]+)["'`]/g;
const SCRIPT = /\.[cm]?js$/;
const MAX_FILES = 200;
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
