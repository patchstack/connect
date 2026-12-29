// The Node surfaces as the egress guard loads them (see `egress.js`), where the runtime has a module they
// patch: a module of its own, so what loads then is code and not only a list of names.
import { patchHttpModule, patchSocketConnect, selfCallTest } from './egress-node.js';

/** The functions of `egress-node.js` the egress guard calls. */
export const nodeKit = Object.freeze({ patchHttpModule, patchSocketConnect, selfCallTest });
