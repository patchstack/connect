import { HEADER_NAME } from './rules/contract.js';

const HTTP_AUTHORITY = /^[^\s/?#\\]+$/u;

export function parseCredentialOrigins(value) {
  const policy = new Map();
  if (value === undefined) return policy;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('egressCredentialOrigins must map HTTP header names to lists of origins');
  }
  for (const [name, origins] of Object.entries(value)) {
    const header = name.toLowerCase();
    if (HEADER_NAME.exec(name)?.[0] !== name || policy.has(header) || !Array.isArray(origins)) {
      throw new TypeError('egressCredentialOrigins requires unique HTTP header names and lists of origins');
    }
    const normalized = new Set();
    for (const origin of origins) {
      let url;
      try {
        if (typeof origin === 'string' && /^https?:\/\/[^\s/?#\\]+\/?$/iu.test(origin)) {
          url = new URL(origin);
        }
      } catch {
        // The same configuration error applies to invalid or non-origin URLs.
      }
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
          url.pathname !== '/' || url.search || url.hash) {
        throw new TypeError('egressCredentialOrigins requires exact HTTP or HTTPS origins');
      }
      normalized.add(url.origin);
    }
    policy.set(header, normalized);
  }
  return policy;
}

/**
 * The configured headers a request may not send. Each is judged against the request's target origin,
 * except Proxy-Authorization, which is for the proxy: it is judged against the origin the request connects
 * to (`connected`, the same as the target's when no proxy is in between).
 */
export function restrictedCredentials(policies, origin, connected = origin) {
  const restricted = new Set();
  for (const policy of policies) {
    for (const [name, origins] of policy) {
      if (!origins.has(name === 'proxy-authorization' ? connected : origin)) restricted.add(name);
    }
  }
  return restricted;
}

export function httpOrigin(protocol, authority) {
  if ((protocol !== 'http:' && protocol !== 'https:') || !HTTP_AUTHORITY.test(authority)) return null;
  try {
    const url = new URL(`${protocol}//${authority}`);
    if (url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) return url.origin;
  } catch {
    // An origin that cannot be established is outside every configured scope.
  }
  return null;
}

export function originWithHost(origin, host) {
  if (origin === null || host === undefined || host === null) return origin;
  const protocol = origin.startsWith('https://') ? 'https:' : 'http:';
  return typeof host === 'string' && httpOrigin(protocol, host) === origin ? origin : null;
}
