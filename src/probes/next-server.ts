// The request seam for Node HTTP servers, as an entry of its own (`@patchstack/connect/probes/next-server`)
// for a Next.js app's `instrumentation.ts`, and for any other app that installs it from its own code.
//
// Next.js handles each request in promise continuations and catches what its handlers throw, rendering
// its own 500 page or closing an upgrade socket. The seam (see `protect/probes/server-seam.js`) runs every
// request and upgrade as a probe request whose handler awaits what it starts, and answers a block with 403
// the moment it happens. Nothing in it is specific to Next.js. It patches the servers' prototype `emit`,
// which a server created earlier also uses, so it works installed after Next.js has opened its server.
import * as http from 'node:http';
import * as https from 'node:https';
import { refuseResponse as refuseRequest, refuseUpgrade } from '../protect/probes/refuse.js';
import { installNodeServerSeam as installSeam } from '../protect/probes/server-seam.js';

export { refuseRequest, refuseUpgrade };

/**
 * Install the seam on Node's HTTP and HTTPS servers. Safe to call more than once. Every request and
 * upgrade those servers receive afterwards runs as a probe request.
 */
export function installNodeServerSeam(): boolean {
  return installSeam({ http, https });
}

/** The same seam, under the name it had when only Next.js installed it. */
export const installNextServerSeam = installNodeServerSeam;
