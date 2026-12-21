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
  shouldBlock, onBlock, onSkip, onWarning, dnsScreen = true, lookup, allowHosts, redirectSensitiveHeaders, sockets = false,
} = {}) {
  if (typeof shouldBlock !== 'function') return () => {};
  const sensitiveHeaders = credentialHeaderNames(redirectSensitiveHeaders);
  const exempt = new Set((allowHosts ?? []).map((h) => String(h).toLowerCase()));

  const block = (url, host, method) => {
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
  const own = { block, prescreen: resolvesToDisallowed, dns: screen, skip, sensitiveHeaders, sockets: sockets === true };
  registry.screens.add(own);

  // The outbound calls this guard makes (fetch, node:http/https) run in a context the socket screen below
  // recognises, so the connection a call opens is screened, and pinned, where the client resolves the name
  // itself: Node's fetch connects without consulting the pre-screen's resolution, so without this a name
  // could resolve to a public address for the screen and to an internal one for the socket.
  if (registry.context === undefined) registry.context = await outboundContext();

  // 1. global fetch — synchronous install, so it's active the instant this returns (no startup race).
  const originalFetch = globalThis.fetch;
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

    const discardResponseBody = async (response) => {
      try {
        await response?.body?.cancel?.();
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

      // Caller manages redirects itself (manual/error) → screen once, and the call goes on exactly as it
      // came. The destination is read off the arguments rather than off a Request built from them:
      // building one takes the body of a caller's Request, and that Request is the one to send.
      if (callerRedirect !== 'follow') {
        const destination = readableDestination(input, init);
        if (destination) {
          await screenUrl(destination.url, destination.method);
          return originalFetch(input, init);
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
        return originalFetch(input, init);
      }
      let url = cur.url;
      let method = cur.method;
      await screenUrl(url, method);

      // A caller managing redirects whose destination could only be read through a Request.
      if (callerRedirect !== 'follow') return originalFetch(input, init);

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
                ? await originalFetch(input, { ...(init || {}), ...referrerOptions, ...noIntegrity, redirect: 'manual' })
                : await originalFetch(cur, { ...callerOptions, ...referrerOptions, ...noIntegrity, redirect: 'manual' });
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
      const mod = await import(moduleName);
      if (registry.surfaces.has(moduleName)) continue;
      const release = patchHttpModule(mod.default ?? mod, registry);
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
function patchHttpModule(http, registry) {
  if (!http || typeof http.request !== 'function' || http.__patchstackGuarded) return null;
  const originalRequest = http.request;
  const originalGet = http.get;
  const OriginalClientRequest = typeof http.ClientRequest === 'function' ? http.ClientRequest : null;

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

  // Credentials a client re-sends after a redirect to another site are taken off (below).
  const redirects = redirectTracker(registry);
  const wrap = (original) =>
    function (...args) {
      const hop = redirects.prepare(args);
      const sent = guardArgs(hop.args);
      const request = original.apply(this, sent);
      redirects.watch(request, hop, sent);
      return request;
    };

  const guardedRequest = wrap(originalRequest);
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
      const hop = redirects.prepare(args);
      const screened = guardArgs(hop.args);

      const request = new.target
        ? Reflect.construct(OriginalClientRequest, screened, new.target)
        : Reflect.construct(OriginalClientRequest, screened);
      redirects.watch(request, hop, screened);
      return request;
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

const HTTP_REDIRECTS = new Set([301, 302, 303, 307, 308]);

const isAddress = (host) => host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host);
const headerText = (value) => (value === undefined || value === null ? undefined : Array.isArray(value) ? value.map(String).join(', ') : String(value));
/**
 * Whether a credential first sent to `owner` may go on to `next` after a redirect:
 *   - never from https to http;
 *   - to the same origin, to the same host moved from http to https on default ports, or to a host under
 *     its own;
 *   - a cookie also to the same host on another port, where a cookie is sent too.
 * A cookie never goes to a sibling host: telling one site's hosts from another tenant's on a shared
 * domain needs the public suffix list. Proxy-Authorization is judged by the proxy connected to.
 */
export function credentialMayFollow(name, owner, next) {
  const from = new URL(owner);
  const to = new URL(next);
  const a = from.hostname.toLowerCase();
  const b = to.hostname.toLowerCase();
  if (from.protocol === 'https:' && to.protocol === 'http:') return false;
  if (from.origin === to.origin) return true;
  if (name === 'cookie' && a === b) return true;
  if (b === a && from.protocol === 'http:' && to.protocol === 'https:' && from.port === '' && to.port === '') return true;
  return !isAddress(a) && b.endsWith(`.${a}`);
}

/**
 * Redirects that node:http clients follow themselves (node-fetch, follow-redirects and so axios).
 * While a 3xx answer with a Location, to a request that carried a credential header, is handed to the
 * client's listeners, the redirect is the one in hand: its Location's origin and the credentials sent.
 * node-fetch and follow-redirects send the next request from inside the listener; got strips
 * credentials itself. The first request made there, to that origin, sending one of the credentials again
 * unchanged, is the redirect followed. Each such credential is taken off where it may not follow, and
 * once taken off stays off along the chain, as fetch does. Nothing is held once the listeners return, so
 * a request made anywhere else, or later, is never changed.
 */
const REDIRECT_TRACKERS = new WeakMap();
function redirectTracker(registry) {
  let tracker = REDIRECT_TRACKERS.get(registry);
  if (!tracker) REDIRECT_TRACKERS.set(registry, (tracker = createRedirectTracker(registry)));
  return tracker;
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

function createRedirectTracker(registry) {
  // The redirect whose listeners are running, while they run.
  let current = null;
  const names = () => {
    const all = new Set(DEFAULT_REDIRECT_CREDENTIALS);
    for (const screen of registry.screens) for (const name of screen.sensitiveHeaders ?? []) all.add(name);
    return all;
  };
  const optionsIndex = (args) => {
    const first = args[0];
    if (typeof first === 'string' || first instanceof URL) return args.findIndex((a, i) => i > 0 && a && typeof a === 'object' && !(a instanceof URL));
    return first && typeof first === 'object' ? 0 : -1;
  };

  return {
    // The arguments to send: without the credentials a followed redirect may not carry on.
    prepare(args) {
      const redirect = current;
      if (!redirect || redirect.used || registry.screens.size === 0) return { args, carried: null };
      const index = optionsIndex(args);
      const options = index < 0 ? undefined : args[index];
      const target = extractHttpTarget(args);
      if (!target || options?.socketPath) return { args, carried: null };
      const next = requestUrl(target, options);
      if (!next || next.origin !== redirect.origin) return { args, carried: null };
      const headers = options?.headers && typeof options.headers === 'object' && !Array.isArray(options.headers) ? options.headers : null;
      // What the request sends, by lowercase name: every key of that name, and `auth` as authorization.
      const sent = new Map();
      const add = (name, entry) => {
        if (!sent.has(name)) sent.set(name, []);
        sent.get(name).push(entry);
      };
      for (const key of headers ? Object.keys(headers) : []) {
        const text = headerText(headers[key]);
        if (text !== undefined) add(key.toLowerCase(), { key, text });
      }
      if (typeof options?.auth === 'string' && typeof Buffer === 'function') {
        add('authorization', { auth: true, text: `Basic ${Buffer.from(options.auth).toString('base64')}` });
      }
      const carried = [];
      const dropKeys = new Set();
      let dropAuth = false;
      for (const credential of redirect.credentials) {
        const matches = (sent.get(credential.name) ?? []).filter((e) => e.text === credential.value);
        if (matches.length === 0) continue;
        const to = credential.name === 'proxy-authorization' ? connectedOrigin(target) : next.href;
        const stripped = credential.stripped || !credentialMayFollow(credential.name, credential.owner, to);
        carried.push(stripped ? { ...credential, stripped: true } : credential);
        if (!stripped) continue;
        for (const entry of matches) {
          if (entry.auth) dropAuth = true;
          else dropKeys.add(entry.key);
        }
      }
      if (carried.length === 0) return { args, carried: null };
      // One request follows one redirect.
      redirect.used = true;
      if (dropKeys.size === 0 && !dropAuth) return { args, carried };
      const copy = { ...options };
      if (dropKeys.size > 0) {
        copy.headers = {};
        for (const key of Object.keys(headers)) if (!dropKeys.has(key)) copy.headers[key] = headers[key];
      }
      if (dropAuth) delete copy.auth;
      const out = [...args];
      out[index] = copy;
      return { args: out, carried };
    },
    // A request that carries a credential, or carried one taken off, holds its 3xx answer while its
    // listeners run.
    watch(request, hop, args) {
      if (registry.screens.size === 0 || !request || typeof request.emit !== 'function' || typeof request.getHeader !== 'function') return;
      const credentialNames = names();
      let carries = hop.carried !== null;
      for (const name of credentialNames) {
        if (carries) break;
        if (request.getHeader(name) !== undefined) carries = true;
      }
      if (!carries) return;
      const target = extractHttpTarget(args);
      const index = optionsIndex(args);
      const url = target ? requestUrl(target, index < 0 ? undefined : args[index]) : null;
      if (!url) return;
      const emit = request.emit;
      const watched = function (type, ...rest) {
        const redirect = type === 'response' ? redirectOf(this, rest[0], url.href, connectedOrigin(target), hop, credentialNames) : null;
        if (!redirect) return emit.call(this, type, ...rest);
        const outer = current;
        current = redirect;
        try {
          return emit.call(this, type, ...rest);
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

/** The redirect a 3xx answer is: the Location's origin and the credentials sent, or null. */
function redirectOf(request, response, url, connected, hop, credentialNames) {
  try {
    if (!response || !HTTP_REDIRECTS.has(response.statusCode)) return null;
    const location = response.headers?.location;
    if (typeof location !== 'string') return null;
    const next = new URL(location, url);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') return null;
    const credentials = [...(hop.carried ?? [])];
    for (const name of credentialNames) {
      const value = headerText(request.getHeader(name));
      // Proxy-Authorization is the proxy's: it belongs to the host connected to, not the URL asked for.
      const owner = name === 'proxy-authorization' ? connected : url;
      if (value !== undefined && !credentials.some((c) => c.name === name && c.value === value)) credentials.push({ name, value, owner });
    }
    return credentials.length > 0 ? { origin: next.origin, credentials } : null;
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
function extractHttpTarget(args) {
  const first = args[0];
  try {
    if (typeof first === 'string' || first instanceof URL) {
      const url = new URL(String(first));
      const opts = args.find((a) => a && typeof a === 'object' && !(a instanceof URL));

      return targetOf({ ...optionsFromUrl(url), ...(opts ?? {}) });
    }
    if (first && typeof first === 'object') return targetOf(first);
  } catch {
    /* fall through */
  }
  return null;
}

/** A URL's fields as the options Node derives from it. */
function optionsFromUrl(url) {
  const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const options = { protocol: url.protocol, hostname, path: `${url.pathname || '/'}${url.search}` };
  if (url.port !== '') options.port = Number(url.port);

  return options;
}

function targetOf(options) {
  const host = normalizeHost(options.hostname || options.host) || 'localhost';
  const protocol = options.protocol || 'http:';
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
  if (!options || typeof options !== 'object' || typeof options.path === 'string') return null;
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
    // An address the pre-screen already checked for this call is not asked about, or reported, twice.
    const block = (url, host, method) => !(ofCall && record.addresses.has(checkedKey(target.host, host))) && anyRefuses(resolving, url, host, method);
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
