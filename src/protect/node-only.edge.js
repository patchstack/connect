// What the edge build (`scripts/build-edge.mjs`) puts in place of every Node-only module: a module with
// none of their exports, so each import site checks that what it needs is there. It does not throw on
// import: a bundler that wraps it again (esbuild before 0.28.2) throws only on the first import and hands
// back an empty module on every later one. A file rather than a virtual module, and one value, so the chunk
// it lands in maps to a real source.
export const available = false;
