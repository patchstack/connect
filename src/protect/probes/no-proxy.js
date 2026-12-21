// A NO_PROXY list read as the corrected HTTP clients read it: names compared in one canonical form
// (lowercase, no trailing dot, IDN as punycode, IPv6 compressed and without brackets, an IPv4-mapped IPv6
// address as its IPv4 address), the loopback names and addresses as one host, and CIDR ranges.

const LIMIT_ENTRIES = 256;
const LIMIT_TEXT = 8192;

/** A host, origin or URL as `{ host, port }`: the canonical name and the port (the scheme's default for a URL, else 0). */
export function canonicalHost(value) {
  if (typeof value !== 'string' || value === '' || value.length > 2048) return null;
  let text = value.trim();
  let url;
  let port = 0;
  try {
    if (text.includes('://')) {
      url = new URL(text);
      const scheme = url.protocol;
      port = url.port !== '' ? Number(url.port) : scheme === 'https:' || scheme === 'wss:' ? 443 : scheme === 'http:' || scheme === 'ws:' ? 80 : 0;
    } else {
      // A bare IPv6 address takes brackets to be read as a host.
      if (!text.startsWith('[') && (text.match(/:/g) ?? []).length > 1) text = `[${text}]`;
      if (/[/?#@\s\\]/.test(text)) return null;
      url = new URL(`http://${text}`);
      const given = /(?:^[^:]*|\]):(\d+)$/.exec(text);
      port = given ? Number(given[1]) : 0;
    }
  } catch {
    return null;
  }
  const host = canonicalName(url.hostname);
  return host === null ? null : { host, port };
}

/** A hostname as the URL parser gives it, in the form compared here. */
function canonicalName(hostname) {
  let host = hostname.toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  if (host === '') return null;
  // An IPv4-mapped IPv6 address, which the URL parser writes as ::ffff:7f00:1, is that IPv4 address.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    host = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return host;
}

const isIPv4 = (host) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
const isIPv6 = (host) => host.includes(':');

function ipv4Number(host) {
  return host.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

/** An IPv6 address (compressed, as the URL parser writes it) as eight 16-bit groups. */
function ipv6Groups(host) {
  const [head, tail] = host.includes('::') ? host.split('::') : [host, null];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === null ? [] : new Array(8 - left.length - right.length).fill('0');
  const groups = [...left, ...fill, ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function inRange(host, range) {
  if (range.v4) {
    if (!isIPv4(host)) return false;
    if (range.bits === 0) return true;
    const mask = range.bits === 32 ? 0xffffffff : ~(0xffffffff >>> range.bits) >>> 0;
    return ((ipv4Number(host) & mask) >>> 0) === ((range.base & mask) >>> 0);
  }
  if (!isIPv6(host)) return false;
  const groups = ipv6Groups(host);
  if (!groups) return false;
  let bits = range.bits;
  for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
    const take = Math.min(16, bits);
    const mask = (0xffff << (16 - take)) & 0xffff;
    if ((groups[i] & mask) !== (range.groups[i] & mask)) return false;
  }
  return true;
}

/** Whether a canonical host is this machine: localhost, 127.0.0.0/8, ::1, 0.0.0.0 or ::. */
export function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host === '::' || host === '0.0.0.0' || (isIPv4(host) && host.startsWith('127.'));
}

/** One NO_PROXY entry, read; null where it names nothing. */
function readEntry(raw) {
  let text = raw.toLowerCase();
  const cidr = /^\[?([0-9a-f:.]+)\]?\/(\d{1,3})$/.exec(text);
  if (cidr) {
    const base = canonicalHost(cidr[1]);
    const bits = Number(cidr[2]);
    if (!base) return null;
    // An IPv4-mapped IPv6 range is that IPv4 range.
    // Any spelling of one: an IPv6 address that reads as IPv4.
    const mapped = cidr[1].includes(':') && isIPv4(base.host);
    if (mapped && bits >= 96) return { range: { v4: true, base: ipv4Number(base.host), bits: bits - 96 } };
    if (mapped) return null;
    if (isIPv4(base.host) && bits <= 32) return { range: { v4: true, base: ipv4Number(base.host), bits } };
    const groups = isIPv6(base.host) ? ipv6Groups(base.host) : null;
    return groups && bits <= 128 ? { range: { v4: false, groups, bits } } : null;
  }
  // `*.name` and `.name` cover the name and every host under it; `*name` covers names ending with it.
  let suffix = null;
  if (text.startsWith('*.') || text.startsWith('.')) {
    suffix = 'domain';
    text = text.replace(/^\*?\.+/, '');
  } else if (text.startsWith('*')) {
    suffix = 'text';
    text = text.slice(1);
    // A name suffix is compared as written: one outside ASCII has no punycode of its own.
    if (/[^\x00-\x7f]/.test(text)) return { unknown: true };
  }
  const at = canonicalHost(text);
  if (!at) return null;
  return { host: at.host, port: at.port, suffix };
}

/**
 * A matcher for a NO_PROXY value: `(host, origin or URL) => whether a request to it goes direct`,
 * undefined where it cannot be read. Undefined for every host where the value is not a string.
 */
export function fixedNoProxyMatcher(text) {
  if (typeof text !== 'string' || text.length > LIMIT_TEXT) return () => undefined;
  if (text === '') return () => false;
  const entries = [];
  let all = false;
  // An entry that cannot be read leaves a host no other entry matches unknown.
  let unknown = false;
  const list = text.split(/[\s,]+/);
  // A value at the length limit may have been cut: its last entry is not trusted.
  if (text.length >= LIMIT_TEXT - 1) list.pop();
  for (const raw of list) {
    if (raw === '') continue;
    if (raw === '*') {
      all = true;
      break;
    }
    const entry = readEntry(raw);
    if (entry?.unknown) unknown = true;
    else if (entry) entries.push(entry);
    if (entries.length >= LIMIT_ENTRIES) break;
  }
  return (value) => {
    const at = canonicalHost(value);
    if (at === null) return undefined;
    if (all) return true;
    const matched = entries.some((e) => {
      if (e.range) return inRange(at.host, e.range);
      if (e.port && e.port !== at.port) return false;
      if (e.suffix === 'domain') return at.host === e.host || at.host.endsWith(`.${e.host}`);
      if (e.suffix === 'text') return at.host.endsWith(e.host);
      return at.host === e.host || (isLoopback(at.host) && isLoopback(e.host));
    });
    return matched ? true : unknown ? undefined : false;
  };
}
