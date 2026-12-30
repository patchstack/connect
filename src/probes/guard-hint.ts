// `probes-guard-hint.cjs`: names the guard's load-time hooks (`probes-guard.cjs`) for a file tracer (Vercel's
// and Netlify's nft), which follows the ES module protect build's `import()` of this file and the
// `require.resolve` here, then the `typescript` the hooks require. A bundler stops here: esbuild leaves
// `require.resolve` alone, and webpack folds the `typeof __webpack_require__` and never reads the line.
// Nothing runs this on Node 22.3 and later (`src/protect/probes/load.js`).
declare const __webpack_require__: unknown;

let hooks: string | null = null;
if (typeof __webpack_require__ !== 'function') {
  try {
    hooks = require.resolve('./probes-guard.cjs');
  } catch {
    // Not beside this file.
  }
}

export { hooks };
