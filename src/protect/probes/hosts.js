// Host comparisons that only the checks and the rule validator make: kept out of what the guard loads at
// startup, as they load only with the probe runtime.

import { normalizeHost } from './site.js';

/** The host text a value shows as written: the whole value, or a URL's authority. Lowercased and trimmed. */
function writtenHost(text) {
  const value = text.trim().toLowerCase();
  const at = value.indexOf('://');
  return { value, url: at !== -1, host: at === -1 ? value : value.slice(at + 3).split(/[/?#]/, 1)[0] };
}

const withoutPort = (host) => host.replace(/:\d*$/, '').replace(/\.$/, '');

/**
 * Why a listed host value given as a URL or origin cannot be used, or null. URL parsing reads its host,
 * and that has to be the host its text shows (lowercased, without port or trailing dot): escapes, tabs and
 * newlines, a backslash, userinfo, fullwidth letters or an IDN make them differ. An IPv6 address is
 * compared in the canonical form URL parsing gives it, so another spelling of one address is the same
 * host. For validating rules: `normalizeHost` reads values as before. Never throws.
 */
export function urlHostProblem(text) {
  if (typeof text !== 'string') return null;
  const { value, url, host } = writtenHost(text);
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(value).host;
  } catch {
    return 'not a URL';
  }
  let shown = host;
  // Only a bracketed address with an optional port: anything after it (userinfo, say) is compared as written.
  if (/^\[[0-9a-f:.]+\](?::\d*)?$/.test(host)) {
    try {
      shown = new URL(`http://${host}`).host;
    } catch {
      return 'not a URL';
    }
  }
  return withoutPort(parsed) === withoutPort(shown) ? null : 'the host URL parsing reads is not the host the text shows';
}

/** Whether a host value (a hostname, `Host` value, origin or URL) is written with a port number. */
export function hostHasPort(text) {
  if (typeof text !== 'string') return false;
  return /:\d+$/.test(writtenHost(text).host.replace(/^\[[^\]]*\]/, ''));
}

/** Whether `host` (any form `normalizeHost` reads) is one of the set's hostnames or under one of its `*.` patterns. */
export function hostInSet(host, set) {
  const name = normalizeHost(host);
  if (name === null || name.startsWith('*.')) return false;
  for (const entry of set) {
    if (entry === name) return true;
    if (entry.startsWith('*.') && name.endsWith(entry.slice(1)) && name.length > entry.length - 1) return true;
  }
  return false;
}
