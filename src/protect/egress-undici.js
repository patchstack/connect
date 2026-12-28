// Credentials on the redirects undici follows itself. Loaded by the egress guard only where the runtime has
// diagnostics channels, so the edge bundle does not carry it at startup.
import {
  UNDICI_REDIRECTS,
  cookieWithout,
  credentialsFor,
  locationOrigins,
  redirectCredentialNames,
  redirectCredentials,
} from './egress-node.js';

/** The URL an undici request goes to: through a forward proxy, the absolute URL in its path. */
function undiciRequestUrl(request) {
  try {
    const path = typeof request.path === 'string' ? request.path : '/';
    if (/^https?:\/\//i.test(path)) return new URL(path);
    return new URL(path.startsWith('/') ? path : `/${path}`, String(request.origin));
  } catch {
    return null;
  }
}

/**
 * The values of a header an undici request sends. undici holds them as written lines (5.x, HTTP/1.1), a
 * flat [name, value, …] list whose value may be a list (6.x, 7.x), or an object.
 */
function undiciHeaderValues(headers, name) {
  const values = [];
  if (typeof headers === 'string') {
    for (const line of headers.split('\r\n')) {
      const colon = line.indexOf(':');
      if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === name) values.push(line.slice(colon + 1).trim());
    }
  } else if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === name) values.push(...(Array.isArray(headers[i + 1]) ? headers[i + 1] : [headers[i + 1]]));
    }
  } else if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name && value !== undefined && value !== null) values.push(...(Array.isArray(value) ? value : [value]));
    }
  }
  const sent = values.map(String);
  return sent.length === 0 ? undefined : sent.length === 1 ? sent[0] : sent;
}

/**
 * An undici request's headers without the names in `deny` and the cookie pairs named in `cookieDeny`, in
 * the form undici holds them; the headers themselves where nothing is taken off.
 */
function undiciHeadersWithout(headers, deny, cookieDeny) {
  let changed = false;
  // The value a header keeps: undefined where it is taken off.
  const kept = (name, value) => {
    const key = name.toLowerCase();
    if (deny.has(key)) {
      changed = true;
      return undefined;
    }
    if (key !== 'cookie' || cookieDeny.size === 0) return value;
    const left = cookieWithout(value, cookieDeny);
    if (left !== value) changed = true;
    return left;
  };
  let out;
  if (typeof headers === 'string') {
    out = '';
    for (const line of headers.split('\r\n')) {
      if (line === '') continue;
      const colon = line.indexOf(':');
      if (colon <= 0) {
        out += `${line}\r\n`;
        continue;
      }
      const value = kept(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
      if (value !== undefined) out += `${line.slice(0, colon)}: ${value}\r\n`;
    }
  } else if (Array.isArray(headers)) {
    out = [];
    for (let i = 0; i + 1 < headers.length; i += 2) {
      const value = kept(String(headers[i]), headers[i + 1]);
      if (value !== undefined) out.push(headers[i], value);
    }
  } else if (headers && typeof headers === 'object') {
    out = {};
    for (const [key, value] of Object.entries(headers)) {
      const left = kept(key, value);
      if (left !== undefined) out[key] = left;
    }
  } else return headers;
  return changed ? out : headers;
}

/** A response header from undici's raw [name, value, …] list, as text, or undefined. */
function undiciRawHeader(raw, name) {
  if (!Array.isArray(raw)) return undefined;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === name) return String(raw[i + 1]);
  }
  return undefined;
}

/** Whether the request being made is made by fetch's redirect step: its name on the call stack. */
function madeByFetchRedirect() {
  const limit = Error.stackTraceLimit;
  const prepare = Error.prepareStackTrace;
  try {
    Error.stackTraceLimit = 64;
    Error.prepareStackTrace = (_, frames) => frames;
    const frames = new Error().stack;
    return Array.isArray(frames) && frames.some((frame) => frame?.getFunctionName?.() === 'httpRedirectFetch');
  } catch {
    return false;
  } finally {
    Error.stackTraceLimit = limit;
    Error.prepareStackTrace = prepare;
  }
}

/**
 * Redirects undici follows itself: the `undici` package's `fetch`, its redirect handler (`maxRedirections`,
 * the redirect interceptor) and a `fetch` saved before the guard wrapped the global one, in every copy
 * and version that announces its requests on the `undici:request:*` diagnostics channels (5.x to 7.x,
 * and Node's own). Each request is announced before it is written, with its headers still open to change,
 * and each answer as it comes.
 *
 * undici's redirect handler makes the next request while undici hands it the end of a 3xx answer with a
 * Location, to a request that sent a credential header or carried one taken off: a request made there, to
 * the Location's origin, that sends one of those credentials again is the redirect followed. Each
 * credential is taken off where it may not follow, as for node:http, and stays off along the chain.
 *
 * fetch makes its follow from its redirect step (`httpRedirectFetch`, known by its name on the call
 * stack). No channel says which redirect such a request follows, so every credential header is taken off
 * it, to the same origin too. A request made anywhere else, such as one an application makes itself after
 * `redirect: 'manual'`, is never changed.
 */
export function createUndiciRedirectTracker(registry) {
  // The redirect whose answer's end undici is handing over, while it does.
  let current = null;
  // Whether a redirect with a credential was answered yet: until one is, no request is a follow and the
  // call stack is not read.
  let redirected = false;
  // The credentials carried to each request that followed a redirect.
  const carriedTo = new WeakMap();

  const create = (message) => {
    const request = message?.request;
    if (!request || registry.screens.size === 0 || !redirected) return;
    try {
      const next = undiciRequestUrl(request);
      const headers = request.headers;
      let deny;
      let cookieDeny = new Set();
      if (current !== null && !current.used && (next === null || current.origins === null || current.origins.has(next.origin))) {
        if (!current.credentials.some((credential) => undiciHeaderValues(headers, credential.name) !== undefined)) return;
        current.used = true;
        const connected = typeof request.origin === 'string' ? request.origin : String(request.origin ?? '');
        const decision = credentialsFor(current, next, connected || null);
        carriedTo.set(request, decision.carried);
        ({ deny, cookieDeny } = decision);
      } else {
        deny = redirectCredentialNames(registry);
        if (![...deny].some((name) => undiciHeaderValues(headers, name) !== undefined) || !madeByFetchRedirect()) return;
      }
      const stripped = undiciHeadersWithout(headers, deny, cookieDeny);
      if (stripped !== headers) request.headers = stripped;
    } catch {
      // A request undici holds in a shape not read here is left as it is.
    }
  };

  const answered = (message) => {
    const request = message?.request;
    const response = message?.response;
    if (!request || registry.screens.size === 0 || !UNDICI_REDIRECTS.has(response?.statusCode)) return;
    try {
      const location = undiciRawHeader(response.headers, 'location');
      const url = undiciRequestUrl(request);
      if (location === undefined || url === null) return;
      const origins = locationOrigins(location, url);
      if (origins !== null && origins.size === 0) return;
      const connected = typeof request.origin === 'string' ? request.origin : url.origin;
      const credentials = redirectCredentials(
        carriedTo.get(request), redirectCredentialNames(registry), (name) => undiciHeaderValues(request.headers, name), url.href, connected,
      );
      if (credentials.length === 0) return;
      redirected = true;
      const redirect = { origins, credentials, used: false };
      // undici's redirect handler makes the next request while the answer's end is handed to it: onComplete
      // up to undici 7, onResponseEnd from undici 8.
      for (const hook of ['onComplete', 'onResponseEnd']) {
        const end = request[hook];
        if (typeof end !== 'function') continue;
        Object.defineProperty(request, hook, {
          configurable: true,
          writable: true,
          enumerable: false,
          value: function (...args) {
            const outer = current;
            current = redirect;
            try {
              return Reflect.apply(end, this, args);
            } finally {
              current = outer;
            }
          },
        });
      }
    } catch {
      // An answer not read here leaves the redirect unwatched.
    }
  };
  return { create, answered };
}
