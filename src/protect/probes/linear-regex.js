/**
 * The patterns a probe rule may use: a subset of JavaScript regular expressions that the platform's
 * backtracking engine runs in time proportional to the text, so a check can read a whole value, however
 * long, and no input makes it slow.
 *
 * A search tries the pattern at every position of the text, and from each one a repetition may read a long
 * run and give it back. Two things keep the total proportional to the text:
 *
 * - A repetition gives back without retrying: what can follow it shares no character with what it
 *   repeats, so each character given back fails at once. The same holds for the iterations of a repeated
 *   group, which holds no repetition of its own and chooses its alternatives by their first character.
 * - A run is read from a bounded number of starting positions: before each repetition, the pattern
 *   requires a character the repetition cannot read (a fence), with only fixed-width elements between, or
 *   it starts at an anchor (`^`, which without the `m` flag matches only at the start; with `m`, only
 *   where no repetition reads a line terminator). A repetition the pattern ends with reads at most its
 *   minimum before it either matches or fails, so it needs neither, if that minimum is small.
 *
 * Backreferences are refused, and lookarounds may not repeat anything. What this cannot prove is refused,
 * whatever the pattern would do: the screen judges the shape, not the input.
 */

const LINE_TERMINATORS = [[0x0a, 0x0a], [0x0d, 0x0d], [0x2028, 0x2029]];
const WHITESPACE = [[0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]];
const DIGITS = [[0x30, 0x39]];
const WORD = [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
/** The most a repetition the pattern ends with may have to read before it matches or fails. */
const TERMINAL_READ_LIMIT = 64;
const MAX_NODES = 2000;
/**
 * The most choices outside repetitions that can both go on from the same character, as a power of two:
 * each may be tried both ways, and the tries multiply, so their number bounds the work per position.
 */
const AMBIGUITY_LIMIT = 4;

// ---- character sets: sorted, merged [from, to] ranges ----

function normalise(ranges) {
  const sorted = ranges.filter((r) => r[0] <= r[1]).map((r) => [r[0], r[1]]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push(r);
  }
  return out;
}

function complement(ranges, max) {
  const out = [];
  let next = 0;
  for (const [a, b] of normalise(ranges)) {
    if (a > next) out.push([next, a - 1]);
    next = b + 1;
  }
  if (next <= max) out.push([next, max]);
  return out;
}

function intersects(a, b) {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i][1] < b[j][0]) i++;
    else if (b[j][1] < a[i][0]) j++;
    else return true;
  }
  return false;
}

/**
 * With `i`: each ASCII letter with its other case; under `u`, where `K`, `S` and characters past ASCII fold
 * across, every character past ASCII too. Without `u`, nothing past ASCII folds to ASCII.
 */
function caseClosed(ranges, max, unicode) {
  const out = ranges.slice();
  let wide = false;
  for (const [a, b] of ranges) {
    for (let c = Math.max(a, 0x41); c <= Math.min(b, 0x5a); c++) out.push([c + 32, c + 32]);
    for (let c = Math.max(a, 0x61); c <= Math.min(b, 0x7a); c++) out.push([c - 32, c - 32]);
    if (b >= 0x80 || (unicode && a <= 0x7a && b >= 0x41)) wide = true;
  }
  if (wide) out.push([0x80, max]);
  return normalise(out);
}

// ---- parsing ----

class Unsupported extends Error {}

/**
 * Nodes: `{ kind: 'set', ranges }` one character; `{ kind: 'empty' }` a zero-width assertion
 * (`^` as `{ kind: 'empty', start: true }`); `{ kind: 'look', body }`; `{ kind: 'group', branches }`
 * (each branch a list of nodes); `{ kind: 'quant', body, min, max }` with `body` one node.
 */
function parse(source, flags) {
  const unicode = flags.includes('u');
  const max = unicode ? 0x10ffff : 0xffff;
  const icase = flags.includes('i');
  const dotAll = flags.includes('s');
  let i = 0;
  let nodes = 0;
  // Set when a `\p` escape was read as every character.
  let approximated = false;
  const count = () => {
    if (++nodes > MAX_NODES) throw new Unsupported('the pattern is too long to judge');
  };
  const set = (ranges) => ({ kind: 'set', ranges: icase ? caseClosed(normalise(ranges), max, unicode) : normalise(ranges) });

  const hex = (len) => {
    const text = source.slice(i, i + len);
    if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(text)) return null;
    i += len;
    return parseInt(text, 16);
  };

  /** An escape after `\`, as ranges, or a marker for the assertions; `inClass` changes `\b`. */
  const escape = (inClass) => {
    const c = source[i++];
    if (c === undefined) throw new Unsupported('the pattern ends in a backslash');
    switch (c) {
      case 'd': return DIGITS;
      case 'D': return complement(DIGITS, max);
      case 'w': return WORD;
      case 'W': return complement(WORD, max);
      case 's': return WHITESPACE;
      case 'S': return complement(WHITESPACE, max);
      case 'n': return [[0x0a, 0x0a]];
      case 'r': return [[0x0d, 0x0d]];
      case 't': return [[0x09, 0x09]];
      case 'v': return [[0x0b, 0x0b]];
      case 'f': return [[0x0c, 0x0c]];
      case 'b': return inClass ? [[0x08, 0x08]] : 'boundary';
      case 'B': if (inClass) throw new Unsupported('\\B in a character class'); return 'boundary';
      case '0':
        if (/[0-9]/.test(source[i] ?? '')) throw new Unsupported('an octal escape');
        return [[0, 0]];
      case 'c': {
        const letter = source[i];
        if (!letter || !/[A-Za-z]/.test(letter)) throw new Unsupported('a \\c escape without a letter');
        i++;
        return [[letter.charCodeAt(0) % 32, letter.charCodeAt(0) % 32]];
      }
      case 'x': {
        const code = hex(2);
        if (code === null) throw new Unsupported('a \\x escape without two hex digits');
        return [[code, code]];
      }
      case 'u': {
        if (unicode && source[i] === '{') {
          const end = source.indexOf('}', i);
          const text = end < 0 ? '' : source.slice(i + 1, end);
          if (!/^[0-9a-fA-F]{1,6}$/.test(text)) throw new Unsupported('a \\u{…} escape that is not hex');
          i = end + 1;
          const code = parseInt(text, 16);
          return [[code, code]];
        }
        const code = hex(4);
        if (code === null) throw new Unsupported('a \\u escape without four hex digits');
        // Under `u`, an escaped surrogate pair is one character, as the platform reads it.
        if (unicode && code >= 0xd800 && code <= 0xdbff && source.startsWith('\\u', i) && /^[dD][c-fC-F][0-9a-fA-F]{2}$/.test(source.slice(i + 2, i + 6))) {
          const low = parseInt(source.slice(i + 2, i + 6), 16);
          i += 6;
          const pair = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
          return [[pair, pair]];
        }
        return [[code, code]];
      }
      case 'p':
      case 'P': {
        if (!unicode) return [[c.charCodeAt(0), c.charCodeAt(0)]];
        const end = source.indexOf('}', i);
        if (source[i] !== '{' || end < 0) throw new Unsupported('a \\p escape without a property');
        i = end + 1;
        // Any character may have the property: judged as every character, which is safe only where a
        // larger set is (never negated).
        approximated = true;
        return [[0, max]];
      }
      case 'k':
        // A named backreference wherever the pattern has named groups; refused either way.
        throw new Unsupported('a backreference');
      default:
        if (/[1-9]/.test(c)) throw new Unsupported('a backreference');
        if (unicode && /[A-Za-z]/.test(c)) throw new Unsupported(`an unknown escape \\${c}`);
        return [[c.charCodeAt(0), c.charCodeAt(0)]];
    }
  };

  const charClass = () => {
    // After `[`.
    let negate = false;
    if (source[i] === '^') {
      negate = true;
      i++;
    }
    approximated = false;
    const ranges = [];
    while (i < source.length && source[i] !== ']') {
      let from;
      if (source[i] === '\\') {
        i++;
        from = escape(true);
      } else {
        const cp = unicode ? source.codePointAt(i) : source.charCodeAt(i);
        i += cp > 0xffff ? 2 : 1;
        from = [[cp, cp]];
      }
      if (source[i] === '-' && source[i + 1] !== ']' && i + 1 < source.length) {
        i++;
        let to;
        if (source[i] === '\\') {
          i++;
          to = escape(true);
        } else {
          const cp = unicode ? source.codePointAt(i) : source.charCodeAt(i);
          i += cp > 0xffff ? 2 : 1;
          to = [[cp, cp]];
        }
        if (from.length !== 1 || to.length !== 1 || from[0][0] !== from[0][1] || to[0][0] !== to[0][1]) {
          // A class escape at either end of a range (`[\d-z]`): the `-` is literal.
          ranges.push(...from, [0x2d, 0x2d], ...to);
        } else {
          if (to[0][0] < from[0][0]) throw new Unsupported('a range out of order');
          ranges.push([from[0][0], to[0][0]]);
        }
      } else {
        ranges.push(...from);
      }
    }
    if (source[i] !== ']') throw new Unsupported('an unclosed character class');
    i++;
    const all = normalise(ranges);
    if (negate && approximated) throw new Unsupported('a \\p property in a negated character class');
    return set(negate ? complement(all, max) : all);
  };

  const quantifier = () => {
    const c = source[i];
    let min;
    let maxCount;
    if (c === '*') [min, maxCount] = [0, Infinity];
    else if (c === '+') [min, maxCount] = [1, Infinity];
    else if (c === '?') [min, maxCount] = [0, 1];
    else if (c === '{') {
      const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(source.slice(i));
      if (!m) return null;
      min = Number(m[1]);
      maxCount = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]);
      if (maxCount < min) throw new Unsupported('a repetition whose bounds are out of order');
      i += m[0].length - 1;
    } else return null;
    i++;
    if (source[i] === '?') i++;
    return { min, max: maxCount };
  };

  const atom = () => {
    count();
    const c = source[i];
    if (c === '(') {
      i++;
      let look = false;
      if (source.startsWith('?:', i)) i += 2;
      else if (source.startsWith('?=', i) || source.startsWith('?!', i)) {
        i += 2;
        look = true;
      } else if (source.startsWith('?<=', i) || source.startsWith('?<!', i)) {
        i += 3;
        look = true;
      } else if (source.startsWith('?<', i)) {
        const end = source.indexOf('>', i);
        if (end < 0) throw new Unsupported('an unnamed group');
        i = end + 1;
      } else if (source[i] === '?') throw new Unsupported('an unknown group');
      const branches = alternation();
      if (source[i] !== ')') throw new Unsupported('an unclosed group');
      i++;
      if (look) return { kind: 'look', body: { kind: 'group', branches } };
      return { kind: 'group', branches };
    }
    if (c === '[') {
      i++;
      return charClass();
    }
    if (c === '.') {
      i++;
      return set(dotAll ? [[0, max]] : complement(LINE_TERMINATORS, max));
    }
    if (c === '^') {
      i++;
      return { kind: 'empty', start: true };
    }
    if (c === '$') {
      i++;
      return { kind: 'empty' };
    }
    if (c === '\\') {
      i++;
      const e = escape(false);
      return e === 'boundary' ? { kind: 'empty' } : set(e);
    }
    if (c === '*' || c === '+' || c === '?') throw new Unsupported('a repetition of nothing');
    if (c === '{' && /^\{\d+(?:,\d*)?\}/.test(source.slice(i))) throw new Unsupported('a repetition of nothing');
    if (unicode && (c === '{' || c === '}' || c === ']')) throw new Unsupported(`a lone ${c}`);
    // Without `u` the platform reads code units, so a character past U+FFFF is two.
    const cp = unicode ? source.codePointAt(i) : source.charCodeAt(i);
    i += cp > 0xffff ? 2 : 1;
    return set([[cp, cp]]);
  };

  const sequence = () => {
    const out = [];
    while (i < source.length && source[i] !== '|' && source[i] !== ')') {
      const node = atom();
      const q = quantifier();
      if (q === null) out.push(node);
      else {
        if (node.kind === 'empty') throw new Unsupported('a repeated assertion');
        if (node.kind === 'look') throw new Unsupported('a repeated lookaround');
        out.push(q.min === 1 && q.max === 1 ? node : { kind: 'quant', body: node, min: q.min, max: q.max });
      }
    }
    return out;
  };

  const alternation = () => {
    const branches = [sequence()];
    while (source[i] === '|') {
      i++;
      branches.push(sequence());
    }
    return branches;
  };

  const branches = alternation();
  if (i !== source.length) throw new Unsupported('an unmatched )');
  return { root: { kind: 'group', branches }, max, multiline: flags.includes('m') };
}

// ---- judging ----

function nullable(node) {
  switch (node.kind) {
    case 'set': return false;
    case 'empty': case 'look': return true;
    case 'quant': return node.min === 0 || nullable(node.body);
    case 'group': return node.branches.some((b) => b.every(nullable));
    default: return true;
  }
}

/** The characters a node can read first. */
function firstSet(node) {
  switch (node.kind) {
    case 'set': return node.ranges;
    case 'quant': return firstSet(node.body);
    case 'group': return normalise(node.branches.flatMap((b) => firstOfSequence(b, 0)));
    default: return [];
  }
}

function firstOfSequence(seq, from) {
  const out = [];
  for (let k = from; k < seq.length; k++) {
    out.push(...firstSet(seq[k]));
    if (!nullable(seq[k])) break;
  }
  return out;
}

/** Every character a node can read. */
function readSet(node) {
  switch (node.kind) {
    case 'set': return node.ranges;
    case 'quant': return readSet(node.body);
    case 'group': return normalise(node.branches.flatMap((b) => b.flatMap(readSet)));
    default: return [];
  }
}

/** The most characters a node can read, Infinity when unbounded. */
function widthOf(node) {
  switch (node.kind) {
    case 'set': return 1;
    case 'quant': return node.max === Infinity ? Infinity : node.max * widthOf(node.body);
    case 'group': return Math.max(0, ...node.branches.map((b) => b.reduce((sum, n) => sum + widthOf(n), 0)));
    default: return 0;
  }
}

function hasQuantifier(node) {
  if (node.kind === 'quant') return true;
  if (node.kind === 'group') return node.branches.some((b) => b.some(hasQuantifier));
  if (node.kind === 'look') return hasQuantifier(node.body);
  return false;
}

/**
 * The reason a pattern is outside the subset, or null when it is inside it. `source` and `flags` as a
 * RegExp takes them.
 */
export function linearRegexProblem(source, flags = '') {
  let parsed;
  try {
    parsed = parse(String(source), String(flags));
  } catch (error) {
    return error instanceof Unsupported ? error.message : 'the pattern could not be read';
  }
  const { root, multiline } = parsed;
  const problems = [];
  // log2 of the choices outside repetitions that can go on from the same character.
  let ambiguity = 0;
  const choice = (starts) => {
    let overlapping = 0;
    for (let x = 0; x < starts.length; x++) {
      if (starts.some((other, y) => y !== x && intersects(starts[x], other))) overlapping++;
    }
    if (overlapping > 1) ambiguity += Math.ceil(Math.log2(overlapping));
  };

  // Each node with its path: the sequences that hold it, outermost first, with its index in each.
  const visit = (node, path) => {
    if (node.kind === 'look') {
      if (hasQuantifier(node.body)) problems.push('a lookaround that repeats');
      return;
    }
    if (node.kind === 'group') {
      // Alternatives that can go on from the same character are each tried: a branch that can match
      // nothing goes on with what follows the group.
      if (node.branches.length > 1) {
        const after = normalise(followOf(path));
        choice(node.branches.map((b) => normalise([...firstOfSequence(b, 0), ...(b.every(nullable) ? after : [])])));
      }
      node.branches.forEach((branch, b) => branch.forEach((child, k) => visit(child, [...path, { group: node, branch: b, index: k }])));
      return;
    }
    if (node.kind !== 'quant') return;
    const body = node.body;
    if (node.max <= 1) {
      // An optional part is a choice between it and what follows.
      if (node.min === 0) choice([normalise(firstSet(body)), normalise(followOf(path))]);
      visit(body, path.concat({ group: { kind: 'group', branches: [[body]] }, branch: 0, index: 0 }));
      return;
    }
    // A repetition. Its body holds no repetition (below), so nothing inside it is visited.
    if (body.kind === 'group') {
      if (body.branches.some((b) => b.some(hasQuantifier))) {
        problems.push('a repetition inside a repeated group');
        return;
      }
      if (body.branches.some((b) => b.every(nullable))) {
        problems.push('a repeated group that can match nothing');
        return;
      }
      const firsts = body.branches.map((b) => normalise(firstOfSequence(b, 0)));
      for (let x = 0; x < firsts.length; x++) {
        for (let y = x + 1; y < firsts.length; y++) {
          if (intersects(firsts[x], firsts[y])) {
            problems.push('a repeated alternation whose branches can start with the same character');
            return;
          }
        }
      }
      if (body.branches.some((b) => b.some((n) => n.kind === 'look'))) {
        problems.push('a lookaround in a repeated group');
        return;
      }
    }
    const reads = readSet(node);
    // What follows may share characters with the run only if it is a few fixed characters, up to one the
    // run cannot hold or the end: each character given back then costs a bounded retry.
    const follow = followOf(path);
    if (intersects(reads, normalise(follow)) && !shortFixedFollow(path, reads)) {
      problems.push('a repetition followed by something it can also match');
      return;
    }
    // Something a run cannot hold must come before it, or an anchor, or the pattern ends with it.
    const before = fenceBefore(path, reads, multiline);
    if (before === 'fenced' || before === 'anchored') return;
    if (endsWith(path) && node.min * Math.min(widthOf(body), TERMINAL_READ_LIMIT + 1) <= TERMINAL_READ_LIMIT) return;
    problems.push(before === 'line-crossing'
      ? 'a repetition that reads a line terminator, in a pattern anchored at line starts'
      : 'a repetition the search could start inside of: put a character it cannot match, or ^, before it');
  };
  visit(root, []);
  if (problems.length === 0 && ambiguity > AMBIGUITY_LIMIT) problems.push('too many alternatives or optional parts that can go on from the same character');
  return problems[0] ?? null;
}

/** The characters that can come right after the node at the end of `path`. */
function followOf(path) {
  const out = [];
  for (let level = path.length - 1; level >= 0; level--) {
    const { group, branch, index } = path[level];
    const seq = group.branches[branch];
    for (let k = index + 1; k < seq.length; k++) {
      out.push(...firstSet(seq[k]));
      if (!nullable(seq[k])) return out;
    }
  }
  return out;
}

/** Whether the node at the end of `path` is the last thing the pattern reads. */
function endsWith(path) {
  // Anything after it, `$` and `\b` included, can fail after the repetition has read its run.
  return path.every(({ group, branch, index }) => index === group.branches[branch].length - 1);
}

/**
 * Whether what follows the node at the end of `path`, up to a character the run cannot hold or the end of
 * the pattern, is at most `TERMINAL_READ_LIMIT` fixed characters with no repetition.
 */
function shortFixedFollow(path, reads) {
  let width = 0;
  for (let level = path.length - 1; level >= 0; level--) {
    const { group, branch, index } = path[level];
    const seq = group.branches[branch];
    for (let k = index + 1; k < seq.length; k++) {
      const node = seq[k];
      if (node.kind === 'set' && !intersects(node.ranges, reads)) return true;
      if (hasRepetition(node)) return false;
      width += widthOf(node);
      if (width > TERMINAL_READ_LIMIT) return false;
    }
  }
  return true;
}

function hasRepetition(node) {
  if (node.kind === 'quant') return node.max > 1 || hasRepetition(node.body);
  if (node.kind === 'group') return node.branches.some((b) => b.some(hasRepetition));
  return false;
}

/**
 * Looking back from the node at the end of `path`, gathering what every element passed can read:
 * `fenced` when every way of reaching it requires a character none of them can read (attempts start
 * only on such characters, and no attempt's run holds one), `anchored` when it is reached only from the
 * start of the text or, under `m`, from a line start with no line terminator read since, `line-crossing`
 * when a line start is reached but a line terminator is read after it, `open` otherwise.
 */
function fenceBefore(path, reads, multiline) {
  const before = [];
  for (let level = path.length - 1; level >= 0; level--) {
    const { group, branch, index } = path[level];
    const seq = group.branches[branch];
    for (let k = index - 1; k >= 0; k--) before.push(seq[k]);
  }
  const state = { gathered: reads, multiline, crossing: false };
  const verdict = backOverAll(before, 0, state);
  if (verdict === 'settled') return state.crossing ? 'line-crossing' : 'fenced';
  return state.crossing ? 'line-crossing' : 'open';
}

/** Steps back over `nodes` from `from`: `settled` when every path finds a fence or an anchor. */
function backOverAll(nodes, from, state) {
  for (let k = from; k < nodes.length; k++) {
    const node = nodes[k];
    if (node.kind === 'empty') {
      if (!node.start) continue;
      if (state.multiline && intersects(state.gathered, LINE_TERMINATORS)) {
        state.crossing = true;
        return 'open';
      }
      return 'settled';
    }
    if (node.kind === 'look') continue;
    if (node.kind === 'set') {
      if (!intersects(node.ranges, state.gathered)) return 'settled';
      state.gathered = normalise([...state.gathered, ...node.ranges]);
      continue;
    }
    if (node.kind === 'group' || (node.kind === 'quant' && node.max <= 1 && node.body.kind === 'group')) {
      // Each branch on its own, then what comes earlier for the branches that did not settle.
      const group = node.kind === 'group' ? node : node.body;
      const optional = node.kind === 'quant' && node.min === 0;
      let open = optional;
      let gathered = state.gathered;
      for (const branch of group.branches) {
        const inner = { gathered: state.gathered, multiline: state.multiline, crossing: false };
        const verdict = backOverAll(branch.slice().reverse(), 0, inner);
        if (inner.crossing) state.crossing = true;
        if (verdict !== 'settled') {
          open = true;
          gathered = normalise([...gathered, ...inner.gathered]);
        }
      }
      if (!open) return 'settled';
      state.gathered = gathered;
      continue;
    }
    // A repetition or an optional character: whatever it reads, it may or may not have read.
    state.gathered = normalise([...state.gathered, ...readSet(node)]);
  }
  return 'open';
}

/** The longest pattern a rule may carry, as for request rules. */
const MAX_PATTERN_LENGTH = 1000;
const verdicts = new Map();

/**
 * Why a rule's pattern (`/…/flags`) cannot be used by a probe rule, or null: it must be a pattern the
 * platform compiles, with flags among `gimsuy`, and in the linear-time subset above. This is the whole
 * screen for probe rules: it refuses every shape the request engine's screen guards against (nested and
 * ambiguous repetition), and it proves what it accepts.
 */
export function probePatternProblem(pattern) {
  if (typeof pattern !== 'string' || pattern.length > MAX_PATTERN_LENGTH) return 'is not a pattern of at most 1000 characters (/…/flags)';
  const cached = verdicts.get(pattern);
  if (cached !== undefined) return cached;
  const m = /^\/(.+)\/([gimsuy]*)$/s.exec(pattern);
  let why;
  if (!m || new Set(m[2]).size !== m[2].length) why = 'is not a pattern (/…/flags)';
  else {
    try {
      new RegExp(m[1], m[2]);
      const problem = linearRegexProblem(m[1], m[2]);
      why = problem === null ? null : `is not a linear-time pattern: ${problem}`;
    } catch {
      why = 'is not a pattern the platform compiles';
    }
  }
  if (verdicts.size >= 2048) verdicts.clear();
  verdicts.set(pattern, why);
  return why;
}

/**
 * The compiled pattern, or null where `probePatternProblem` has a reason. With `test`, for a leaf that only
 * asks whether or how often the pattern matches (never what a group captured), it is compiled in a form
 * that matches the same text and runs on text of any length a body holds (see `forLongText`).
 */
export function probeRegExp(pattern, { test = false } = {}) {
  if (probePatternProblem(pattern) !== null) return null;
  const m = /^\/(.+)\/([gimsuy]*)$/s.exec(pattern);
  if (test) {
    try {
      return new RegExp(forLongText(m[1], m[2]), m[2]);
    } catch {
      // The pattern as written, where its rewrite does not compile (it always should).
    }
  }
  return new RegExp(m[1], m[2]);
}

// The platform runs a repetition with a step of backtracking state per iteration where it cannot run it as
// a plain loop: a repeated group that captures, a repeated alternation, and a repetition with a lower bound
// it counts (`x{8,}`). That state has a fixed limit, which a repetition stepping one character at a time
// reaches at about 6 million characters, and the match then throws. Every pattern a probe accepts runs in
// time proportional to the text, so the text is still read in linear time: the rewrite only keeps each
// repetition a loop the platform runs without that state. It matches the same text: groups that capture
// become groups that do not (a leaf never reads what they captured, and a probe pattern has no
// backreference); an alternation of single characters (`(?:a|\d)`) becomes the class of them (`[a\d]`);
// and `x{n,}` becomes `x{n}x*` (lazy alike). A repetition of a longer alternation steps at least two
// characters an iteration for the most part and reads 10 MiB within the limit.
function forLongText(source, flags) {
  const unicode = flags.includes('u');
  let i = 0;
  // An atom's text, and for a group of single characters the class body it reduces to (else null).
  const escapeAt = () => {
    const start = i++;
    const c = source[i++];
    if ((c === 'u' && source[i] === '{') || ((c === 'p' || c === 'P') && source[i] === '{') || (c === 'k' && source[i] === '<')) {
      i = source.indexOf(c === 'k' ? '>' : '}', i) + 1;
    } else if (c === 'u') i += 4;
    else if (c === 'x') i += 2;
    else if (c === 'c') i += 1;
    return source.slice(start, i);
  };
  const classAt = () => {
    const start = i++;
    if (source[i] === '^') i++;
    // A `]` first in a class is a character of it without `u`.
    if (source[i] === ']' && !unicode) i++;
    while (i < source.length && source[i] !== ']') {
      if (source[i] === '\\') i += 2;
      else i++;
    }
    i++;
    return source.slice(start, i);
  };
  const quantifierAt = () => {
    const c = source[i];
    let m = null;
    if (c === '*' || c === '+' || c === '?') m = { text: c, min: c === '+' ? 1 : 0, open: c !== '?' };
    else if (c === '{') {
      const q = /^\{(\d+)(?:(,)(\d*))?\}/.exec(source.slice(i));
      if (q) m = { text: q[0], min: Number(q[1]), open: q[2] !== undefined && q[3] === '' };
    }
    if (m === null) return null;
    i += m.text.length;
    m.lazy = source[i] === '?';
    if (m.lazy) i++;
    return m;
  };
  // A single character as a class body: a literal, a class's body or an escape as written; a negated
  // class or `.` as the ranges it reads; null where it is not one character.
  const single = (atom) => {
    if (atom.startsWith('[') && !atom.startsWith('[^')) return atom.slice(1, -1);
    if (atom.startsWith('\\') && !/^\\[pP]/.test(atom)) return /^\\[bB]$/.test(atom) || /^\\[1-9k]/.test(atom) ? null : atom;
    if (atom.startsWith('[^') || atom === '.') return /\\[pP]/.test(atom) ? null : rangesOf(atom);
    if (atom === '^' || atom === '$' || atom.length !== 1) return null;
    return atom === '-' || atom === ']' || atom === '\\' ? `\\${atom}` : atom;
  };
  const hex = (cp) => (unicode ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`);
  const rangesOf = (atom) => {
    const node = parse(atom, flags).root.branches[0];
    if (node.length !== 1 || node[0].kind !== 'set') return null;
    return node[0].ranges.map(([lo, hi]) => (lo === hi ? hex(lo) : `${hex(lo)}-${hex(hi)}`)).join('');
  };
  const sequence = () => {
    let out = '';
    const items = [];
    while (i < source.length && source[i] !== '|' && source[i] !== ')') {
      const atom = atomAt();
      const q = quantifierAt();
      if (q === null) {
        out += atom.text;
        items.push(atom);
        continue;
      }
      const text = atom.text;
      if (q.open && q.min >= 2) out += `${text}{${q.min}}${text}*${q.lazy ? '?' : ''}`;
      else out += `${text}${q.text}${q.lazy ? '?' : ''}`;
      items.push(null);
    }
    return { out, items };
  };
  const atomAt = () => {
    const c = source[i];
    if (c === '\\') return { text: escapeAt() };
    if (c === '[') return { text: classAt() };
    if (c !== '(') {
      // A character outside the basic plane is one atom with `u`, two code units without.
      const cp = unicode ? source.codePointAt(i) : source.charCodeAt(i);
      const text = source.slice(i, i + (cp > 0xffff ? 2 : 1));
      i += text.length;
      return { text };
    }
    let open = '(';
    let look = false;
    if (source.startsWith('(?:', i)) open = '(?:';
    else if (/^\(\?<?[=!]/.test(source.slice(i))) {
      open = /^\(\?<?[=!]/.exec(source.slice(i))[0];
      look = true;
    } else if (source.startsWith('(?<', i)) {
      // A named group: its name is not kept, as no group is.
      i = source.indexOf('>', i) + 1;
      open = '';
    }
    i += open.length || 0;
    if (open === '(') open = '';
    const branches = [];
    for (;;) {
      branches.push(sequence());
      if (source[i] !== '|') break;
      i++;
    }
    i++;
    const body = branches.map((b) => b.out).join('|');
    if (!look && branches.length > 1) {
      const chars = branches.map((b) => (b.items.length === 1 && b.items[0] !== null ? single(b.items[0].text) : null));
      if (chars.every((x) => x !== null)) return { text: `[${chars.join('')}]` };
    }
    return { text: `${look ? open : '(?:'}${body})` };
  };
  const branches = [];
  for (;;) {
    branches.push(sequence().out);
    if (i >= source.length) break;
    i++;
  }
  return branches.join('|');
}
