// The egress guard's Node surfaces (see `egress.js`): `node:http`/`node:https` and `node:net`, the
// credentials on the redirects those modules and undici follow themselves, and the application's own
// server, which a call to itself reaches. Loaded by the guard only where the runtime has one of those
// modules, so an edge guard does not evaluate it at startup.
import { httpOrigin, originWithHost, restrictedCredentials } from './credential-origins.js';
import {
  activeCredentialPolicies,
  anyRefuses,
  checkedKey,
  DEFAULT_REDIRECT_CREDENTIALS,
  normalizeHost,
  outboundRecord,
  refusal,
} from './egress.js';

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

// Wrap http(s).request/get — and, on node:http, the ClientRequest constructor they build — so a
// blocked destination throws before the socket opens.
export function patchHttpModule(http, registry, protocol) {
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
        // The call goes on with the arguments it came with. Nothing is counted as unscreened traffic:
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

/** A URL's href without its fragment, or null where it does not parse. */
function withoutFragment(text, base) {
  try {
    const url = new URL(text, base);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

// How long after its listeners a redirect waits, without a store, for the request that follows it.
const FOLLOW_WINDOW_MS = 2000;

// Holds the redirect for what its response listeners run later too: got from 15 makes the next request
// after an await. Only on Node 24 and later, where it costs a promise nothing: before that, running one
// slows every await in the process from then on. There, and on a runtime with no getBuiltinModule, the
// redirect is in hand while the listeners run, and for a short while after for a request to the exact
// URL its Location names.
function redirectStore() {
  try {
    const major = Number(String(globalThis.process?.versions?.node ?? '').split('.')[0]);
    if (!(major >= 24)) return null;
    const AsyncLocalStorage = globalThis.process?.getBuiltinModule?.('node:async_hooks')?.AsyncLocalStorage;
    return typeof AsyncLocalStorage === 'function' ? new AsyncLocalStorage() : null;
  } catch {
    return null;
  }
}

function createRedirectTracker(registry) {
  // The redirect whose listeners are running, while they run, and what they go on to run.
  let current = null;
  // Without a store: the redirect whose listeners have run, for a request to its Location (`href`) until
  // `until`.
  let pending = null;
  const store = redirectStore();
  const waiting = () => {
    if (pending && (pending.redirect.used || Date.now() > pending.until)) pending = null;
    return pending;
  };
  const inHand = (href) => {
    if (store) return store.getStore() ?? null;
    if (current) return current;
    return waiting() && href !== undefined && pending.hrefs.includes(withoutFragment(href)) ? pending.redirect : null;
  };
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
      if (registry.screens.size === 0 || (store ? !store.getStore() : !current && !waiting())) return none;
      const index = optionsIndex(args);
      const options = index < 0 ? undefined : args[index];
      if (options?.socketPath) return none;
      const target = extractHttpTarget(args, protocol);
      const next = target ? requestUrl(target, options) : null;
      const redirect = inHand(next?.href);
      if (!redirect || redirect.used) return none;
      if (next && redirect.origins !== null && !redirect.origins.has(next.origin)) return none;
      // Each credential of the redirect, judged for this request by name; a cookie by the name of each pair.
      const { deny, cookieDeny, carried } = credentialsFor(redirect, next, target ? connectedOrigin(target) : null);
      const hop = { args, carried: null, follow: { redirect, carried, deny, cookieDeny, claimed: false, unknown: next === null, href: next?.href } };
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
        // Only from the redirect's listeners can a request become the redirect followed.
        const mayClaim = () => !follow.claimed && !follow.redirect.used && inHand(follow.href) === follow.redirect;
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
        if (store) return store.run(redirect, () => Reflect.apply(emit, this, arguments));
        const outer = current;
        current = redirect;
        try {
          return Reflect.apply(emit, this, arguments);
        } finally {
          current = outer;
          if (!redirect.used && redirect.next.length > 0) pending = { redirect, hrefs: redirect.next, until: Date.now() + FOLLOW_WINDOW_MS };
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
    // Where the Location sends the request that follows, without its fragment, which a request does not
    // send: read as the bytes Node gives it (latin1) and as UTF-8, which is how got reads it.
    const next = [];
    const utf8 = globalThis.Buffer ? globalThis.Buffer.from(location, 'latin1').toString('utf8') : location;
    for (const text of new Set([location, utf8])) {
      const href = withoutFragment(text, sentTo);
      if (href !== null) next.push(href);
    }
    return credentials.length > 0 ? { origins, credentials, next } : null;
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
// A resolver that already screens what it returns.
const SCREENING = Symbol.for('patchstack.connect.screening-lookup');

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

export function patchSocketConnect(net, registry) {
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
