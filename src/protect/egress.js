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
import { notify } from './notify.js';
import { HEADER_NAME } from './rules/contract.js';
import { httpOrigin, originWithHost, parseCredentialOrigins, restrictedCredentials } from './credential-origins.js';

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

const refusal = (host) => new Error(`Patchstack blocked an outbound request to a disallowed address: ${host}`);

// The application's own server. A call to a port this process listens on, at an address that reaches that
// server, is the application calling itself: Next.js proxies a rewrite to its own port on localhost, and
// frameworks fetch their own routes. Such a call is never refused, whatever the rules say about loopback.
// What counts as the server's address: a loopback name or address for a server on loopback or on every
// interface; the address it is bound to; for a server on every interface, the machine's own interface
// addresses; and the machine's configured hostname (`HOSTNAME`, or the OS hostname). Where the runtime
// cannot list its servers (an edge runtime), nothing counts and the rules decide.
const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/;
const DEFAULT_PORTS = { 'http:': 80, 'ws:': 80, 'https:': 443, 'wss:': 443 };
const LOCAL_NAMES_MS = 10_000;
// A URL's scheme, host and port, read without building a URL object.
const AUTHORITY = /^([a-z][a-z0-9+.-]*:)\/\/(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)(?::(\d*))?(?:[/?#]|$)/i;
// Named through a variable, like the other builtins here, so an edge bundle never has to resolve it.
const OS_MODULE = 'node:os';
const NET_MODULE = 'node:net';

function bareHost(raw) {
  let host = String(raw ?? '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  return mapped ? mapped[1] : host;
}

const isLoopbackHost = (host) => LOOPBACK_V4.test(host) || host === '::1' || host === 'localhost' || host.endsWith('.localhost');
const isUnspecified = (host) => host === '0.0.0.0' || host === '::' || host === '';

// The handles of the process that are servers listening, as found by one pass over its active handles.
// Empty where they cannot be listed.
function activeServerHandles() {
  const proc = globalThis.process;
  let handles;
  try {
    handles = typeof proc?._getActiveHandles === 'function' ? proc._getActiveHandles() : null;
  } catch {
    return [];
  }
  if (!Array.isArray(handles)) return [];
  return handles.filter((handle) => handle !== null && typeof handle === 'object' && handle.listening === true && typeof handle.address === 'function');
}

// The servers this process starts listening on, process-wide: a server is added as it starts listening
// and removed as it closes, so finding the application's own server costs no pass over the process's
// handles on each call. Shared through a global symbol by every copy of this module; `net` is node:net.
const LISTENING = Symbol.for('patchstack.connect.listening-servers');

export function listeningServerRegistry() {
  const existing = globalThis[LISTENING];
  if (existing && existing.servers instanceof Set) return existing;
  const created = { servers: new Set(), watching: false, users: 0, release: null };
  Object.defineProperty(globalThis, LISTENING, { value: created, configurable: true, writable: true });
  return created;
}

// Starts watching servers as they listen and close, once for every guard that asks: each guard gets a
// release, and the last one to release takes the watching out again (the listeners on the servers, and the
// `listen` wrapper where it is still the outermost one), leaving nothing behind. Null where servers cannot
// be watched.
function watchListening(net) {
  const registry = listeningServerRegistry();
  if (typeof registry.release !== 'function') {
    const proto = net?.Server?.prototype;
    if (!proto || typeof proto.listen !== 'function') return null;
    const watched = new Set();
    // Looked up at each event, not captured: a registry swapped in later is the one served.
    const onListening = function () { listeningServerRegistry().servers.add(this); };
    const detach = (server) => {
      watched.delete(server);
      server.removeListener('listening', onListening);
      server.removeListener('close', onClose);
    };
    const onClose = function () {
      listeningServerRegistry().servers.delete(this);
      detach(this);
    };
    const listen = proto.listen;
    const wrapper = function (...args) {
      // First, so a listener added before listen() that calls this server already finds it counted.
      if (!watched.has(this) && typeof this?.prependListener === 'function') {
        watched.add(this);
        this.prependListener('listening', onListening).on('close', onClose);
      }
      return listen.apply(this, args);
    };
    try {
      proto.listen = wrapper;
    } catch {
      return null;
    }
    registry.watching = true;
    registry.users = 0;
    registry.release = () => {
      if (proto.listen === wrapper) proto.listen = listen;
      for (const server of [...watched]) detach(server);
      listeningServerRegistry().servers.clear();
      registry.watching = false;
      registry.release = null;
    };
  }
  registry.users++;
  let held = true;
  return () => {
    if (held && !(held = false) && --registry.users <= 0) registry.release?.();
  };
}

// The TCP servers among `handles`, as { address, port }: a server on a unix socket, or one no longer
// listening, is not one.
function serverAddresses(handles) {
  const servers = [];
  for (const handle of handles) {
    try {
      if (handle === null || typeof handle !== 'object' || handle.listening !== true || typeof handle.address !== 'function') continue;
      const bound = handle.address();
      if (bound && typeof bound === 'object' && Number.isInteger(bound.port)) servers.push({ address: bareHost(bound.address), port: bound.port });
    } catch {
      /* a handle that cannot say its address is not counted */
    }
  }
  return servers;
}

// A test for calls to this process's own server, or null where the runtime cannot tell. `os` is node:os,
// `net` node:net. The servers already listening are found with one pass over the process's handles; the
// ones started later are added as they listen (see watchListening). Where servers cannot be watched, each
// call that may reach this machine passes over the handles instead.
export function selfCallTest(os, net) {
  if (typeof globalThis.process?._getActiveHandles !== 'function') return null;
  const unwatch = watchListening(net);
  const watching = unwatch !== null;
  // Servers found by the pass, kept while they listen: a closed one stops listening, and is dropped.
  const found = new Set(activeServerHandles());
  const dropFound = function () { found.delete(this); };
  // Each is checked for listening when read too, so one whose close cannot be heard is still dropped.
  for (const server of found) if (typeof server.once === 'function') server.once('close', dropFound);
  const listeningServers = () => {
    if (!watching) return serverAddresses(activeServerHandles());
    const servers = new Set(found);
    for (const server of listeningServerRegistry().servers) servers.add(server);
    return serverAddresses(servers);
  };
  let local = null;
  const localNames = () => {
    const now = Date.now();
    if (local !== null && now - local.at < LOCAL_NAMES_MS) return local;
    const addresses = new Set();
    const names = new Set();
    try {
      for (const list of Object.values(os?.networkInterfaces?.() ?? {})) {
        for (const each of list ?? []) if (each && typeof each.address === 'string') addresses.add(bareHost(each.address));
      }
    } catch {
      /* interfaces unknown: loopback and the bound address still count */
    }
    for (const name of [globalThis.process?.env?.HOSTNAME, (() => { try { return os?.hostname?.(); } catch { return undefined; } })()]) {
      if (typeof name === 'string' && name.trim() !== '') names.add(bareHost(name));
    }
    local = { at: now, addresses, names };
    return local;
  };
  const test = (url, host) => {
    const target = AUTHORITY.exec(String(url));
    if (target === null) return false;
    const checked = bareHost(host ?? target[2]);
    if (checked === '') return false;
    // Only a host that can reach this machine is looked at further.
    const loopback = isLoopbackHost(checked);
    const { addresses, names } = localNames();
    if (!loopback && !names.has(checked) && !addresses.has(checked)) return false;
    const port = target[3] === undefined || target[3] === '' ? DEFAULT_PORTS[target[1].toLowerCase()] : Number(target[3]);
    if (!Number.isInteger(port)) return false;
    const servers = listeningServers().filter((server) => server.port === port);
    if (servers.length === 0) return false;
    if (names.has(checked)) return true;
    return servers.some((server) => {
      if (server.address === checked) return true;
      if (loopback) return isUnspecified(server.address) || isLoopbackHost(server.address);
      return isUnspecified(server.address) && addresses.has(checked);
    });
  };
  // What this guard added: its share of the watching, and the close listeners on the servers it found.
  test.release = () => {
    unwatch?.();
    for (const server of found) server.removeListener?.('close', dropFound);
    found.clear();
  };
  return test;
}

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
function anyRefuses(screens, url, host, method) {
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

const DEFAULT_REDIRECT_CREDENTIALS = ['authorization', 'cookie', 'proxy-authorization'];
// Fetch's request-body-header names, plus content-length, dropped when a redirect turns the request into a GET.
const REQUEST_BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
];

function credentialHeaderNames(names = []) {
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

export async function installEgressGuard({
  shouldBlock, onBlock, onSkip, onWarning, dnsScreen = true, lookup, allowHosts, redirectSensitiveHeaders,
  egressCredentialOrigins, sockets = false,
} = {}) {
  if (typeof shouldBlock !== 'function') return () => {};
  const sensitiveHeaders = credentialHeaderNames(redirectSensitiveHeaders);
  const credentialOrigins = parseCredentialOrigins(egressCredentialOrigins);
  const exempt = new Set((allowHosts ?? []).map((h) => String(h).toLowerCase()));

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
    isSelfCall = selfCallTest(os, net);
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
  let syncBuiltins = () => {};
  try {
    const { syncBuiltinESMExports } = await import('node:module');
    if (typeof syncBuiltinESMExports === 'function') syncBuiltins = syncBuiltinESMExports;
  } catch {
    /* no node:module on this runtime — nothing to sync */
  }
  let patchedAny = false;
  for (const moduleName of ['node:http', 'node:https']) {
    try {
      const mod = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ moduleName);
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

// Wrap http(s).request/get — and, on node:http, the ClientRequest constructor they build — so a
// blocked destination throws before the socket opens.
function patchHttpModule(http, registry, protocol) {
  if (!http || typeof http.request !== 'function' || http.__patchstackGuarded) return null;
  const originalRequest = http.request;
  const originalGet = http.get;
  const OriginalClientRequest = typeof http.ClientRequest === 'function' ? http.ClientRequest : null;
  const agentPrototype = http.Agent?.prototype;
  const createConnection = agentPrototype?.createConnection;
  const addRequest = agentPrototype?.addRequest;
  const transportVerifiable = (options) => {
    const agent = options.agent === false ? (options._defaultAgent ?? http.globalAgent)
      : (options.agent ?? options._defaultAgent ?? http.globalAgent);
    return agent != null && Object.getPrototypeOf(agent) === agentPrototype
      && agent.createConnection === createConnection && agent.addRequest === addRequest;
  };

  // The arguments to hand on, after screening them. Throws when the destination is refused.
  const guardArgs = (args) => {
    const target = extractHttpTarget(args);
    if (!target) return args;
    const screens = [...registry.screens];
    if (anyRefuses(screens, target.url, target.host, target.method)) throw refusal(target.host ?? target.url);
    // DNS screen: only for real hostnames (a literal IP was already covered by the check above), and
    // not for a screen that allowlists this host (the operator trusts it — don't second-guess its DNS).
    // One resolution serves every screen that wants one, so the connection is pinned to addresses that
    // all of them checked; it goes through the resolver of the earliest of those screens.
    const resolving = target.host
      ? screens.filter((each) => each.dns && each.dns.isIP(target.host) === 0 && !each.dns.isExempt(target.host))
      : [];
    if (resolving.length > 0) {
      const block = (url, host, method) => anyRefuses(resolving, url, host, method);
      const skip = (reason, detail) => {
        for (const each of resolving) each.skip(reason, detail);
      };
      try {
        return withScreeningLookup(args, target, block, resolving[0].dns.lookup, skip);
      } catch {
        // The call goes on with the arguments it came with. Nothing is counted as a fail-open bypass:
        // the only thing here that can throw is reading the caller's options, and Node copies that
        // object itself before doing anything — so options this cannot read are options Node refuses
        // too, and no traffic was served unscreened to report.
      }
    }

    return args;
  };

  // Credentials a client re-sends after a redirect to another site are taken off (below). A request is
  // scoped to the configured credential origins first, then to the redirect it follows: a header either
  // removes is not sent.
  const redirects = redirectTracker(registry);
  const wrap = (original) =>
    function (...args) {
      const screened = guardArgs(args);
      const policies = activeCredentialPolicies(registry.screens);
      const scoped = policies.length ? scopeHttpArguments(screened, protocol, policies, transportVerifiable) : { args: screened };
      const hop = redirects.prepare(scoped.args, protocol);
      const request = original.apply(this, hop.args);
      redirects.watch(request, hop, hop.args, protocol);
      return policies.length ? scopeHttpInstance(request, scoped.origin, scoped.connected, policies) : request;
    };

  const guardedRequest = wrap(originalRequest);
  guardedRequest.__patchstackCredentialOrigins = true;
  http.request = guardedRequest;
  let guardedGet;
  if (typeof originalGet === 'function') {
    guardedGet = wrap(originalGet);
    http.get = guardedGet;
  }

  // `request` and `get` build their ClientRequest from Node's own internal reference, so wrapping the
  // exported constructor screens only a request an application constructs itself — never one twice.
  // It shares the original's prototype, so `instanceof http.ClientRequest` still holds for every
  // request, and a subclass still gets its own prototype through `new.target`.
  let GuardedClientRequest;
  if (OriginalClientRequest) {
    GuardedClientRequest = function ClientRequest(...args) {
      const screened = guardArgs(args);
      const policies = activeCredentialPolicies(registry.screens);
      const scoped = policies.length ? scopeHttpArguments(screened, protocol, policies, transportVerifiable) : { args: screened };
      const hop = redirects.prepare(scoped.args, protocol);
      const request = new.target
        ? Reflect.construct(OriginalClientRequest, hop.args, new.target)
        : Reflect.construct(OriginalClientRequest, hop.args);
      redirects.watch(request, hop, hop.args, protocol);
      return policies.length ? scopeHttpInstance(request, scoped.origin, scoped.connected, policies) : request;
    };
    GuardedClientRequest.prototype = OriginalClientRequest.prototype;
    Object.setPrototypeOf(GuardedClientRequest, OriginalClientRequest);
    http.ClientRequest = GuardedClientRequest;
  }
  http.__patchstackGuarded = true;

  // Released only when every wrapper is still the module's own export — don't clobber a wrapper another
  // library (an APM agent, etc.) layered on top of us after install. Otherwise nothing is restored and
  // the module keeps calling through ours, so it is never left half-guarded.
  return () => {
    if (http.request !== guardedRequest) return false;
    if (guardedGet && http.get !== guardedGet) return false;
    if (GuardedClientRequest && http.ClientRequest !== GuardedClientRequest) return false;
    http.request = originalRequest;
    if (guardedGet) http.get = originalGet;
    if (GuardedClientRequest) http.ClientRequest = OriginalClientRequest;
    delete http.__patchstackGuarded;
    return true;
  };
}

// The answers a node:http client may follow: every 3xx, 304 included, since follow-redirects (and so
// axios) follows any 3xx with a Location. A redirect still needs a Location to count, and only a request
// the client makes while it handles the answer is taken as the redirect's next hop.
export const HTTP_REDIRECTS = Object.freeze({
  has: (status) => Number.isInteger(status) && status >= 300 && status <= 399,
});

// The answers undici follows: every 3xx but 304. Its next request is matched to the answer rather than
// made while the answer is handled, so a 304 it never follows is not counted.
export const UNDICI_REDIRECTS = Object.freeze({
  has: (status) => HTTP_REDIRECTS.has(status) && status !== 304,
});

const headerText = (value) => (value === undefined || value === null ? undefined : Array.isArray(value) ? value.map(String).join(', ') : String(value));
/**
 * Whether a credential first sent to `owner` may go on to `next` after a redirect:
 *   - a cookie: to the same host, on any port, and never from https to http. Each cookie is judged by
 *     its own name and the host it was first sent to;
 *   - every other credential: to the same origin only (scheme, host and port), so a move from http to
 *     https on the same host takes it off too. Proxy-Authorization is judged by the proxy connected to.
 * No credential goes to another host, a host under its own included: telling one site's hosts from
 * another tenant's on a shared domain needs the public suffix list.
 */
export function credentialMayFollow(name, owner, next) {
  const from = new URL(owner);
  const to = new URL(next);
  if (from.protocol === 'https:' && to.protocol === 'http:') return false;
  if (name === 'cookie') return from.hostname.toLowerCase() === to.hostname.toLowerCase();
  return from.origin === to.origin;
}

/**
 * Redirects that node:http clients follow themselves (node-fetch, follow-redirects and so axios).
 * While a 3xx answer with a Location, to a request that carried a credential header, is handed to the
 * client's listeners, the redirect is the one in hand: its Location's origin and the credentials sent.
 * node-fetch and follow-redirects send the next request from inside the listener; got strips
 * credentials itself. The first request made there, to that origin, that sends one of those credential
 * headers again, in its options or set on it before it is sent, is the redirect followed. Each credential
 * is taken off by name, whatever its value, where it may not follow, and once taken off stays off along
 * the chain, as fetch does. A Cookie header is judged pair by pair: a pair whose name an earlier request
 * of the chain sent, to a host it may not follow from, is taken off whatever its value, and a pair with
 * any other name (one a cookie jar holds for the new host) stays. A Cookie left with no pair is not
 * sent. A request is only taken as the redirect followed while the listeners run, so
 * a request made anywhere else, or later, is never changed.
 */
const REDIRECT_TRACKERS = new WeakMap();
function redirectTracker(registry) {
  let tracker = REDIRECT_TRACKERS.get(registry);
  if (!tracker) REDIRECT_TRACKERS.set(registry, (tracker = createRedirectTracker(registry)));
  return tracker;
}

/** The index of a `request(url[, options][, cb])` / `request(options[, cb])` call's options, or -1. */
function optionsIndex(args) {
  const first = args[0];
  if (typeof first === 'string' || first instanceof URL) return args.findIndex((a, i) => i > 0 && a && typeof a === 'object' && !(a instanceof URL));
  return first && typeof first === 'object' ? 0 : -1;
}

/**
 * A request's arguments as they were when it was made: a URL as its text, and the options copied one
 * level down (a list of headers too), so a caller that changes its objects while the request is out
 * changes nothing here.
 */
function argumentsAsMade(args) {
  const index = optionsIndex(args);
  const made = [...args];
  if (args[0] instanceof URL) made[0] = args[0].href;
  if (index >= 0) {
    const options = { ...args[index] };
    if (Array.isArray(options.headers)) options.headers = options.headers.slice();
    made[index] = options;
  }
  return made;
}

/** The origin a request connects to (a forward proxy's own), whatever its path holds. */
function connectedOrigin(target) {
  return target.origin;
}

/** The URL a request goes to: through a forward proxy, the absolute URL in its path. */
function requestUrl(target, options) {
  const path = options && typeof options.path === 'string' ? options.path : '';
  try {
    return new URL(/^https?:\/\//i.test(path) ? path : path.startsWith('/') || path === '' ? target.url : `${target.origin}/`);
  } catch {
    return null;
  }
}

/**
 * A request's headers option as [name, value] pairs: an object's entries, a flat list's pairs, or a list
 * of pairs as given. A list is a list of pairs when its first item is a list, as Node reads it.
 */
function headerEntries(headers) {
  if (Array.isArray(headers)) {
    if (Array.isArray(headers[0])) return headers.map((entry) => [entry?.[0], entry?.[1]]);
    const entries = [];
    for (let i = 0; i < headers.length; i += 2) entries.push(headers.slice(i, i + 2));
    return entries;
  }
  return headers && typeof headers === 'object' ? Object.entries(headers) : [];
}

/** A cookie pair's name: the text before its first `=`, trimmed; a pair without `=` is all name. */
function cookiePairName(pair) {
  const eq = pair.indexOf('=');
  return (eq < 0 ? pair : pair.slice(0, eq)).trim();
}

/** The `;`-separated pairs of a Cookie header value, a string or a list of strings, trimmed, empty ones left out. */
function cookiePairs(value) {
  const texts = Array.isArray(value) ? value : [value];
  return texts.flatMap((text) => String(text).split(';').map((pair) => pair.trim()).filter((pair) => pair !== ''));
}

/** The names of the cookies a Cookie header value sends. */
function cookieNames(value) {
  return cookiePairs(value).map(cookiePairName);
}

/**
 * A Cookie header value without the pairs whose names are in `names`: the value itself when none is, and
 * undefined when none is left.
 */
export function cookieWithout(value, names) {
  const keep = (text) => {
    const pairs = cookiePairs(text);
    const kept = pairs.filter((pair) => !names.has(cookiePairName(pair)));
    return kept.length === pairs.length ? text : kept.join('; ');
  };
  if (Array.isArray(value)) {
    const each = value.map(keep);
    if (each.every((text, i) => text === value[i])) return value;
    const kept = each.filter((text) => cookiePairs(text).length > 0);
    return kept.length === 0 ? undefined : kept;
  }
  const kept = keep(value);
  return cookiePairs(kept).length === 0 ? undefined : kept;
}

/** The credential headers a followed redirect may take off: the defaults and every screen's configured names. */
export function redirectCredentialNames(registry) {
  const all = new Set(DEFAULT_REDIRECT_CREDENTIALS);
  for (const screen of registry.screens) for (const name of screen.sensitiveHeaders ?? []) all.add(name);
  return all;
}

/**
 * The credentials of a redirect that are taken off for a request to `next` (a URL, or null where it
 * cannot be read) connected to `connected`: the names to take off, the cookie names to take off, and
 * the credentials carried on along the chain, each marked once taken off. A cookie is judged pair by
 * pair, by the owner each name was first sent to.
 */
export function credentialsFor(redirect, next, connected) {
  // Whether a credential may follow to `to`; never where `to` cannot be read.
  const mayFollow = (name, owner, to) => {
    try {
      return to !== null && credentialMayFollow(name, owner, to);
    } catch {
      return false;
    }
  };
  const deny = new Set();
  const cookieDeny = new Set();
  const carried = redirect.credentials.map((credential) => {
    if (credential.name === 'cookie') {
      const pairs = new Map();
      for (const [cookie, from] of credential.pairs) {
        const stripped = from.stripped || !mayFollow('cookie', from.owner, next?.href ?? null);
        if (stripped) cookieDeny.add(cookie);
        pairs.set(cookie, stripped && !from.stripped ? { ...from, stripped: true } : from);
      }
      return { ...credential, pairs };
    }
    const to = credential.name === 'proxy-authorization' ? connected : next?.href ?? null;
    const stripped = credential.stripped || !mayFollow(credential.name, credential.owner, to);
    if (stripped) deny.add(credential.name);
    return stripped && !credential.stripped ? { ...credential, stripped: true } : credential;
  });
  return { deny, cookieDeny, carried };
}

/**
 * The credentials a redirect answer carries on: those carried to the request that got it, then the
 * credential headers it sent, each owned by where it was first sent (`url`; Proxy-Authorization by
 * `connected`, the proxy). `valueOf(name)` reads a header the request sent.
 */
export function redirectCredentials(carried, credentialNames, valueOf, url, connected) {
  const credentials = [...(carried ?? [])];
  const sentCookie = credentialNames.has('cookie') ? valueOf('cookie') : undefined;
  if (sentCookie !== undefined && sentCookie !== null) {
    const at = credentials.findIndex((c) => c.name === 'cookie');
    const cookie = at < 0 ? { name: 'cookie', owner: url, pairs: new Map() } : { ...credentials[at], pairs: new Map(credentials[at].pairs) };
    for (const name of cookieNames(sentCookie)) if (!cookie.pairs.has(name)) cookie.pairs.set(name, { owner: url, stripped: false });
    if (at < 0) credentials.push(cookie);
    else credentials[at] = cookie;
  }
  for (const name of credentialNames) {
    if (name === 'cookie') continue;
    const value = headerText(valueOf(name));
    const owner = name === 'proxy-authorization' ? connected : url;
    if (value !== undefined && !credentials.some((c) => c.name === name)) credentials.push({ name, owner });
  }
  return credentials;
}

function createRedirectTracker(registry) {
  // The redirect whose listeners are running, while they run.
  let current = null;
  const names = () => redirectCredentialNames(registry);
  // One request follows one redirect: the first to claim it. A request whose origin cannot be worked out
  // has the credentials taken off as for another origin, and leaves the redirect to the request that
  // follows it.
  const claim = (follow, hop) => {
    if (!follow.unknown) follow.redirect.used = true;
    follow.claimed = true;
    hop.carried = follow.carried;
  };
  return {
    // The arguments to send: without the credentials a followed redirect may not carry on. A request made
    // in the listeners to the Location's origin that does not send a credential yet is still a candidate
    // (`follow`): one it sets before it is sent makes it the redirect followed.
    prepare(args, protocol) {
      const none = { args, carried: null, follow: null };
      const redirect = current;
      if (!redirect || redirect.used || registry.screens.size === 0) return none;
      const index = optionsIndex(args);
      const options = index < 0 ? undefined : args[index];
      if (options?.socketPath) return none;
      const target = extractHttpTarget(args, protocol);
      const next = target ? requestUrl(target, options) : null;
      if (next && redirect.origins !== null && !redirect.origins.has(next.origin)) return none;
      // Each credential of the redirect, judged for this request by name; a cookie by the name of each pair.
      const { deny, cookieDeny, carried } = credentialsFor(redirect, next, target ? connectedOrigin(target) : null);
      const hop = { args, carried: null, follow: { redirect, carried, deny, cookieDeny, claimed: false, unknown: next === null } };
      const credentialNames = new Set(redirect.credentials.map((credential) => credential.name));
      const configured = options?.headers;
      const entries = headerEntries(configured);
      // `auth`, or a URL's user and password where it is not given, is sent as Authorization.
      let fromUrl = null;
      try {
        if (typeof args[0] === 'string' || args[0] instanceof URL) fromUrl = new URL(String(args[0]));
      } catch {
        fromUrl = null;
      }
      const auth = options?.auth !== undefined && options?.auth !== null ? typeof options.auth === 'string'
        : Boolean(fromUrl && (fromUrl.username || fromUrl.password));
      // A header with no value is not sent: Node refuses it, and it is left for Node to refuse.
      const sent = ([name, value]) => typeof name === 'string' && value !== undefined && value !== null;
      const sends = (auth && credentialNames.has('authorization'))
        || entries.some((entry) => sent(entry) && credentialNames.has(entry[0].toLowerCase()));
      if (!sends) return hop;
      claim(hop.follow, hop);
      let changed = false;
      const kept = [];
      for (const entry of entries) {
        const key = sent(entry) ? entry[0].toLowerCase() : undefined;
        if (key !== undefined && deny.has(key)) {
          changed = true;
          continue;
        }
        if (key === 'cookie' && cookieDeny.size > 0) {
          const value = cookieWithout(entry[1], cookieDeny);
          if (value === entry[1]) kept.push(entry);
          else {
            changed = true;
            if (value !== undefined) kept.push([entry[0], value]);
          }
          continue;
        }
        kept.push(entry);
      }
      const dropAuth = auth && deny.has('authorization');
      if (!changed && !dropAuth) return hop;
      const copy = { ...options };
      if (changed) copy.headers = !Array.isArray(configured) ? Object.fromEntries(kept) : Array.isArray(configured[0]) ? kept : kept.flat();
      if (dropAuth) copy.auth = undefined;
      const out = [...args];
      if (index < 0) out.splice(1, 0, copy);
      else out[index] = copy;
      hop.args = out;
      return hop;
    },
    // A request holds its 3xx answer while its listeners run, where it sent a credential or carried one
    // taken off. A request that may be the redirect followed keeps the credentials it may not carry off
    // while its headers can still change. Where it went and what it sent are worked out only when a 3xx
    // answer comes, from its arguments as they were when it was made and its headers as it holds them.
    watch(request, hop, args, protocol) {
      if (registry.screens.size === 0 || !request || typeof request.emit !== 'function' || typeof request.getHeader !== 'function') return;
      if (hop.follow) {
        const { follow } = hop;
        const credentialNames = new Set(follow.redirect.credentials.map((credential) => credential.name));
        // Only while the redirect's listeners run can a request become the redirect followed.
        const mayClaim = () => !follow.claimed && !follow.redirect.used && current === follow.redirect;
        // A credential set while the request was built (by an agent, say) and not given in its options.
        try {
          if (mayClaim() && [...credentialNames].some((name) => request.getHeader(name) !== undefined)) claim(follow, hop);
          if (follow.claimed && !request.headersSent) {
            for (const name of follow.deny) if (request.getHeader(name) !== undefined) request.removeHeader(name);
            const cookie = request.getHeader('cookie');
            if (follow.cookieDeny.size > 0 && cookie !== undefined) {
              const value = cookieWithout(cookie, follow.cookieDeny);
              if (value === undefined) request.removeHeader('cookie');
              else if (value !== cookie) request.setHeader('cookie', value);
            }
          }
        } catch {
          // Headers already written cannot change.
        }
        for (const method of ['setHeader', 'appendHeader']) {
          const original = request[method];
          if (typeof original !== 'function') continue;
          request[method] = function (name, value) {
            const key = typeof name === 'string' ? name.toLowerCase() : undefined;
            if (!this.headersSent && credentialNames.has(key)) {
              if (mayClaim()) claim(follow, hop);
              if (follow.claimed && follow.deny.has(key)) return this;
              if (follow.claimed && key === 'cookie' && follow.cookieDeny.size > 0 && value !== undefined && value !== null) {
                const kept = cookieWithout(value, follow.cookieDeny);
                if (kept !== undefined) return original.call(this, name, kept);
                // Setting nothing in place of a Cookie leaves none; appending nothing adds none.
                if (method === 'setHeader' && this.getHeader('cookie') !== undefined) this.removeHeader('cookie');
                return this;
              }
            }
            return original.call(this, name, value);
          };
        }
      }
      const made = argumentsAsMade(args);
      const emit = request.emit;
      const watched = function (type, response) {
        const redirect = type === 'response' && HTTP_REDIRECTS.has(response?.statusCode)
          ? redirectOf(this, made, protocol, response, hop, names())
          : null;
        if (!redirect) return Reflect.apply(emit, this, arguments);
        const outer = current;
        current = redirect;
        try {
          return Reflect.apply(emit, this, arguments);
        } finally {
          current = outer;
        }
      };
      try {
        Object.defineProperty(request, 'emit', { value: watched, writable: true, configurable: true, enumerable: false });
      } catch {
        // A request that takes no own property is not watched.
      }
    },
  };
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
  if (typeof dc?.channel !== 'function') return null;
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

/**
 * The value of a header a request sent: as it holds it, or, where its headers were given as a list,
 * which Node writes out as given and does not hold, from that list (a list of values where it repeats).
 */
function sentHeader(request, headers, name) {
  const held = request.getHeader(name);
  if (held !== undefined || !Array.isArray(headers)) return held;
  const values = headerEntries(headers)
    .filter(([key, value]) => typeof key === 'string' && key.toLowerCase() === name && value !== undefined && value !== null)
    .map(([, value]) => value);
  return values.length === 0 ? undefined : values.length === 1 ? values[0] : values.flat();
}

/**
 * The origins a client may follow a Location to, from the URL it was sent to: as the WHATWG URL parser
 * reads it (fetch, undici, got) and as the legacy url.resolve reads it (node-fetch 2, follow-redirects
 * and so axios, needle, superagent): ends trimmed, backslashes as slashes, and an http or https scheme
 * with no slashes after it (`HTTP:host/x`) still naming a host, which WHATWG reads as a path when the
 * scheme is the base's. null where a reading cannot be worked out (a Location one parser refuses): the
 * credentials are then judged for any request that follows. An empty set where no reading is http or
 * https, which none of these clients follows.
 */
export function locationOrigins(location, base) {
  const origins = new Set();
  let unsure = false;
  const add = (text) => {
    try {
      const url = new URL(text);
      if (url.protocol === 'http:' || url.protocol === 'https:') origins.add(url.origin);
    } catch {
      unsure = true;
    }
  };
  try {
    const url = new URL(location, base);
    if (url.protocol === 'http:' || url.protocol === 'https:') origins.add(url.origin);
  } catch {
    unsure = true;
  }
  // eslint-disable-next-line no-control-regex
  const text = location.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/\\/g, '/');
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text);
  let protocol = base.protocol;
  let authority = null;
  if (scheme) {
    protocol = `${scheme[1].toLowerCase()}:`;
    if (protocol === 'http:' || protocol === 'https:') {
      const rest = text.slice(scheme[0].length);
      authority = rest.replace(/^\/+/, '');
      // Without slashes, a scheme the base has is read as a path by some resolvers.
      if (!rest.startsWith('/') && protocol === base.protocol) origins.add(base.origin);
    }
  } else if (text.startsWith('//')) authority = text.slice(2);
  else origins.add(base.origin);
  if (authority !== null) {
    const end = authority.search(/[/?#]/);
    const host = end < 0 ? authority : authority.slice(0, end);
    add(`${protocol}//${host.slice(host.lastIndexOf('@') + 1)}/`);
  }
  return unsure ? null : origins;
}

/**
 * The redirect a 3xx answer is: the origins a client may follow the Location to (null: any) and the
 * credentials sent, or null. `made` is the
 * request's arguments as it was made with them.
 */
function redirectOf(request, made, protocol, response, hop, credentialNames) {
  try {
    if (!response || !HTTP_REDIRECTS.has(response.statusCode)) return null;
    const location = response.headers?.location;
    if (typeof location !== 'string') return null;
    const target = extractHttpTarget(made, protocol);
    const index = optionsIndex(made);
    const headers = index < 0 ? undefined : made[index].headers;
    const sentTo = target ? requestUrl(target, index < 0 ? undefined : made[index]) : null;
    if (!sentTo) return null;
    const url = sentTo.href;
    const connected = connectedOrigin(target);
    const origins = locationOrigins(location, sentTo);
    if (origins !== null && origins.size === 0) return null;
    // The credentials carried along the chain keep the owner they were first sent to; a cookie, by name,
    // the owner it was first sent to, so a pair a cookie jar adds for a later host is that host's.
    const credentials = redirectCredentials(hop.carried, credentialNames, (name) => sentHeader(request, headers, name), url, connected);
    return credentials.length > 0 ? { origins, credentials } : null;
  } catch {
    return null;
  }
}

/**
 * The destination a `request(url[, options][, cb])` / `request(options[, cb])` call connects to.
 *
 * Resolved the way Node resolves it: the URL's fields first, then every field the options object
 * carries on top — so an `options.hostname` or `port` beats the URL's. `hostname` beats `host`, and an
 * absent host is `localhost`.
 */
function extractHttpTarget(args, defaultProtocol) {
  const first = args[0];
  try {
    if (typeof first === 'string' || first instanceof URL) {
      const url = new URL(String(first));
      const opts = args.find((a) => a && typeof a === 'object' && !(a instanceof URL));

      return targetOf({ ...optionsFromUrl(url), ...(opts ?? {}) }, defaultProtocol);
    }
    if (first && typeof first === 'object') return targetOf(first, defaultProtocol);
  } catch {
    /* fall through */
  }
  return null;
}

function activeCredentialPolicies(screens) {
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

function scopeHttpArguments(args, defaultProtocol, policies, transportVerifiable) {
  const input = args[0];
  const hasUrl = typeof input === 'string' || input instanceof URL;
  const index = hasUrl ? 1 : 0;
  const options = args[index] && typeof args[index] === 'object' ? args[index] : {};
  const source = hasUrl ? new URL(input) : null;
  const sourceOptions = source ? optionsFromUrl(source) : {};
  const effective = { ...sourceOptions, ...options };
  const protocol = effective.protocol || options._defaultAgent?.protocol || defaultProtocol;
  const fallbackPort = (options._defaultAgent?.protocol || defaultProtocol) === 'https:' ? 443 : 80;
  const defaultPort = options.agent?.defaultPort || options._defaultAgent?.defaultPort || fallbackPort;
  const port = effective.port || options.defaultPort || defaultPort;
  const host = effective.hostname || options.host || 'localhost';
  const authority = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const path = effective.path;
  // A custom socket factory can connect independently of the supplied authority.
  const unverifiedTransport = options.socketPath || typeof options.createConnection === 'function'
    || !transportVerifiable(options);
  // The origin of the host and port connected to: through a forward proxy, the proxy's own.
  const connected = unverifiedTransport ? null : httpOrigin(protocol, `${authority}:${port}`);
  let origin = options.method?.toUpperCase() === 'CONNECT' || (path && !String(path).startsWith('/'))
    ? null
    : connected;

  const configured = options.headers;
  let entries = [];
  if (Array.isArray(configured)) {
    for (let i = 0; i < configured.length; i += 2) entries.push(configured.slice(i, i + 2));
  } else if (configured) {
    entries = Object.entries(configured);
  }
  for (const [name, value] of entries) {
    if (typeof name === 'string' && name.toLowerCase() === 'host') origin = originWithHost(origin, value);
  }
  const denied = restrictedCredentials(policies, origin, connected);
  if (!denied.size) return { args, origin, connected };
  const filtered = entries.filter(([name]) => typeof name !== 'string' || !denied.has(name.toLowerCase()));
  const stripAuth = denied.has('authorization') && (options.auth || source?.username || source?.password);
  if (entries.length === filtered.length && !stripAuth) return { args, origin, connected };
  const scoped = { ...options };
  if (filtered.length !== entries.length) scoped.headers = Array.isArray(configured) ? filtered.flat() : Object.fromEntries(filtered);
  if (stripAuth) scoped.auth = undefined;
  const result = [...args];
  if (args[index] === options) result[index] = scoped;
  else result.splice(index, 0, scoped);
  return { args: result, origin, connected };
}

function scopeHttpInstance(request, origin, connected, policies) {
  let denied = restrictedCredentials(policies, origin, connected);
  for (const method of ['setHeader', 'appendHeader']) {
    const original = request[method];
    if (typeof original !== 'function') continue;
    request[method] = function (name, value) {
      const key = typeof name === 'string' ? name.toLowerCase() : undefined;
      if (denied.has(key)) return this;
      const result = original.call(this, name, value);
      if (key === 'host' && origin !== null && (method === 'appendHeader' || originWithHost(origin, value) === null)) {
        origin = null;
        denied = restrictedCredentials(policies, origin, connected);
        for (const header of denied) this.removeHeader(header);
      }
      return result;
    };
  }
  return request;
}

/** A URL's fields as the options Node derives from it. */
function optionsFromUrl(url) {
  const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const options = { protocol: url.protocol, hostname, path: `${url.pathname || '/'}${url.search}` };
  if (url.port !== '') options.port = Number(url.port);

  return options;
}

/**
 * Where a request goes. Its protocol, where the options give none, is its default agent's, then that of
 * the module it was made with (`defaultProtocol`), as Node picks it; http: where neither is known.
 */
function targetOf(options, defaultProtocol) {
  const host = normalizeHost(options.hostname || options.host) || 'localhost';
  const protocol = options.protocol || options._defaultAgent?.protocol || defaultProtocol || 'http:';
  const port = options.port ? `:${options.port}` : '';
  const path = options.path || '/';
  const authority = host.includes(':') ? `[${host}]` : host;

  return { url: `${protocol}//${authority}${port}${path}`, origin: `${protocol}//${authority}${port}`, host, method: options.method || 'GET' };
}

// Extract the bare host from a node http(s) options `host`/`hostname`, WITHOUT mangling IPv6.
// `[::1]:8080` → `::1`, bare `::1`/`fe80::1` → unchanged, `example.com:443` → `example.com`.
// (isInternalHost strips brackets and matches ::1 / fe80: / fc / fd, so this must not corrupt them.)
function normalizeHost(raw) {
  const host = String(raw || '').trim();
  const bracketed = /^\[([^\]]+)\]/.exec(host);
  if (bracketed) return bracketed[1];
  if ((host.match(/:/g) || []).length > 1) return host; // bare IPv6 — no host:port to split
  return host.split(':')[0];
}

// Given the addresses a hostname resolved to, return the first one the policy blocks (else null).
// Reuses the same `block` predicate as the hostname check, so egress rules + allowlist apply to
// the resolved IP too. Exported for tests.
export function screenResolved(addresses, target, block) {
  for (const a of addresses || []) {
    const ip = a && typeof a === 'object' ? a.address : a;
    if (ip && block(target.url, ip, target.method)) return ip;
  }
  return null;
}

// Build a DNS `lookup` that screens every resolved address before the socket connects, then hands
// back the vetted addresses (pinning the connection to what we checked). A blocked address errors the
// connection.
//
// Screening COMPOSES with a resolver on the caller's OPTIONS: a `lookup` there is the one this resolves
// through, so an app that brought its own keeps it and what gets screened is what that resolver
// answered. Replacing it would screen a resolution the app never asked for, and connect to an address
// its own resolver never returned.
//
// An AGENT is not reached from here, and cannot be: it can own resolution, or the whole connection, in
// ways a `lookup` on the request does not reach. Whether a given call resolved through this resolver is
// therefore not something this function knows, and nothing above claims it does.
//
// An error from that resolution is handed on as it arrived, so nothing connects and no coverage skip is
// owed — a skip is for a destination that WAS reached without its address being checked. A failure of
// OURS hands over the addresses that resolution already produced, so screening cannot be the thing that
// breaks a request that would otherwise have worked, and cannot be the thing that resolves a second
// time either.
export function withScreeningLookup(args, target, block, lookup, skip) {
  const own = callerLookup(args);
  const resolve = typeof own === 'function' ? own : lookup;
  const screeningLookup = (hostname, options, callback) => {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (!opts || typeof opts !== 'object') opts = {};

    // What the resolver answered, in the shape the caller asked for.
    const handOver = (list) => {
      if (opts.all) return cb(null, list);
      const first = list[0];
      if (!first) return cb(new Error(`Patchstack: could not resolve ${hostname}`));

      return cb(null, first.address, first.family);
    };

    // Whether the resolver has answered yet. A throw after it answered belongs to whatever ran next —
    // including the caller's own callback — and translating that into a resolver error would call the
    // caller back a second time.
    let answered = false;
    try {
      resolve(hostname, { ...opts, all: true }, (err, addresses) => {
        answered = true;
        if (err) return cb(err);
        const list = Array.isArray(addresses) ? addresses : [];
        let blocked;
        try {
          blocked = screenResolved(list, target, block);
        } catch {
          // OURS is the only failure this falls open for, and it falls open onto the addresses already
          // in hand — never onto a second resolution, which is how an address the screen would have
          // refused could end up being the one that connects.
          skip('screen-failed', { host: hostname });

          return handOver(list);
        }
        if (blocked) {
          return cb(new Error(`Patchstack blocked an outbound request to a disallowed address: ${target.host} resolved to ${blocked}`));
        }

        return handOver(list);
      });
    } catch (err) {
      // The resolver threw instead of answering: its failure either way, so it is forwarded exactly as
      // a callback error is. Retrying it unscreened would ask a resolver that just refused to list
      // addresses for a single one, and connect to whatever it then said.
      if (answered) throw err;

      return cb(err);
    }
  };
  screeningLookup[SCREENING] = true;
  return injectLookupOption(args, screeningLookup);
}

/** The resolver this call already carried on its options, if it carried one. */
function callerLookup(args) {
  for (const arg of args) {
    if (arg && typeof arg === 'object' && !(arg instanceof URL) && typeof arg.lookup === 'function') return arg.lookup;
  }

  return undefined;
}

// Return a new args array for http(s).request with our `lookup` set on the options object (cloned,
// never mutating the caller's object), inserting an options object when the call didn't pass one.
function injectLookupOption(args, lookup) {
  const first = args[0];
  if (first && typeof first === 'object' && !(first instanceof URL)) {
    return [{ ...first, lookup }, ...args.slice(1)];
  }
  const rest = args.slice(1);
  const optIdx = rest.findIndex((a) => a && typeof a === 'object' && !(a instanceof URL));
  if (optIdx !== -1) {
    const next = [...rest];
    next[optIdx] = { ...rest[optIdx], lookup };
    return [first, ...next];
  }
  const cbIdx = rest.findIndex((a) => typeof a === 'function');
  if (cbIdx === -1) return [first, { lookup }, ...rest];
  return [first, ...rest.slice(0, cbIdx), { lookup }, ...rest.slice(cbIdx)];
}

// What the guard's own fetch calls carry in their context: the hosts the call goes to and the addresses
// already screened for them. Shared by name, so every copy of this module reads every copy's record.
const OUTBOUND = Symbol.for('patchstack.connect.outbound');

/** The outbound record of the fetch call this code runs in, or null. */
/** An address the pre-screen passed for a name, as the outbound record keeps it. */
function checkedKey(host, address) {
  return `${normalizeHost(host)}\u0000${normalizeHost(String(address))}`;
}

function outboundRecord(registry) {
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
// A resolver that already screens what it returns.
const SCREENING = Symbol.for('patchstack.connect.screening-lookup');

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

/**
 * The host, port and options of a `Socket.prototype.connect` call, in the forms Node accepts: the
 * normalised array `net.connect` passes, an options object, or `(port[, host][, callback])`. Null for a
 * Unix socket or a named pipe, which reach no network address.
 */
function socketTarget(args) {
  const first = args[0];
  let options;
  if (Array.isArray(first)) options = first[0];
  else if (first && typeof first === 'object') options = first;
  else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    options = { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  } else return null;
  // Node opens a pipe only for a path it can use; an empty one connects over TCP to host and port.
  if (!options || typeof options !== 'object' || options.path) return null;
  const host = normalizeHost(options.host || 'localhost');
  const authority = host.includes(':') ? `[${host}]` : host;
  return { options, host, url: `tcp://${authority}:${options.port ?? ''}`, method: 'CONNECT' };
}

/** The arguments with `lookup` set on the connection's options, in the form they came in. */
function withSocketLookup(args, options, lookup) {
  const first = args[0];
  if (Array.isArray(first)) {
    const copy = first.slice();
    // `net.connect` marks its normalised arguments with a symbol; the copy carries it too.
    for (const key of Object.getOwnPropertySymbols(first)) copy[key] = first[key];
    copy[0] = { ...options, lookup };
    return [copy, ...args.slice(1)];
  }
  if (first && typeof first === 'object') return [{ ...options, lookup }, ...args.slice(1)];
  const callback = args.find((a) => typeof a === 'function');
  return callback ? [{ ...options, lookup }, callback] : [{ ...options, lookup }];
}

/** Whether a registered screen asked for every connection. */
function hasSocketScreens(registry) {
  for (const each of registry.screens) if (each.sockets) return true;
  return false;
}

function patchSocketConnect(net, registry) {
  const Socket = net?.Socket;
  const original = Socket?.prototype?.connect;
  if (typeof original !== 'function' || original.__patchstackGuarded || typeof net.isIP !== 'function') return null;
  const guardedConnect = function connect(...args) {
    if (registry.screens.size === 0) return Reflect.apply(original, this, args);
    const record = outboundRecord(registry);
    if (record === null && !hasSocketScreens(registry)) return Reflect.apply(original, this, args);
    let target;
    try {
      target = socketTarget(args);
    } catch {
      target = null;
    }
    if (!target) return Reflect.apply(original, this, args);
    // A connection to a host a screened fetch goes to answers to every screen, for the addresses the
    // pre-screen did not already check (a second answer from DNS); any other connection (a proxy on the
    // way, a client the application runs alongside) only to the screens that asked for every connection.
    const ofCall = record !== null && record.hosts.has(target.host);
    const screens = ofCall ? [...registry.screens] : [...registry.screens].filter((each) => each.sockets);
    if (screens.length === 0) return Reflect.apply(original, this, args);
    if (net.isIP(target.host) !== 0) {
      // A literal address the fetch named was screened as its host already.
      if (ofCall && !screens.some((each) => each.sockets)) return Reflect.apply(original, this, args);
      if (anyRefuses(screens, target.url, target.host, target.method)) {
        const error = refusal(target.host);
        // As a failed connection reports itself: asynchronously, through the socket.
        // Read through `globalThis`: edge bundlers warn on `process.nextTick`, and this runs on Node only.
        const { nextTick } = globalThis.process;
        nextTick(() => this.destroy(error));
        return this;
      }
      return Reflect.apply(original, this, args);
    }
    const resolving = screens.filter((each) => each.dns && !each.dns.isExempt(target.host));
    const own = target.options.lookup;
    // Nothing to resolve through, or a resolver that already screens: the connection goes on as it came.
    if (resolving.length === 0 || (typeof own === 'function' && own[SCREENING] === true)) return Reflect.apply(original, this, args);
    // An address the pre-screen already checked for this call is not asked about, or reported, twice by
    // the screens that judged the call's URL and method. The screens that asked for every connection judge
    // this one as a connection, to its port: where the calls in flight share one record (Node before 24),
    // it may be another client's connection to the same host.
    const block = (url, host, method) => {
      const checked = ofCall && record.addresses.has(checkedKey(target.host, host));
      return anyRefuses(checked ? resolving.filter((each) => each.sockets) : resolving, url, host, method);
    };
    const skip = (reason, detail) => {
      for (const each of resolving) each.skip(reason, detail);
    };
    let screened;
    try {
      // `withScreeningLookup` composes with a resolver the options carry, and hands back new options.
      const [options] = withScreeningLookup([target.options], target, block, resolving[0].dns.lookup, skip);
      screened = withSocketLookup(args, target.options, options.lookup);
    } catch {
      // The connection goes ahead with its addresses unscreened: said, as every other skip is.
      skip('screen-failed', { host: target.host });
      screened = args;
    }
    return Reflect.apply(original, this, screened);
  };
  guardedConnect.__patchstackGuarded = true;
  Socket.prototype.connect = guardedConnect;
  return () => {
    if (Socket.prototype.connect !== guardedConnect) return false;
    Socket.prototype.connect = original;
    return true;
  };
}
