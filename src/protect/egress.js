// Egress guard MECHANISM only. Wraps the app's outbound calls so they can be screened; the
// block DECISION is delegated to a caller-supplied `shouldBlock` predicate (which the runtime
// builds from egress-phase rules — see defaults.js). No policy is hardcoded here.
// WinterCG-first: always wraps the global `fetch` (Node, Workers, Bun, Deno). On Node it
// ALSO patches `node:http`/`node:https` so outbound calls made via those modules (axios, got,
// the raw http client, …) — which never touch `fetch` — are screened too.

/**
 * @param {{ shouldBlock: (url:string, host:string|null, method:string)=>boolean,
 *           onBlock?: (info:{url:string,host:string|null,method:string})=>void,
 *           onWarning?: (message:string)=>void,
 *           dnsScreen?: boolean,
 *           lookup?: Function }} opts
 * @returns {Promise<() => void>} uninstall (removes this screen; the last one out restores the patched surfaces)
 */
import { noteUnscreened } from './unscreened-fetch.js';
import { notify } from './notify.js';
import { HEADER_NAME } from './rules/contract.js';
import { originWithHost, parseCredentialOrigins, restrictedCredentials } from './credential-origins.js';

// fetch and node:http(s) are process-wide, so the guard on them is too: one wrapper per surface, shared
// by every protection in the process (including another copy of this package), each registering its own
// screen. A call is refused when any registered screen refuses it. Keyed on a global symbol so that two
// copies of this module share one registry rather than each deciding the other's wrapper is enough.
const REGISTRY = Symbol.for('patchstack.connect.egress-guard');

function egressRegistry() {
  const existing = globalThis[REGISTRY];
  if (existing && existing.screens instanceof Set && existing.surfaces instanceof Map) return existing;
  const created = { screens: new Set(), surfaces: new Map() };
  Object.defineProperty(globalThis, REGISTRY, { value: created, configurable: true, writable: true });
  return created;
}

export const refusal = (host) => new Error(`Patchstack blocked an outbound request to a disallowed address: ${host}`);
// Named through a variable, like the other builtins here, so an edge bundle never has to resolve it.
const OS_MODULE = 'node:os';
const NET_MODULE = 'node:net';

// The destination of a fetch call whose arguments `Request` would not accept, when one can be read: a
// URL string, a URL object, or an object carrying `url`/`href`. Null when there is no parseable URL.
function readableDestination(input, init) {
  try {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input?.url ?? input?.href;
    if (typeof raw !== 'string' && !(raw instanceof URL)) return null;
    const url = new URL(String(raw)).href;
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    return { url, method };
  } catch {
    return null;
  }
}

// Whether the body a fetch call carries can be read again after the call is made: a string, bytes, form
// fields or a blob given in `init`, or no body at all. A stream is read once, and a caller's own Request
// gives its body up to whichever Request is built from it.
function bodyCanBeSentAgain(input, init) {
  const body = init?.body;
  if (body !== undefined && body !== null) {
    return (
      typeof body === 'string' ||
      body instanceof URLSearchParams ||
      body instanceof ArrayBuffer ||
      ArrayBuffer.isView(body) ||
      (typeof Blob === 'function' && body instanceof Blob) ||
      (typeof FormData === 'function' && body instanceof FormData)
    );
  }
  if (input === null || typeof input !== 'object' || input instanceof URL) return true;
  return input.body === undefined || input.body === null;
}

// Asks every screen, so each one reports its own refusal, then answers whether any refused.
export function anyRefuses(screens, url, host, method) {
  let refused = false;
  for (const screen of screens) {
    if (screen.block(url, host, method)) refused = true;
  }
  return refused;
}

// Subresource Integrity, which Fetch applies to the final response of a redirect chain only. The
// algorithms Fetch knows, weakest first; a token naming any other algorithm is ignored.
const INTEGRITY_ALGORITHMS = new Map([
  ['sha256', 'SHA-256'],
  ['sha384', 'SHA-384'],
  ['sha512', 'SHA-512'],
]);
const INTEGRITY_RANK = ['sha256', 'sha384', 'sha512'];

// The tokens of the strongest algorithm named in a request's integrity metadata (SRI "parse
// metadata", then "get the strongest metadata from set"). Tokens are separated by ASCII whitespace,
// each `alg-digest` with optional `?options`, which are ignored. Empty when no token names a known
// algorithm, and then nothing is checked.
function strongestIntegrity(metadata) {
  const tokens = [];
  for (const item of String(metadata ?? '').split(/[\t\n\f\r ]+/)) {
    const expression = item.split('?', 1)[0];
    const dash = expression.indexOf('-');
    const alg = (dash < 0 ? expression : expression.slice(0, dash)).toLowerCase();
    if (!INTEGRITY_ALGORITHMS.has(alg)) continue;
    tokens.push({ alg, digest: dash < 0 ? '' : expression.slice(dash + 1) });
  }
  const strongest = Math.max(-1, ...tokens.map((t) => INTEGRITY_RANK.indexOf(t.alg)));
  return tokens.filter((t) => INTEGRITY_RANK.indexOf(t.alg) === strongest);
}

// A digest as written in metadata, in the form compared: base64url read as base64, padding dropped.
const comparableDigest = (digest) => digest.replace(/={1,2}$/, '').replace(/-/g, '+').replace(/_/g, '/');

const integrityFailure = (cause) => new TypeError('fetch failed', { cause });

// Fetch's integrity check on a response: its whole body is read before the response is handed back,
// and a body that matches none of the strongest digests, or no body at all, is a network error.
// The bytes are read from a clone, and the response itself is handed back as the underlying fetch
// made it, so its url, type, read-only headers and body behave as they would without the guard; the
// body is held in memory twice until the caller reads it. Every hop went out without the caller's
// integrity, so a runtime without Web Crypto refuses rather than return an unchecked body.
async function checkIntegrity(response, tokens, signal) {
  if (tokens.length === 0) return response;
  const discard = () => void response.body?.cancel().catch(() => {});
  const subtle = globalThis.crypto?.subtle;
  if (typeof subtle?.digest !== 'function') {
    discard();
    throw integrityFailure(new Error('integrity check failed: Web Crypto is not available'));
  }
  if (response.body === null || response.body === undefined) {
    throw integrityFailure(new Error('integrity check failed: the response has no body'));
  }
  let actual;
  try {
    const bytes = await response.clone().arrayBuffer();
    const digest = new Uint8Array(await subtle.digest(INTEGRITY_ALGORITHMS.get(tokens[0].alg), bytes));
    let binary = '';
    for (const byte of digest) binary += String.fromCharCode(byte);
    actual = btoa(binary).replace(/=+$/, '');
  } catch (error) {
    discard();
    if (signal?.aborted) throw signal.reason ?? error;
    throw integrityFailure(error);
  }
  if (!tokens.some((t) => comparableDigest(t.digest) === actual)) {
    discard();
    throw integrityFailure(new Error('integrity mismatch'));
  }
  return response;
}

// How much of a referrer a Referer sends: none, the origin (ending in its "/" path), or more.
const referrerRank = (referrer) => (referrer === null ? 0 : new URL(referrer).pathname === '/' && !new URL(referrer).search ? 1 : 2);

// Referrer Policy (https://w3c.github.io/webappsec-referrer-policy/). Each hop the guard follows is a
// request of its own, so the referrer Fetch would send on a redirect is worked out here and handed to
// the underlying fetch, which can then only send that much or less. Where Node's fetch sends less than
// the standard, the guard sends that less too: the value is carried to the next hop, and a hop must
// never send more than the same chain would natively.
const REFERRER_POLICIES = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'same-origin',
  'origin',
  'strict-origin',
  'origin-when-cross-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
]);

// "Parse a referrer policy from a Referrer-Policy header": the last token that names a policy wins,
// and tokens naming none are ignored. Empty when no token names a policy, which leaves the request's own.
// Tokens are trimmed of HTTP whitespace, as the standard says, or with `loose` of any whitespace, as
// Node's fetch trims them.
export function referrerPolicyFromHeader(value, loose = false) {
  let policy = '';
  for (const item of String(value ?? '').split(',')) {
    const token = loose ? item.trim() : item.replace(/^[\t ]+|[\t ]+$/g, '');
    if (REFERRER_POLICIES.has(token)) policy = token;
  }
  return policy;
}

// The policies a request may now carry after a redirect whose Referrer-Policy header is `value`, given
// those it may carry before it. The header is read as the standard parses it and as Node's fetch does;
// each reading that names no policy leaves the earlier ones. Where the readings differ, every policy
// either could leave is kept until a later redirect names one both agree on, so each hop can send the
// least any of them sends, as a reading that ties on one hop can send more on a later one.
export function referrerPoliciesAfterRedirect(policies, value) {
  const next = new Set();
  for (const named of [referrerPolicyFromHeader(value), referrerPolicyFromHeader(value, true)]) {
    if (named) next.add(named);
    else for (const policy of policies) next.add(policy);
  }
  return next;
}

// The least Referer any of `policies` sends from `referrer` to `destination`, with the policy that
// sends it; the first in order on a tie.
export function leastReferrer(referrer, policies, destination) {
  let least;
  for (const policy of policies) {
    const sent = referrer === null ? null : requestReferrer(referrer, policy, destination);
    if (least === undefined || referrerRank(sent) < referrerRank(least.sent)) least = { policy, sent };
  }
  return least;
}

// "Is URL potentially trustworthy", as Fetch's downgrade checks use it. `broad` also trusts the
// localhost names some Node versions trust (a trailing dot, or "localhost." anywhere in the host); it is
// used for the referrer, where trusting more means sending less.
function potentiallyTrustworthy(url, broad = false) {
  if (url.href === 'about:blank' || url.href === 'about:srcdoc') return true;
  if (url.protocol === 'data:' || url.protocol === 'file:') return true;
  if (url.protocol === 'https:' || url.protocol === 'wss:') return true;
  const host = url.hostname;
  if (/^127(?:\.\d{1,3}){3}$/.test(host) || host === '[::1]' || host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  return broad && host.includes('localhost.');
}

// "Determine request's referrer": the Referer a request with this referrer and policy sends to
// `destination`, or null for none, capped at what Node's fetch sends (noted per policy). A referrer of
// "about:client" or "" is none, since a server runtime has no client to stand in for it. Only an
// http(s) referrer is sent; any other is treated as none.
export function requestReferrer(referrer, policy, destination) {
  let source;
  let target;
  try {
    source = new URL(String(referrer));
    target = new URL(String(destination));
  } catch {
    return null;
  }
  if (source.protocol !== 'http:' && source.protocol !== 'https:') return null;
  source.username = '';
  source.password = '';
  source.hash = '';
  const origin = `${source.protocol}//${source.host}/`;
  const full = source.href.length > 4096 ? origin : source.href;
  const sameOrigin = source.origin === target.origin;
  const downgrade = potentiallyTrustworthy(source, true) && !potentiallyTrustworthy(target);
  switch (policy) {
    case 'no-referrer':
      return null;
    case 'origin':
      return origin;
    case 'unsafe-url':
      return full;
    case 'strict-origin':
      return downgrade ? null : origin;
    // The standard sends the full referrer to the same origin under these three. Node's fetch never
    // finds a referrer same-origin under the first two, and Node 22 sends the third's origin only.
    case 'same-origin':
      return null;
    case 'origin-when-cross-origin':
      return origin;
    case 'no-referrer-when-downgrade':
      return downgrade ? null : origin;
    default: // strict-origin-when-cross-origin, and the empty policy that defaults to it
      return sameOrigin ? full : downgrade ? null : origin;
  }
}

// The options a caller's own Request carries that native `follow` applies to every hop, with their
// default values, which are left out. A URL string takes them from `init`, which every hop is already
// sent with. The referrer is handled on its own.
const REQUEST_HOP_OPTIONS = { cache: 'default', credentials: 'same-origin', keepalive: false, mode: 'cors' };

// The RequestInit members Fetch reads. An init with none of them set leaves a copied Request as it was.
const REQUEST_INIT_MEMBERS = [
  'method', 'headers', 'body', 'referrer', 'referrerPolicy', 'mode', 'credentials', 'cache', 'redirect',
  'integrity', 'keepalive', 'signal', 'window', 'duplex', 'priority', 'dispatcher',
];
const initIsEmpty = (init) =>
  init === null || init === undefined || REQUEST_INIT_MEMBERS.every((key) => init[key] === undefined);

// Whether this runtime's Request keeps the referrer of a Request it copies. Node 24's does not, so its
// fetch sends no Referer for a caller's Request; Node 22 keeps it.
let copyKeepsReferrer;
function requestCopyKeepsReferrer() {
  if (copyKeepsReferrer === undefined) {
    try {
      copyKeepsReferrer =
        new Request(new Request('http://referrer.invalid/', { referrer: 'http://referrer.invalid/from' })).referrer ===
        'http://referrer.invalid/from';
    } catch {
      copyKeepsReferrer = false;
    }
  }
  return copyKeepsReferrer;
}

// The credential headers taken off a redirect to another origin with none configured: Fetch's own, and
// `x-api-key`, the API key header most services read.
export const DEFAULT_REDIRECT_CREDENTIALS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'];
// Fetch's request-body-header names, plus content-length, dropped when a redirect turns the request into a GET.
const REQUEST_BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
];

export function credentialHeaderNames(names = []) {
  if (!Array.isArray(names)) throw new TypeError('redirectSensitiveHeaders must be a list of HTTP header names');
  const headers = new Set();
  for (const name of names) {
    if (typeof name !== 'string' || HEADER_NAME.exec(name)?.[0] !== name) {
      throw new TypeError('redirectSensitiveHeaders must contain only HTTP header names');
    }
    headers.add(name.toLowerCase());
  }
  return headers;
}

// The guard's Node surfaces (`egress-node.js`), loaded once where the runtime has a module they patch.
let nodeSurfaces = null;
function loadNodeSurfaces() {
  nodeSurfaces ??= import('./egress-node-kit.js').then((kit) => {
    // An edge build's stand-in for the kit has no exports.
    if (!kit.nodeKit) throw new Error('no Node surfaces');
    return kit.nodeKit;
  }).catch((error) => {
    nodeSurfaces = null;
    throw error;
  });
  return nodeSurfaces;
}

export async function installEgressGuard({
  shouldBlock, onBlock, onSkip, onWarning, dnsScreen = true, lookup, allowHosts, redirectSensitiveHeaders,
  egressCredentialOrigins, sockets = false,
} = {}) {
  if (typeof shouldBlock !== 'function') return () => {};
  const sensitiveHeaders = credentialHeaderNames(redirectSensitiveHeaders);
  const credentialOrigins = parseCredentialOrigins(egressCredentialOrigins);
  const exempt = new Set((allowHosts ?? []).map((h) => String(h).toLowerCase()));
  // A runtime that says it is Node has the modules the Node surfaces patch: they load beside the builtins
  // awaited below rather than after them. Elsewhere they load only once one of those modules has.
  if (typeof globalThis.process?.versions?.node === 'string') loadNodeSurfaces().catch(() => {});

  // Calls to the application's own server are never refused (see selfCallTest). Credentials are still
  // taken off a redirect that leaves for another origin: that happens wherever the call goes.
  let isSelfCall = null;
  try {
    const os = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ OS_MODULE);
    let net = null;
    try {
      net = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ NET_MODULE);
    } catch {
      net = null;
    }
    isSelfCall = (await loadNodeSurfaces()).selfCallTest(os, net);
  } catch {
    isSelfCall = null;
  }
  const block = (url, host, method) => {
    if (isSelfCall !== null && isSelfCall(url, host)) return false;
    if (!shouldBlock(url, host, method)) return false;
    // Reported AFTER the decision and contained, because this call sits between deciding to block and
    // saying so. An escaping throw would replace a controlled block with the callback's exception, which
    // hands the enforcement outcome to reporting code — the inverse of what a block is for.
    notify(onBlock, { url, host, method }, 'onEgressBlock');
    return true;
  };

  // DNS resolution, shared by the fetch wrapper and the node http path. Instead of trusting the
  // hostname, resolve it and check the resolved address(es).
  //
  // What the node path establishes is about the resolutions it PERFORMS: when the injected resolver is
  // the one a connection resolves through, the socket gets the addresses that were screened and there
  // is no time-of-check/use gap. It is not a property of the module path as a whole, and this code
  // cannot tell which calls it holds for: an agent can hold its own resolver, a transport can connect
  // without consulting ours, and a keep-alive agent — which the stock global agent is — can reuse a
  // socket that was connected before any of this ran. So the guarantee is stated for what it covers
  // and claimed for nothing else.
  //
  // On fetch we can't pin at all without a custom undici dispatcher, so we screen the resolution and a
  // re-resolve at connect is a residual window.
  // Needs node:dns + node:net; absent on edge runtimes, where the hostname rules still apply.
  let screen = null;
  if (dnsScreen) {
    try {
      const resolveLookup = lookup ?? (await import('node:dns')).lookup;
      const { isIP } = await import('node:net');
      if (typeof resolveLookup === 'function' && typeof isIP === 'function') {
        screen = { lookup: resolveLookup, isIP, isExempt: (h) => exempt.has(String(h).toLowerCase()) };
      }
    } catch {
      screen = null; // no node:dns/net here — skip, hostname rules still apply
    }
  }

  // Coverage for the FETCH pre-screen below, its only caller. A resolver that is unavailable or fails
  // there means the call goes out screened by hostname and not by address — a real (if rare) hole, so it
  // is reported through onSkip rather than passed over. Still fail-open: a broken resolver must not take
  // the app's outbound traffic down.
  //
  // The node path does not come through here. Its resolver IS the connection's, so a failure there is
  // forwarded and nothing connects — no bypass, and nothing owed to this accounting.
  const skip = (reason, detail) => notify(onSkip, { phase: 'egress', reason, detail }, 'onSkip');

  // The fetch pre-screen: true when a hostname resolves to a disallowed address. Fail-open, so any
  // resolver error is false — and reported, since the call then goes out unscreened by address.
  const resolvesToDisallowed = (url, host, method) =>
    new Promise((resolve) => {
      if (!screen) {
        // No node:dns/net here (edge runtime) or screening disabled — hostname rules only.
        if (host && dnsScreen) skip('resolver-unavailable', { host });
        return resolve(false);
      }
      if (!host || screen.isIP(host) !== 0 || screen.isExempt(host)) return resolve(false);
      try {
        screen.lookup(host, { all: true }, (err, addresses) => {
          if (err || !Array.isArray(addresses)) { skip('resolver-failed', { host }); return resolve(false); }
          const record = outboundRecord(registry);
          for (const a of addresses) {
            const ip = a && typeof a === 'object' ? a.address : a;
            if (ip && block(url, ip, method)) return resolve(true);
            // Only an address that passed, and only for the name it was resolved for: the record may be
            // shared by the calls in flight, and a refused address must never count as checked.
            if (ip && record) record.addresses.add(checkedKey(host, ip));
          }
          resolve(false);
        });
      } catch {
        skip('resolver-failed', { host });
        resolve(false);
      }
    });

  const registry = egressRegistry();
  const own = {
    block, prescreen: resolvesToDisallowed, dns: screen, skip, sensitiveHeaders, credentialOrigins, sockets: sockets === true,
  };
  registry.screens.add(own);

  // The outbound calls this guard makes (fetch, node:http/https) run in a context the socket screen below
  // recognises, so the connection a call opens is screened, and pinned, where the client resolves the name
  // itself: Node's fetch connects without consulting the pre-screen's resolution, so without this a name
  // could resolve to a public address for the screen and to an internal one for the socket.
  if (registry.context === undefined) registry.context = await outboundContext();

  // 1. global fetch — synchronous install, so it's active the instant this returns (no startup race).
  const originalFetch = globalThis.fetch;
  if (credentialOrigins.size && originalFetch?.__patchstackGuarded && !originalFetch.__patchstackCredentialOrigins) {
    notify(onWarning, '[patchstack] An earlier Connect Fetch guard does not apply egressCredentialOrigins. Use one Connect version throughout the process.', 'onWarning');
  }
  if (
    sensitiveHeaders.size > 0 &&
    typeof originalFetch === 'function' &&
    originalFetch.__patchstackGuarded &&
    !originalFetch.__patchstackRedirectCredentials &&
    typeof onWarning === 'function'
  ) {
    onWarning(
      '[patchstack] redirectSensitiveHeaders is not applied: an earlier copy of @patchstack/connect in this ' +
        'process installed the Fetch guard, and it strips only its own fixed credential headers on ' +
        'cross-origin redirects. Use one Connect version throughout the process.',
    );
  }
  if (typeof originalFetch === 'function' && !originalFetch.__patchstackGuarded) {
    const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
    const MAX_REDIRECTS = 20;
    const MAX_REPLAY_BODY_BYTES = 1024 * 1024;

    // Reads a request body into memory, up to the replay limit. `own` reads the body of a Request this
    // guard built for itself and never sends; otherwise a clone is read, because the Request is on its way out.
    const captureReplayBody = (request, own = false) => {
      if (request.method === 'GET' || request.method === 'HEAD' || !request.body) {
        return { result: Promise.resolve({ body: undefined, tooLarge: false }), cancel() {} };
      }

      let reader;
      try {
        reader = (own ? request : request.clone()).body?.getReader();
      } catch {
        reader = null;
      }
      if (!reader) {
        return { result: Promise.resolve({ body: undefined, tooLarge: true }), cancel() {} };
      }

      let cancelled = false;
      const result = (async () => {
        const chunks = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done || cancelled) break;
            total += value.byteLength;
            if (total > MAX_REPLAY_BODY_BYTES) {
              void reader.cancel().catch(() => {});
              return { body: undefined, tooLarge: true };
            }
            chunks.push(value);
          }
          if (cancelled) return { body: undefined, tooLarge: false };
          const body = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            body.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return { body, tooLarge: false };
        } catch {
          return { body: undefined, tooLarge: true };
        } finally {
          reader.releaseLock();
        }
      })();

      return {
        result,
        cancel() {
          cancelled = true;
          void reader.cancel().catch(() => {});
        },
      };
    };

    // Not awaited: a framework's fetch beneath (Next.js caching a GET) can hand back one branch of a teed
    // body, and cancelling one branch settles only once the other is cancelled or read to its end, which
    // may wait on this very call.
    const discardResponseBody = async (response) => {
      try {
        const cancelled = response?.body?.cancel?.();
        if (typeof cancelled?.catch === 'function') cancelled.catch(() => {});
      } catch {
        // A redirect body is not returned to the caller, so cleanup failure does not change the hop.
      }
    };

    // Screen one outbound URL against every registered screen: hostname/allowlist/literal-IP check,
    // then a DNS-resolution check for real hostnames. Throws if any screen disallows the destination.
    const screenUrl = async (u, method) => {
      let host = null;
      try {
        host = new URL(u).hostname;
        const record = outboundRecord(registry);
        if (record && host) record.hosts.add(normalizeHost(host));
      } catch {
        host = null;
      }
      const screens = [...registry.screens];
      if (anyRefuses(screens, u, host, method)) throw refusal(host ?? u);
      const resolved = await Promise.all(screens.map((each) => each.prescreen(u, host, method)));
      if (resolved.includes(true)) throw refusal(host ?? u);
    };

    // The call runs with its own outbound record: the hosts it goes to (every redirect hop added as it
    // is screened) and the addresses the pre-screen checked for them.
    // Before Node 24 a context would slow every await in the process from the first call on, so the calls in
    // flight share one record instead, kept while any of them runs.
    const guarded = (input, init) => {
      if (registry.context) return registry.context.run({ [OUTBOUND]: { hosts: new Set(), addresses: new Set() } }, () => guardedFetch(input, init));
      const shared = (registry.shared ??= { hosts: new Set(), addresses: new Set(), calls: 0 });
      shared.calls++;
      const done = () => {
        if (--shared.calls === 0) {
          shared.hosts.clear();
          shared.addresses.clear();
        }
      };
      let result;
      try {
        result = guardedFetch(input, init);
      } catch (error) {
        done();
        throw error;
      }
      return Promise.resolve(result).finally(done);
    };
    const guardedFetch = async (input, init) => {
      const callerRedirect = (init && init.redirect) || (input && input.redirect) || 'follow';
      const policies = activeCredentialPolicies(registry.screens);

      const scopeHeaders = (url, values) => {
        if (!policies.length || values === undefined) return undefined;
        const headers = new Headers(values);
        const origin = originWithHost(url ? new URL(url).origin : null, headers.get('host'));
        return stripScopedHeaders(headers, policies, origin) ? headers : undefined;
      };

      const sendOriginal = (url) => {
        if (!policies.length) return originalFetch(input, init);
        const headers = scopeHeaders(url, init?.headers === undefined ? input?.headers : init.headers);
        return originalFetch(input, headers ? { ...init, headers } : init);
      };

      // Caller-managed redirects need one destination check. Read the destination from the arguments:
      // constructing a new Request can consume the body of the Request the caller needs to send.
      if (callerRedirect !== 'follow') {
        const destination = readableDestination(input, init);
        if (destination) {
          await screenUrl(destination.url, destination.method);
          return sendOriginal(destination.url);
        }
      }

      // Decided before a Request is built from the arguments, which is what takes a body that cannot be
      // read twice.
      const sendAsItCame = bodyCanBeSentAgain(input, init);

      let cur;
      try {
        cur = new Request(input, { ...(init || {}), redirect: 'manual' });
      } catch {
        // An input this runtime's Request refuses is handed to the underlying fetch as it came, which
        // decides whether it is a request at all. Its destination is still screened when it can be read;
        // when it cannot, the call goes out unscreened and is counted as such.
        const destination = readableDestination(input, init);
        if (destination) await screenUrl(destination.url, destination.method);
        else for (const each of registry.screens) each.skip('unrecognised-request', {});
        return sendOriginal(destination?.url);
      }
      let url = cur.url;
      let method = cur.method;
      await screenUrl(url, method);

      // A caller managing redirects whose destination could only be read through a Request.
      if (callerRedirect !== 'follow') return sendOriginal(url);

      // Otherwise follow redirects ourselves so EVERY hop is screened. Native `follow` re-resolves
      // internally and would let a 3xx to an internal address slip past the initial check — SSRF via
      // an open redirect.
      //
      // The first hop goes out as the caller wrote it whenever its body can be read again, so whatever
      // sits under this guard (a framework's own fetch, an APM agent) is handed the call it would have
      // been handed without the guard. `cur` then only holds a copy of the body for a 307/308, read if
      // one arrives. A body that can be read once travels in `cur`, with a bounded clone captured
      // alongside the first request: most calls never redirect, so their first byte must not wait for a
      // complete request body.
      const headers = new Headers(cur.headers);
      const firstHeaders = policies.length && stripScopedHeaders(headers, policies,
        originWithHost(new URL(url).origin, headers.get('host'))) ? { headers } : {};
      // A guard present at dispatch keeps its credential policy for this entire redirect chain.
      const credentials = new Set(DEFAULT_REDIRECT_CREDENTIALS);
      for (const screen of registry.screens) {
        for (const name of screen.sensitiveHeaders ?? []) credentials.add(name);
      }
      const signal = cur.signal;
      let retained;
      const replay = sendAsItCame
        ? {
            get result() {
              retained ??= captureReplayBody(cur, true);
              return retained.result;
            },
            cancel() {
              retained?.cancel();
            },
          }
        : captureReplayBody(cur);
      // Every hop is sent with the caller's own options (a dispatcher, keepalive, referrer policy, …),
      // whether given in `init` or carried by the caller's Request. Only what this loop owns per hop is
      // replaced; the body is consumed by the first hop's Request.
      const { body: _callerBody, ...callerOptions } = init || {};
      const requestOptions = {};
      const referrerOptions = {};
      if (input !== null && typeof input === 'object' && !(input instanceof URL)) {
        for (const [key, fallback] of Object.entries(REQUEST_HOP_OPTIONS)) {
          if (cur[key] !== undefined && cur[key] !== fallback) requestOptions[key] = cur[key];
        }
        // A Request built with any init resets its referrer, so `cur` (built with `redirect`) no
        // longer has the caller's. Fetch keeps it when the call came with no init options, on a
        // runtime whose Request keeps it when copied.
        if (initIsEmpty(init) && requestCopyKeepsReferrer()) {
          for (const key of ['referrer', 'referrerPolicy']) {
            if (typeof input[key] === 'string') referrerOptions[key] = input[key];
          }
        }
      }
      // The referrer and policy the request carries, as the underlying fetch builds them from these
      // arguments, then the Referer of the first hop (worked out by the underlying fetch, and here to
      // carry along the chain). On a redirect Fetch takes a Referrer-Policy the 3xx names and works the
      // next hop's Referer out from the previous one, so it never grows back along a chain.
      let referrerPolicy = initIsEmpty(init) ? referrerOptions.referrerPolicy ?? '' : cur.referrerPolicy;
      let referrerPolicies = new Set([referrerPolicy]);
      let referrer = requestReferrer(
        initIsEmpty(init) ? referrerOptions.referrer ?? 'about:client' : cur.referrer,
        referrerPolicy,
        url,
      );
      // A response reached through another origin is a CORS response, as Fetch taints it.
      const firstOrigin = new URL(url).origin;
      let crossOrigin = false;
      // Integrity applies to the final response only. Every hop goes out without it, since one sent
      // with it would be checked against a 3xx, and the response that ends the chain is checked here.
      const integrity = typeof cur.integrity === 'string' ? cur.integrity : '';
      const noIntegrity = integrity ? { integrity: '' } : {};
      // A same-origin request may not be redirected to another origin (Fetch "main fetch"). Each hop
      // here is a request of its own, so the underlying fetch cannot see that.
      const sameOriginOnly = cur.mode === 'same-origin' ? new URL(url).origin : null;
      let body;

      for (let hop = 0; ; hop++) {
        let resp;
        try {
          resp =
            hop > 0
              ? await originalFetch(url, {
                  ...requestOptions,
                  ...callerOptions,
                  ...noIntegrity,
                  referrer: referrer ?? '',
                  referrerPolicy,
                  method,
                  headers,
                  body,
                  redirect: 'manual',
                  signal,
                })
              : sendAsItCame
                ? await originalFetch(input, { ...(init || {}), ...referrerOptions, ...noIntegrity, ...firstHeaders, redirect: 'manual' })
                : await originalFetch(cur, { ...callerOptions, ...referrerOptions, ...noIntegrity, ...firstHeaders, redirect: 'manual' });
        } catch (error) {
          replay.cancel();
          throw error;
        }
        const location = REDIRECT_STATUSES.has(resp.status) ? resp.headers.get('location') : null;
        if (!location) {
          replay.cancel();
          if (integrity) resp = await checkIntegrity(resp, strongestIntegrity(integrity), signal);
          return hop === 0 ? resp : markRedirected(resp, crossOrigin);
        }
        await discardResponseBody(resp);
        if (hop >= MAX_REDIRECTS) {
          replay.cancel();
          throw new Error('Patchstack blocked an outbound request: too many redirects');
        }

        const next = new URL(location, url).href;
        if (sameOriginOnly !== null && new URL(next).origin !== sameOriginOnly) {
          replay.cancel();
          throw new TypeError('fetch failed', { cause: new Error('request mode cannot be "same-origin"') });
        }
        // Fetch redirect semantics (HTTP-redirect fetch): a 303 on anything but GET or HEAD, and a
        // 301/302 on a POST, become a bodyless GET without the request-body headers. GET and HEAD
        // keep their method on a 303; every other method keeps its method and body otherwise.
        if (
          (resp.status === 303 && method !== 'GET' && method !== 'HEAD') ||
          ((resp.status === 301 || resp.status === 302) && method === 'POST')
        ) {
          method = 'GET';
          body = undefined;
          replay.cancel();
          for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
        } else if (body === undefined && method !== 'GET' && method !== 'HEAD') {
          const captured = await replay.result;
          if (captured.tooLarge) {
            throw new Error(
              `Patchstack blocked a redirect that required replaying more than ${MAX_REPLAY_BODY_BYTES} bytes`,
            );
          }
          body = captured.body;
        }
        if (new URL(next).origin !== new URL(url).origin) {
          for (const name of credentials) headers.delete(name);
          // A caller-set Host names the origin it was written for, so it is dropped as Node's fetch
          // drops it; the next hop then carries the Host of its own URL.
          headers.delete('host');
        }
        if (policies.length) stripScopedHeaders(headers, policies, originWithHost(new URL(next).origin, headers.get('host')));
        // Every policy the request may now carry, kept along the chain; the next hop sends the least
        // any of them sends.
        referrerPolicies = referrerPoliciesAfterRedirect(referrerPolicies, resp.headers.get('referrer-policy'));
        ({ policy: referrerPolicy, sent: referrer } = leastReferrer(referrer, referrerPolicies, next));
        if (new URL(next).origin !== firstOrigin) crossOrigin = true;
        await screenUrl(next, method);
        url = next;
      }
    };
    guarded.__patchstackGuarded = true;
    noteUnscreened(guarded, originalFetch);
    // Marks a wrapper that applies each registered screen's `sensitiveHeaders`. A wrapper installed by
    // an earlier copy of this package without it strips only its own fixed credential headers.
    guarded.__patchstackRedirectCredentials = true;
    guarded.__patchstackCredentialOrigins = true;
    // Next.js 14 patches the global fetch again unless that fetch carries its mark, and reads its
    // request store off the same function. Both are answered from the fetch beneath, so a framework
    // that has already patched leaves this guard on top, and a call goes through the framework's fetch
    // once. The fetch beneath is not offered the same way: that would be a way round the guard.
    for (const mark of ['__nextPatched', '__nextGetStaticStore']) {
      Object.defineProperty(guarded, mark, { configurable: true, get: () => originalFetch[mark] });
    }
    globalThis.fetch = guarded;
    // Released only while it is still the global: a wrapper layered on top later (an APM agent, …)
    // keeps calling this one, which then stays registered and screens with whichever screens are
    // registered at the time — none, until a protection registers again.
    registry.surfaces.set(guarded, {
      release() {
        if (globalThis.fetch !== guarded) return false;
        globalThis.fetch = originalFetch;
        return true;
      },
    });
  }

  // node:http / node:https — best-effort; absent on Workers/Deno-without-node (import throws).
  //
  // The module object is what `require` returns and what a default import is, but a NAMED import
  // (`import { request } from 'node:http'`) and a namespace import are bindings to its exports, which
  // Node refreshes only when told to. So after patching, and again after restoring, the builtin ESM
  // exports are synced — which updates those bindings wherever they were imported, including before
  // this ran.
  // A polyfilled `node:module` (some Workers presets) may throw from it ("not implemented"): there is then
  // nothing to sync, and the patch stands for `require` and default imports.
  let syncBuiltins = () => {};
  try {
    const { syncBuiltinESMExports } = await import('node:module');
    if (typeof syncBuiltinESMExports === 'function') {
      syncBuiltins = () => {
        try {
          syncBuiltinESMExports();
        } catch {
          /* not implemented on this runtime */
        }
      };
    }
  } catch {
    /* no node:module on this runtime — nothing to sync */
  }
  let patchedAny = false;
  for (const moduleName of ['node:http', 'node:https']) {
    try {
      const mod = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ moduleName);
      // Loaded before the surface is checked, so nothing waits between the check and the patch.
      const { patchHttpModule } = await loadNodeSurfaces();
      const http = mod.default ?? mod;
      if (credentialOrigins.size && http.__patchstackGuarded && !http.request?.__patchstackCredentialOrigins) {
        notify(onWarning, '[patchstack] An earlier Connect HTTP guard does not apply egressCredentialOrigins. Use one Connect version throughout the process.', 'onWarning');
      }
      if (registry.surfaces.has(moduleName)) continue;
      const release = patchHttpModule(http, registry, moduleName === 'node:https' ? 'https:' : 'http:');
      if (release) {
        patchedAny = true;
        registry.surfaces.set(moduleName, {
          release() {
            if (!release()) return false;
            syncBuiltins();
            return true;
          },
        });
      }
    } catch {
      /* module not available on this runtime — skip */
    }
  }
  if (patchedAny) syncBuiltins();

  // node:net — every TCP and TLS connection goes through `Socket.prototype.connect`. A connection opened
  // by a call the guard screened is screened at connect too, through a resolver that hands the socket the
  // addresses it checked; with `sockets`, every connection the process opens is.
  if (!registry.surfaces.has('node:net')) {
    try {
      const net = await import('node:net');
      const { patchSocketConnect } = await loadNodeSurfaces();
      const release = patchSocketConnect(net.default ?? net, registry);
      if (release) registry.surfaces.set('node:net', { release });
    } catch {
      /* no node:net on this runtime */
    }
  }

  // undici's own redirects: the `undici` package's fetch and redirect handler, and a fetch saved before
  // the guard, which follow a redirect themselves.
  if (!registry.surfaces.has('undici:request')) {
    const release = await subscribeUndiciRedirects(registry);
    if (release) registry.surfaces.set('undici:request', { release });
  }

  // WebSocket egress is intentionally NOT screened. The WebSocket constructor is synchronous, so
  // the only check possible inline is a textual hostname match — which cannot screen what a name
  // resolves to (a name that resolves to an internal address would pass). The fetch path screens the
  // resolution, and the node:http/https path also pins the connection to the screened address when
  // the connection resolves through it. The server-side, attacker-controlled-WebSocket sink is rare,
  // and a hostname-only check would over-promise the control. Outbound screening covers fetch and
  // node:http/https.

  // Removes this screen only. The last screen to leave releases the surfaces it can; one that is no
  // longer the outermost wrapper stays registered, screening nothing until a screen registers again.
  return () => {
    isSelfCall?.release?.();
    registry.screens.delete(own);
    if (registry.screens.size > 0) return;
    for (const [name, surface] of registry.surfaces) {
      try {
        if (surface.release()) registry.surfaces.delete(name);
      } catch {
        /* ignore */
      }
    }
  };
}

// A response reached by following redirects reports it, as native `follow` would. The final hop was
// itself fetched with `redirect: 'manual'`, so its own flag reads false, and its type reads "basic" where
// Fetch, having been redirected through another origin, reports "cors". Clones keep both.
function markRedirected(response, crossOrigin) {
  const nativeClone = response.clone;
  const properties = {
    redirected: { value: true, configurable: true },
    // A clone of a redirected response is redirected too.
    clone: {
      value() {
        return markRedirected(Reflect.apply(nativeClone, this, []), crossOrigin);
      },
      configurable: true,
      writable: true,
    },
  };
  if (crossOrigin && response.type === 'basic') properties.type = { value: 'cors', configurable: true };
  try {
    Object.defineProperties(response, properties);
  } catch {
    /* a response that cannot take the properties is returned as it is */
  }
  return response;
}

/**
 * Subscribes the undici redirect guard (./egress-undici.js) to undici's request channels, where the
 * runtime has them. Returns the release, or null.
 */
async function subscribeUndiciRedirects(registry) {
  let dc;
  let createUndiciRedirectTracker;
  try {
    // Named through a variable: a bundler for an edge target (Next.js middleware, say) refuses a builtin it
    // does not know when the name is written out, and this runs only where the runtime has it.
    const name = 'node:diagnostics_channel';
    const channels = globalThis.process?.getBuiltinModule?.(name) ?? (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ name));
    dc = channels.default ?? channels;
    ({ createUndiciRedirectTracker } = await import('./egress-undici.js'));
  } catch {
    return null;
  }
  if (typeof dc?.channel !== 'function' || typeof createUndiciRedirectTracker !== 'function') return null;
  const tracker = createUndiciRedirectTracker(registry);
  const create = dc.channel('undici:request:create');
  const headers = dc.channel('undici:request:headers');
  create.subscribe(tracker.create);
  headers.subscribe(tracker.answered);
  return () => {
    create.unsubscribe(tracker.create);
    headers.unsubscribe(tracker.answered);
    return true;
  };
}

export function activeCredentialPolicies(screens) {
  return Array.from(screens, (screen) => screen.credentialOrigins).filter((policy) => policy?.size);
}

function stripScopedHeaders(headers, policies, origin) {
  let changed = false;
  for (const name of restrictedCredentials(policies, origin)) {
    if (!headers.has(name)) continue;
    headers.delete(name);
    changed = true;
  }
  return changed;
}

// Extract the bare host from a node http(s) options `host`/`hostname`, WITHOUT mangling IPv6.
// `[::1]:8080` → `::1`, bare `::1`/`fe80::1` → unchanged, `example.com:443` → `example.com`.
// (isInternalHost strips brackets and matches ::1 / fe80: / fc / fd, so this must not corrupt them.)
export function normalizeHost(raw) {
  const host = String(raw || '').trim();
  const bracketed = /^\[([^\]]+)\]/.exec(host);
  if (bracketed) return bracketed[1];
  if ((host.match(/:/g) || []).length > 1) return host; // bare IPv6 — no host:port to split
  return host.split(':')[0];
}

// What the guard's own fetch calls carry in their context: the hosts the call goes to and the addresses
// already screened for them. Shared by name, so every copy of this module reads every copy's record.
const OUTBOUND = Symbol.for('patchstack.connect.outbound');

/** The outbound record of the fetch call this code runs in, or null. */
/** An address the pre-screen passed for a name, as the outbound record keeps it. */
export function checkedKey(host, address) {
  return `${normalizeHost(host)}\u0000${normalizeHost(String(address))}`;
}

export function outboundRecord(registry) {
  try {
    const store = registry.context?.getStore();
    const record = store && typeof store === 'object' ? store[OUTBOUND] : null;
    if (record && record.hosts instanceof Set && record.addresses instanceof Set) return record;
    const shared = registry.shared;
    return shared && shared.calls > 0 ? shared : null;
  } catch {
    return null;
  }
}

/**
 * An AsyncLocalStorage for the outbound context: on Node 24 and later, where it costs a promise nothing.
 * Null before that, and where the runtime has none: the calls in flight then share one record.
 */
async function outboundContext() {
  try {
    const major = Number(String(globalThis.process?.versions?.node ?? '').split('.')[0]);
    if (!(major >= 24)) return null;
    const { AsyncLocalStorage } = await import('node:async_hooks');
    return typeof AsyncLocalStorage === 'function' ? new AsyncLocalStorage() : null;
  } catch {
    return null;
  }
}
