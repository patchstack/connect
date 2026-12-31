// The edge build's `entry-requests.js` (see `scripts/build-edge.mjs`): the same exports, none of the code.
// An edge function's entry takes a fetch `Request`; there, `fetch(handler)` and `probeRequest()` are the seams.
export const entryRequests = () => null;
export const entryRequest = () => null;
export const nodeRequest = () => null;
export const holdEntryRequests = () => () => {};
