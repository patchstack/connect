// Host comparisons that only the checks and the rule validator make: kept out of what the guard loads at
// startup, as they load only with the probe runtime.

import { normalizeHost } from './site.js';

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
