// A small semver range matcher for probe rules: `versions` says which releases of a package a rule
// targets. Supports what npm advisories use — comparators (`<`, `<=`, `>`, `>=`, `=`), caret and tilde
// ranges, x-ranges and partial versions, hyphen ranges, and `||`. A version with a prerelease tag is read
// as npm reads it against a comparator set that names a prerelease of the same major.minor.patch, and
// otherwise as that release: a prerelease of a version a rule targets (`15.0.0-canary.5` under
// `>=15.0.0 <15.0.4`) runs the code the rule is about, so it counts as affected, where npm would leave it
// out. Anything it cannot read never matches: a rule with an unreadable range targets nothing.

const VERSION = /^\s*v?=?\s*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/;
const PARTIAL = /^v?=?(\d+|[xX*])?(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(text) {
  if (typeof text !== 'string' || text.length > 256) return null;
  const m = VERSION.exec(text);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}

export function compareVersions(a, b) {
  for (const k of ['major', 'minor', 'patch']) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return +x < +y ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const v = (major, minor, patch, pre = []) => ({ major, minor, patch, pre });
const ZERO_PRE = ['0'];

/**
 * Comparator set → list of `{ op, version }`, or null when it cannot be read. `strict` also refuses a
 * version with no major number (`v`, `=`, `-1.2`), which would otherwise read as every version.
 */
function comparators(set, strict = false) {
  // GitHub advisories write `>= 1.0.0, < 1.2.6`; a comma joins comparators like a space does.
  const text = set.replace(/,/g, ' ').trim();
  if (text === '' || text === '*' || text === 'x' || text === 'X') return [];
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
  if (hyphen) {
    const lo = partial(hyphen[1], strict);
    const hi = partial(hyphen[2], strict);
    if (!lo || !hi) return null;
    const out = [];
    if (lo.major !== null) out.push({ op: '>=', version: v(lo.major, lo.minor ?? 0, lo.patch ?? 0, lo.pre) });
    if (hi.major !== null) {
      if (hi.minor === null) out.push({ op: '<', version: v(hi.major + 1, 0, 0, ZERO_PRE) });
      else if (hi.patch === null) out.push({ op: '<', version: v(hi.major, hi.minor + 1, 0, ZERO_PRE) });
      else out.push({ op: '<=', version: v(hi.major, hi.minor, hi.patch, hi.pre) });
    }
    return out;
  }
  const out = [];
  // `>= 1.2` is written with a space as often as without.
  const tokens = text.replace(/(<=|>=|<|>|=|\^|~)\s+/g, '$1').split(/\s+/);
  for (const token of tokens) {
    const m = /^(<=|>=|<|>|=|\^|~>?)?(.*)$/.exec(token);
    const op = m[1] ?? '';
    const p = partial(m[2], strict);
    if (!p) return null;
    const expanded = expand(op, p);
    if (!expanded) return null;
    out.push(...expanded);
  }
  return out;
}

function partial(text, strict = false) {
  const m = PARTIAL.exec(text);
  if (!m || (strict && m[1] === undefined)) return null;
  const num = (s) => (s === undefined || /^[xX*]$/.test(s) ? null : +s);
  const major = num(m[1]);
  const minor = major === null ? null : num(m[2]);
  const patch = minor === null ? null : num(m[3]);
  return { major, minor, patch, pre: m[4] ? m[4].split('.') : [] };
}

function expand(op, p) {
  const { major, minor, patch, pre } = p;
  if (major === null) return op === '<' || op === '>' ? [{ op: '<', version: v(0, 0, 0, ZERO_PRE) }] : [];
  const full = minor !== null && patch !== null;
  const lower = v(major, minor ?? 0, patch ?? 0, pre);
  const nextUnit = minor === null ? v(major + 1, 0, 0, ZERO_PRE) : v(major, minor + 1, 0, ZERO_PRE);
  switch (op) {
    case '':
    case '=':
      return full ? [{ op: '=', version: lower }] : [{ op: '>=', version: lower }, { op: '<', version: nextUnit }];
    case '>=':
      return [{ op: '>=', version: lower }];
    case '<':
      return [{ op: '<', version: full ? lower : v(major, minor ?? 0, 0, ZERO_PRE) }];
    case '>':
      return full ? [{ op: '>', version: lower }] : [{ op: '>=', version: v(nextUnit.major, nextUnit.minor, 0) }];
    case '<=':
      return full ? [{ op: '<=', version: lower }] : [{ op: '<', version: nextUnit }];
    case '~':
    case '~>':
      return [{ op: '>=', version: lower }, { op: '<', version: nextUnit }];
    case '^': {
      let upper;
      if (major > 0 || minor === null) upper = v(major + 1, 0, 0, ZERO_PRE);
      else if (minor > 0 || patch === null) upper = v(0, minor + 1, 0, ZERO_PRE);
      else upper = v(0, 0, patch + 1, ZERO_PRE);
      return [{ op: '>=', version: lower }, { op: '<', version: upper }];
    }
    default:
      return null;
  }
}

/** Whether a comparator set names a prerelease of `version`'s major.minor.patch, so npm's order reads it. */
function namesPrerelease(list, version) {
  return list.some((c) => c.version.pre.length > 0 && c.version.pre !== ZERO_PRE
    && c.version.major === version.major && c.version.minor === version.minor && c.version.patch === version.patch);
}

/** A version as a comparator set reads it: a prerelease as its release, unless the set names one of it. */
const readAs = (list, version) => (version.pre.length > 0 && !namesPrerelease(list, version) ? v(version.major, version.minor, version.patch) : version);

function test(op, version, bound) {
  const c = compareVersions(version, bound);
  switch (op) {
    case '<': return c < 0;
    case '<=': return c <= 0;
    case '>': return c > 0;
    case '>=': return c >= 0;
    default: return c === 0;
  }
}

/** Whether `version` falls in `range`. False for anything unreadable. */
export function satisfies(version, range) {
  const parsed = typeof version === 'string' ? parseVersion(version) : version;
  if (!parsed || typeof range !== 'string' || range.length > 1024) return false;
  for (const set of range.split('||')) {
    const list = comparators(set);
    if (list === null) continue;
    const version = readAs(list, parsed);
    if (list.every((c) => test(c.op, version, c.version))) return true;
  }
  return false;
}

/**
 * Whether a range can be read at all, for validating rules before they are used. Every comparator names a
 * major version, or is a wildcard (`*`, `x`); a range with `||` has no empty alternative, which would
 * read as every version.
 */
export function isReadableRange(range) {
  if (typeof range !== 'string' || range.length > 1024) return false;
  const sets = range.split('||');
  return sets.every((set) => (sets.length === 1 || set.replace(/,/g, ' ').trim() !== '') && comparators(set, true) !== null);
}

const LOWEST = v(0, 0, 0, ZERO_PRE);

/** The tuples (`major.minor.patch`) whose prereleases a comparator set lets in, as `satisfies` reads it. */
function prereleaseTuples(list) {
  return list.filter((c) => c.version.pre.length > 0 && c.version.pre !== ZERO_PRE).map((c) => v(c.version.major, c.version.minor, c.version.patch));
}

/** The interval a comparator list bounds: its lowest version, its highest, and whether each is in it. */
function bounds(list) {
  let lo = LOWEST;
  let loIn = true;
  let hi = null;
  let hiIn = true;
  for (const { op, version } of list) {
    if (op === '>' || op === '>=' || op === '=') {
      const c = compareVersions(version, lo);
      if (c > 0) [lo, loIn] = [version, op !== '>'];
      else if (c === 0) loIn = loIn && op !== '>';
    }
    if (op === '<' || op === '<=' || op === '=') {
      const c = hi === null ? -1 : compareVersions(version, hi);
      if (c < 0) [hi, hiIn] = [version, op !== '<'];
      else if (c === 0) hiIn = hiIn && op !== '<';
    }
  }
  const below = (version, inclusive) => hi === null || compareVersions(version, hi) < 0 || (inclusive && hiIn && compareVersions(version, hi) === 0);
  return { lo, loIn, hi, below };
}

/**
 * Whether some version satisfies both comparator sets, as `satisfies` admits it: a release in the interval
 * both bound, or a prerelease of a tuple one set names a prerelease of, in that set's interval, whose
 * release the other admits where it does not name one too. It may say yes where no version fits, never no
 * where one does.
 */
function hasRoom(x, y) {
  const { lo, loIn, below } = bounds([...x, ...y]);
  // The lowest release the interval can start at: lo itself, the next patch, or the release lo precedes.
  let release = v(lo.major, lo.minor, lo.patch);
  if (lo.pre.length === 0 && !loIn) release = v(lo.major, lo.minor, lo.patch + 1);
  if (below(release, true)) return true;
  for (const tuple of [...prereleaseTuples(x), ...prereleaseTuples(y)]) {
    const sets = [x, y].filter((set) => namesPrerelease(set, tuple));
    // A set that names no prerelease of the tuple reads one as the release itself.
    if (![x, y].every((set) => sets.includes(set) || set.every((c) => test(c.op, tuple, c.version)))) continue;
    const named = bounds(sets.flat());
    // The prereleases of a tuple run from `-0` up to, not including, its release.
    const first = v(tuple.major, tuple.minor, tuple.patch, ['0']);
    const [from, fromIn] = compareVersions(named.lo, first) < 0 ? [first, true] : [named.lo, named.loIn];
    if (compareVersions(from, tuple) >= 0) continue;
    if (named.hi === null || compareVersions(named.hi, tuple) >= 0 || named.below(from, fromIn)) return true;
  }
  return false;
}

/**
 * Whether two ranges can hold a version in common; an absent range holds every version. A part of a range
 * that cannot be read holds none, as in `satisfies`.
 */
export function overlaps(a, b) {
  if (a === undefined || b === undefined) return true;
  if (typeof a !== 'string' || typeof b !== 'string' || a.length > 1024 || b.length > 1024) return false;
  const sets = (range) => range.split('||').map((set) => comparators(set)).filter((list) => list !== null);
  const right = sets(b);
  return sets(a).some((x) => right.some((y) => hasRoom(x, y)));
}
