// The edge build's `server-seam.js` (see `scripts/build-edge.mjs`): the same export, none of the code.
// An edge runtime has no Node HTTP server; there, `fetch(handler)` and `probeRequest()` are the seams.
export function installNodeServerSeam() {
  return false;
}
