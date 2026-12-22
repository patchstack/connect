// What the edge build (`scripts/build-edge.mjs`) puts in place of every Node-only module: importing it
// fails, which is what the runtime's fallbacks for a missing filesystem expect. A file rather than a
// virtual module, so the chunk it lands in maps to a real source.
throw new Error('[patchstack] this module is Node-only and unavailable on an edge runtime');
