const WEB_SCHEMES = new Set(['http:', 'https:']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// C0 controls and DEL. Browsers drop tab, CR and LF anywhere in a URL and trim the rest at the ends,
// so `/\t/evil.example` arrives as `//evil.example`. No legitimate destination carries one.
const CONTROL = /[\u0000-\u001f\u007f]/;
const ESCAPED_ASCII = /%([0-7][0-9a-f])/gi;
const STRIPPED_BY_BROWSERS = /[\t\n\r]/g;
const LEADING_AUTHORITY = /^[/\\]{2}/;

// A data property the object itself holds: a polluted Object.prototype cannot select a route.
function ownValue(object, key) {
  if (object === null || typeof object !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function positiveLimit(name, value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function configuredOrigin(name, value) {
  const failure = `${name} must contain absolute http or https origins without credentials, a path, a query or a fragment`;
  if (typeof value !== 'string' || CONTROL.test(value)) throw new TypeError(failure);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(failure);
  }
  if (!WEB_SCHEMES.has(url.protocol) || url.username !== '' || url.password !== '' ||
      url.pathname !== '/' || url.search !== '' || url.hash !== '' || /[?#]/.test(value)) {
    throw new TypeError(failure);
  }
  // Serialized origins carry the port only when it is not the scheme default and the host in its
  // ASCII (punycode) form, so equal strings mean the same origin.
  return url.origin;
}

function originList(name, value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array of origins`);
  return value.map(entry => configuredOrigin(name, entry));
}

// A path a later decoding step, a proxy or an older parser could still read as `//host`. Directus
// returned `//attacker.example` after the WHATWG parser collapsed `/..//attacker.example`.
function ambiguousPath(pathname) {
  const decoded = pathname
    .replace(ESCAPED_ASCII, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(STRIPPED_BY_BROWSERS, '');
  return LEADING_AUTHORITY.test(decoded);
}

/** Check redirect destinations against the application's public origins and explicit allowlists. */
export function createRedirectPolicy(options) {
  const { publicOrigins, externalOrigins, routes, fallback = '/', maxLength = 4_096 } = options ?? {};
  const publicList = typeof publicOrigins === 'string' ? [publicOrigins] : publicOrigins;
  if (!Array.isArray(publicList) || publicList.length === 0) {
    throw new TypeError('publicOrigins must be an origin or a non-empty array of origins');
  }
  const primaryOrigins = publicList.map(entry => configuredOrigin('publicOrigins', entry));
  const publicSet = new Set(primaryOrigins);
  const defaultBase = new URL(primaryOrigins[0]);
  const lengthLimit = positiveLimit('maxLength', maxLength);
  const sharedExternal = new Set(originList('externalOrigins', externalOrigins));

  const routeExternal = new Map();
  if (routes !== undefined) {
    if (routes === null || typeof routes !== 'object' || Array.isArray(routes)) {
      throw new TypeError('routes must be a record of route redirect settings');
    }
    for (const [routeId, route] of Object.entries(routes)) {
      if (routeId.trim() === '' || route === null || typeof route !== 'object' || Array.isArray(route)) {
        throw new TypeError('routes must map non-empty route IDs to redirect settings');
      }
      const own = ownValue(route, 'externalOrigins');
      routeExternal.set(routeId, new Set([...sharedExternal, ...originList(`routes.${routeId}.externalOrigins`, own)]));
    }
  }

  let fallbackLocation;
  const deny = reason => ({ allowed: false, reason, location: fallbackLocation });

  function check(target, context) {
    const routeId = ownValue(context, 'routeId');
    const base = ownValue(context, 'base');
    let allowedExternal = sharedExternal;
    if (routeId !== undefined) {
      allowedExternal = routeExternal.get(routeId);
      if (allowedExternal === undefined) throw new TypeError(`No redirect settings for route ${String(routeId)}`);
    }

    let baseUrl = defaultBase;
    if (base !== undefined) {
      try {
        baseUrl = new URL(String(base));
      } catch {
        return deny('untrusted-base');
      }
      // `blob:https://app.example/…` reports the inner origin, so the scheme is checked too.
      if (!WEB_SCHEMES.has(baseUrl.protocol) || !publicSet.has(baseUrl.origin)) return deny('untrusted-base');
    }

    if (typeof target !== 'string') return deny('invalid');
    if (target.length > lengthLimit) return deny('too-long');
    if (target.trim() === '') return deny('invalid');
    if (CONTROL.test(target)) return deny('control-character');

    let url;
    try {
      // The WHATWG parser is the browser's: backslashes, dot segments, IDNA and default ports are
      // resolved here exactly as they will be when the browser follows the Location header.
      url = new URL(target, baseUrl);
    } catch {
      return deny('invalid');
    }
    if (!WEB_SCHEMES.has(url.protocol)) return deny('scheme');
    if (url.username !== '' || url.password !== '') return deny('credentials');

    let kind;
    if (url.origin === baseUrl.origin) kind = 'same-origin';
    else if (publicSet.has(url.origin)) kind = 'public';
    else if (allowedExternal.has(url.origin)) kind = 'external';
    else return deny('origin');
    if (ambiguousPath(url.pathname)) return deny('ambiguous-path');

    // Serialized from the parsed URL, never the input: the path cannot start with `//`, and every
    // character a browser would strip or reinterpret is already resolved or percent-encoded.
    const location = kind === 'same-origin' ? url.pathname + url.search + url.hash : url.href;
    return { allowed: true, kind, location };
  }

  const fallbackDecision = check(typeof fallback === 'string' ? fallback : undefined);
  if (!fallbackDecision.allowed) throw new TypeError('fallback must be a destination the policy allows');
  // A relative fallback stays on the request's origin. One with a scheme names a fixed destination,
  // serialized as it was checked: resolved against the default base, so a scheme-relative `http:x`
  // stays a path on the public origin rather than becoming the host `x`.
  fallbackLocation = URL.canParse(fallback) ? new URL(fallback, defaultBase).href : fallbackDecision.location;

  function redirect(target, init) {
    const status = ownValue(init, 'status') ?? 302;
    const headers = ownValue(init, 'headers');
    if (!REDIRECT_STATUSES.has(status)) throw new RangeError('status must be 301, 302, 303, 307 or 308');
    const responseHeaders = new Headers(headers);
    responseHeaders.set('location', check(target, { routeId: ownValue(init, 'routeId'), base: ownValue(init, 'base') }).location);
    return new Response(null, { status, headers: responseHeaders });
  }

  return Object.freeze({ check, redirect });
}
