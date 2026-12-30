// Probe rules: the experimental rule kind that switches dormant probes on.
//
// Probe rules are part of the rule contract from 2.15. They travel in their own bundle field, `probes`,
// which a guard on an earlier contract ignores. Their schema and limits live in `probe-contract.json`,
// which `rule-contract.json` publishes under `probes`.
//
//   {
//     "id": "PSP-1",
//     "kind": "probe",
//     "probe": { "package": "example-decoder", "versions": "<2.4.1", "file": "lib/decode.js",
//                "function": "decodeFields", "fingerprint": "1a2b3c4d" },
//     "check": { "on": "arg:0", "type": "deniedKeys", "value": ["__proto__"] },
//     "action": "block",
//     "mode": "monitor",
//     "scope": "request"
//   }
//
// A rule with `action: "patch"` also carries `patch`, the operations that change a matching call instead of
// stopping it (see `patch.js`).
//
// `probe` names the target: the package, optionally a version range and a file, and the function by its
// qualified name, by the fingerprint of its source, or both. A fingerprint finds the same function in a
// package's CommonJS and ESM builds and in minified or unnamed code. `action` is what a violation does
// (`block` throws, `log` only reports). `mode` starts at `monitor`, where a `block` rule only reports what
// it would have blocked. `scope` says where a block may throw: `request` (the default) only where the
// request handler receives the error; `caller` also outside a request, for a target whose callers are
// known to catch what it throws (a parser called inside a library's own try/catch).
import { checkProblem, compileCheck } from './checks.js';
import { patchProblem } from './patch.js';
import { isReadableRange, overlaps } from './semver.js';
import { hostHasPort } from './hosts.js';
import { normalizeHost } from './site.js';
import { PROBE_CONTRACT } from './probe-contract.js';

export const PROBE_RULE_ACTIONS = PROBE_CONTRACT.actions;
export const PROBE_RULE_MODES = PROBE_CONTRACT.modes;
export const PROBE_RULE_SCOPES = PROBE_CONTRACT.scopes;
export const PROBE_RULE_FIELDS = PROBE_CONTRACT.rule_fields;
export const PROBE_TARGET_FIELDS = PROBE_CONTRACT.target_fields;
export const PROBE_FINGERPRINT = new RegExp(`^[0-9a-f]{${PROBE_CONTRACT.fingerprint.length}}$`);
export const PROBE_RULE_LIMITS = PROBE_CONTRACT.rule_limits;
export const PROBE_RULE_CLASS = new RegExp(PROBE_CONTRACT.class_pattern);
export const PROBE_RULE_ADVISORY = new RegExp(PROBE_CONTRACT.advisory_pattern);

/** Why a probe rule cannot be used, or null. */
export function probeRuleProblem(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return 'probe rule must be an object';
  for (const key of Object.keys(rule)) {
    if (!PROBE_RULE_FIELDS.includes(key)) return `unknown probe rule field "${key.slice(0, 64)}"`;
  }
  if (!(typeof rule.id === 'string' && rule.id !== '' && rule.id.length <= 128) && !Number.isSafeInteger(rule.id)) {
    return 'probe rule needs an id';
  }
  // An id goes into the rule-state header, URL-encoded: half of a surrogate pair cannot be.
  if (typeof rule.id === 'string' && LONE_SURROGATE.test(rule.id)) return 'probe rule id must be well-formed text';
  if (rule.kind !== undefined && rule.kind !== 'probe') return 'kind must be "probe"';
  if (rule.action !== undefined && !PROBE_RULE_ACTIONS.includes(rule.action)) return 'action must be block, log, configuration or patch';
  if ((rule.action === 'patch') !== (rule.patch !== undefined)) return rule.action === 'patch' ? 'a patch rule needs a patch list' : 'patch is only for action "patch"';
  if (rule.mode !== undefined && !PROBE_RULE_MODES.includes(rule.mode)) return 'mode must be monitor or block';
  if (rule.scope !== undefined && !PROBE_RULE_SCOPES.includes(rule.scope)) return 'scope must be request or caller';
  if (rule.inconclusive !== undefined && !PROBE_CONTRACT.inconclusive_values.includes(rule.inconclusive)) return 'inconclusive must be report or block';
  if (rule.outsideRequest !== undefined && !PROBE_CONTRACT.outside_request_values.includes(rule.outsideRequest)) return 'outsideRequest must be report or block';
  if (rule.class !== undefined && (typeof rule.class !== 'string' || !PROBE_RULE_CLASS.test(rule.class))) {
    return 'class must be a lower-case name (letters, digits and hyphens, up to 64)';
  }
  if (rule.advisory !== undefined && (typeof rule.advisory !== 'string' || !PROBE_RULE_ADVISORY.test(rule.advisory))) {
    return 'advisory must be an advisory id (letters, digits, dots, underscores and hyphens, up to 64)';
  }
  if (rule.title !== undefined && (typeof rule.title !== 'string' || rule.title.length > PROBE_RULE_LIMITS.maxFieldLength)) {
    return 'title must be a string';
  }
  const target = rule.probe;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return 'probe must be an object';
  for (const key of Object.keys(target)) {
    if (!PROBE_TARGET_FIELDS.includes(key)) return `unknown probe field "${key.slice(0, 64)}"`;
  }
  for (const key of PROBE_TARGET_FIELDS) {
    const value = target[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value === '' || value.length > PROBE_RULE_LIMITS.maxFieldLength) {
      return `probe.${key} must be a non-empty string`;
    }
  }
  if (target.package === undefined) return 'probe.package is required';
  if (target.function === undefined && target.fingerprint === undefined) return 'probe needs a function, a fingerprint, or both';
  if (target.fingerprint !== undefined && !PROBE_FINGERPRINT.test(target.fingerprint)) {
    return `probe.fingerprint must be ${PROBE_CONTRACT.fingerprint.length} hex characters`;
  }
  if (target.versions !== undefined && !isReadableRange(target.versions)) return 'probe.versions is not a readable version range';
  const phase = { entry: false, exit: false };
  const problem = checkProblem(rule.check, phase);
  if (problem) return problem;
  return rule.action === 'patch' ? patchProblem(rule.patch, phase) : null;
}

// Packages that ship their code in build chunks whose file names carry a content hash, which changes
// with every release and differs between the package's ESM and CommonJS builds.
export const HASHED_CHUNK_PACKAGES = Object.freeze(['react-router', '@react-router/dev', 'vite', 'h3', 'nitro', '@tanstack/start-server-core', '@tanstack/router-core']);

// `chunk-OE4NN4TA.mjs`, `dep-D-7EWmUD.js`: a lower-case name, then an 8-character content hash.
const HASHED_FILE = /^(.*?\/?[a-z][a-z0-9_]*)-([A-Za-z0-9_-]{8})\.(?:m?js|cjs)$/;

/** The parts of a file name that stay the same across builds, or null when it carries no content hash. */
export function hashedFileStem(file) {
  if (typeof file !== 'string') return null;
  const m = HASHED_FILE.exec(file);
  // A hash has a digit or an upper-case letter; a plain word (`index-browser.js`) does not.
  return m && /[0-9A-Z]/.test(m[2]) ? m[1] : null;
}

/**
 * Whether a rule's `probe.file` names a module's file. A file with a content hash matches the same chunk
 * of any build: any hash, and the ESM or CommonJS extension.
 */
export function probeFileMatches(ruleFile, moduleFile) {
  if (ruleFile === moduleFile) return true;
  const stem = hashedFileStem(ruleFile);
  return stem !== null && hashedFileStem(moduleFile) === stem;
}

// A segment of the qualified name given to an unnamed function: `anon@<line>:<column>`.
export const POSITIONAL_NAME = /(?:^|\.)anon@\d+:\d+(?:\.|$)/;

/**
 * What finds a target's functions in a module: its fingerprint where it gives one, whatever its function
 * name says, since the fingerprint follows the function's source wherever a release moves or renames it;
 * otherwise its function name. Null for a target with neither. The runtime binds rules by this, and
 * `probes lint` compares two targets by it, so both read a target the same way.
 */
export function probeTargetKey(target) {
  if (typeof target?.fingerprint === 'string') return { fingerprint: target.fingerprint };
  if (typeof target?.function === 'string') return { function: target.function };
  return null;
}

/**
 * How the functions two targets bind compare, by their function names and fingerprints alone (package,
 * file and versions aside), read by probeTargetKey as the runtime reads them. Where both give a
 * fingerprint, equal fingerprints are the same target whatever the names, and different ones are disjoint;
 * where neither does, the names decide the same way. Where only one gives a fingerprint, it binds by that
 * and the other by its name: they meet where the named function has that fingerprint, and each can bind
 * one the other does not, so they overlap. `same`, `disjoint` or `overlap`. The cases in
 * probe-target-overlap.json are the agreement other implementations check against.
 */
export function probeTargetRelation(a, b) {
  const keyA = probeTargetKey(a);
  const keyB = probeTargetKey(b);
  if (keyA === null || keyB === null || (keyA.fingerprint === undefined) !== (keyB.fingerprint === undefined)) return 'overlap';
  return (keyA.fingerprint ?? keyA.function) === (keyB.fingerprint ?? keyB.function) ? 'same' : 'disjoint';
}

/**
 * Advice about a usable probe rule: targets that work today but break with the next release of the
 * package. Rules for packages that ship hashed chunks should leave `file` out and target the function by
 * name, fingerprint or both.
 */
export function probeRuleWarnings(rule) {
  const warnings = [];
  const target = rule?.probe;
  if (!target || typeof target !== 'object') return warnings;
  // An unnamed function is named by where it sits in its file (`anon@12:4`), which any rebuild or release
  // of the package moves; its fingerprint, taken from its source, stays the same, and with one the runtime
  // matches such a target by the fingerprint alone.
  if (typeof target.function === 'string' && POSITIONAL_NAME.test(target.function) && target.fingerprint === undefined) {
    warnings.push(`probe.function "${target.function.slice(0, 128)}" names an unnamed function by its line and column, which any rebuild or release of the package changes: add probe.fingerprint (findProbes() and the probe map give it), which then matches the function by its source in any release`);
  }
  if (typeof target.file !== 'string') return warnings;
  if (hashedFileStem(target.file) !== null) {
    warnings.push(`probe.file "${target.file.slice(0, 128)}" names a build chunk with a content hash; it matches any chunk with the same stem in its folder, under any hash, and a release can move the function to another chunk: leave file out and target by function or fingerprint`);
  } else if (HASHED_CHUNK_PACKAGES.includes(target.package)) {
    warnings.push(`${target.package} ships its code in hashed build chunks; leave probe.file out and target the function by name or fingerprint`);
  }
  return warnings;
}

/** A check that holds for nearly any call: `present` or `truthy` alone, or `not` of `absent` or `falsy`. */
function nearlyAlways(check) {
  if (!check || typeof check !== 'object') return false;
  if (Array.isArray(check.all)) return check.all.length > 0 && check.all.every(nearlyAlways);
  if (Array.isArray(check.any)) return check.any.some(nearlyAlways);
  if (check.not && typeof check.not === 'object') return check.not.type === 'absent' || check.not.type === 'falsy';
  return check.type === 'present' || check.type === 'truthy';
}

// Leaves that ask only what kind of value is there. Whether one narrows the call depends on what the
// target is passed: `brand: "Array"` on an argument that is always an array holds on every call.
const KIND_TYPES = new Set(['present', 'truthy', 'absent', 'falsy', 'typeof', 'brand', 'constructorName']);

/** Whether every leaf of the check asks only about the kind of value (no value, length, key or pattern). */
function kindOnly(check, depth = 0) {
  if (!check || typeof check !== 'object' || depth > 16) return false;
  for (const key of ['all', 'any']) if (Array.isArray(check[key])) return check[key].length > 0 && check[key].every((c) => kindOnly(c, depth + 1));
  if (check.not) return kindOnly(check.not, depth + 1);
  return check.match === undefined && check.ref === undefined && KIND_TYPES.has(check.type);
}

/** The `on` of each leaf under a `not` whose path reads every element (`*` or `**`). */
function wildcardsUnderNot(check, negated = false, out = [], depth = 0) {
  if (!check || typeof check !== 'object' || depth > 16) return out;
  for (const key of ['all', 'any']) if (Array.isArray(check[key])) for (const c of check[key]) wildcardsUnderNot(c, negated, out, depth + 1);
  if (check.not) wildcardsUnderNot(check.not, true, out, depth + 1);
  if (negated && typeof check.on === 'string' && check.on.split('.').some((seg) => seg === '*' || seg === '**')) out.push(check.on);
  return out;
}

/** Leaves of a check tree, `where` included. */
function leavesOf(check, out = [], depth = 0) {
  if (!check || typeof check !== 'object' || depth > 16) return out;
  for (const key of ['all', 'any']) if (Array.isArray(check[key])) for (const c of check[key]) leavesOf(c, out, depth + 1);
  if (check.not) leavesOf(check.not, out, depth + 1);
  if (check.on !== undefined) {
    out.push(check);
    if (check.where) leavesOf(check.where, out, depth + 1);
  }
  return out;
}

const WALKING_TYPES = new Set(['deniedKeys', 'maxDepth', 'maxKeys', 'maxNodes', 'maxBytes', 'callDepth', 'countMatches', 'textDepth', 'count']);

/** `typeof` leaves that hold where they are not negated: a single type there reads as "is", and means "is not". */
function plainTypeofLeaves(check, out = [], depth = 0, negated = false) {
  if (!check || typeof check !== 'object' || depth > 16) return out;
  for (const key of ['all', 'any']) if (Array.isArray(check[key])) for (const c of check[key]) plainTypeofLeaves(c, out, depth + 1, negated);
  if (check.not) plainTypeofLeaves(check.not, out, depth + 1, !negated);
  if (check.on !== undefined) {
    const one = typeof check.value === 'string' || (Array.isArray(check.value) && check.value.length === 1);
    if (check.type === 'typeof' && !negated && one) out.push(check);
    if (check.where) plainTypeofLeaves(check.where, out, depth + 1, false);
  }
  return out;
}

// Names that objects usually inherit (a prototype field or getter: DOM nodes, errors, typed arrays) rather
// than own. A check reads own data properties only, so one of these reads as absent on most objects.
const USUALLY_INHERITED = new Set([
  'nodeType', 'nodeName', 'nodeValue', 'tagName', 'localName', 'namespaceURI', 'ownerDocument',
  'parentNode', 'childNodes', 'firstChild', 'lastChild', 'nextSibling', 'previousSibling', 'documentElement',
  'attributes', 'textContent', 'innerHTML', 'outerHTML', 'byteLength', 'byteOffset', 'hasOwnProperty',
  'toString', 'valueOf', '__proto__',
]);

/** The path segments a check reads, from its `on` and `ref` (the leading `arg:N`, `this` or `return` left out). */
function readNames(leaf) {
  const names = [];
  for (const path of [leaf.on, leaf.ref]) {
    if (typeof path !== 'string' || path.startsWith('$')) continue;
    names.push(...path.split('.').slice(1));
  }
  return names;
}

/** Leaves whose cost does not grow with the value they read. */
const FIXED_COST_TYPES = new Set([
  'typeof', 'absent', 'present', 'falsy', 'truthy', 'maxLength', 'brand',
  'equals', 'notEquals', 'lessThan', 'lessThanOrEqual', 'greaterThan', 'greaterThanOrEqual',
]);

/**
 * Whether a check's cost can grow with what it reads: any leaf but a fixed-cost one on a plain path. Only
 * such a check's CPU is measured, so a cheap check pays nothing for the measuring.
 */
export function checkCostVaries(check) {
  return leavesOf(check).some((l) =>
    !FIXED_COST_TYPES.has(l.type) || l.ref !== undefined || l.where !== undefined || l.match !== undefined || (typeof l.on === 'string' && l.on.split('.').some((seg) => seg === '*' || seg === '**')));
}

/** Leaves that keep or read state another evaluation of the same check changes. */
const STATE_LEAF_TYPES = new Set(['calls', 'total', 'bytes', 'remember', 'mark', 'marked', 'reset']);

/**
 * Whether evaluating a check twice on one call can give two answers, or change what a later call sees:
 * it has a state leaf anywhere in it (one nested past what is read counts as one). Two rules with the same
 * check that keeps no state can share one evaluation per call.
 */
/** Whether a check holds an `inherited` leaf, which reads the prototypes rather than its argument. */
function holdsInherited(node, depth = 0) {
  if (node === null || typeof node !== 'object' || depth > 32) return false;
  if (node.type === 'inherited') return true;
  return Object.values(node).some((value) => holdsInherited(value, depth + 1));
}

/**
 * The parts of a check that read the prototypes: the entries of its top-level `any` that hold an `inherited`
 * leaf. Null where it has none. A check memoised on its argument (`checkReadsOneArg`) runs these on every
 * call: what they read can change while the argument does not.
 */
export function checkInheritedParts(check) {
  if (!check || typeof check !== 'object' || !Array.isArray(check.any)) return null;
  const parts = check.any.filter((entry) => holdsInherited(entry));
  return parts.length > 0 ? parts : null;
}

/**
 * The one argument a check reads, where its verdict depends on that argument's value alone (no `ref`, no
 * other argument, `this` or return value, no state kept): a value it passed once passes again while it is
 * unchanged. An `inherited` leaf reads the prototypes, so it is allowed only in an entry of a top-level
 * `any` (`checkInheritedParts`), which runs again on every call. Null for any other check.
 */
export function checkReadsOneArg(check) {
  let index = null;
  const reads = (node, depth) => {
    if (node === null || typeof node !== 'object') return true;
    if (depth > 32 || Object.hasOwn(node, 'ref') || node.type === 'inherited') return false;
    if (Object.hasOwn(node, 'on')) {
      const arg = typeof node.on === 'string' ? /^arg:(\d+)(?:[.[]|$)/.exec(node.on) : null;
      if (arg === null || (index !== null && index !== Number(arg[1]))) return false;
      index = Number(arg[1]);
    }
    return Object.values(node).every((value) => reads(value, depth + 1));
  };
  const parts = checkInheritedParts(check);
  const rest = parts === null ? check : { ...check, any: check.any.filter((entry) => !parts.includes(entry)) };
  if (parts !== null && rest.any.length === 0) return null;
  return reads(rest, 0) && index !== null && !checkKeepsState(check) ? index : null;
}

export function checkKeepsState(check, depth = 0) {
  if (!check || typeof check !== 'object') return false;
  if (depth > 32) return true;
  if (typeof check.type === 'string' && STATE_LEAF_TYPES.has(check.type)) return true;
  for (const value of Object.values(check)) if (value && typeof value === 'object' && checkKeepsState(value, depth + 1)) return true;
  return false;
}

/** The table a rule's check runs from, as the runtime compiles it: `return` or `entry`; null when it cannot be read. */
function checkPhase(check) {
  try {
    return checkProblem(check) === null ? compileCheck(check).phase : null;
  } catch {
    return null;
  }
}

/**
 * How two patch rules' targets compare in one phase, as the runtime binds them: `disjoint` unless their
 * checks run from the same table (entry or return; one that cannot be read may be either), they name the
 * same package, files one module can match (an absent file matches any) and version ranges with a version
 * in common; then their functions compare as probeTargetRelation says.
 */
function patchTargetRelation(ruleA, ruleB) {
  const phaseA = checkPhase(ruleA?.check);
  const phaseB = checkPhase(ruleB?.check);
  if (phaseA !== null && phaseB !== null && phaseA !== phaseB) return 'disjoint';
  const a = ruleA?.probe;
  const b = ruleB?.probe;
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object' || a.package !== b.package) return 'disjoint';
  if (a.file !== undefined && b.file !== undefined && !probeFileMatches(a.file, b.file) && !probeFileMatches(b.file, a.file)) return 'disjoint';
  const relation = probeTargetRelation(a, b);
  return relation === 'disjoint' || !overlaps(a.versions, b.versions) ? 'disjoint' : relation;
}

/**
 * What `probes lint` holds against rules the runtime would take: `errors` for rules that should not be
 * delivered as they are, `warnings` for what to look at. `allowRisky` turns the errors for patches that
 * change what the caller holds, or answer for the function, into warnings, for a rule reviewed for them.
 * `rules` is the whole file, for checks across rules (two patch rules on one target).
 */
export function probeRuleLintProblems(rule, { allowRisky = false, rules = [] } = {}) {
  const errors = [];
  const warnings = [];
  const risky = (message) => (allowRisky ? warnings : errors).push(message);
  const target = rule?.probe ?? {};
  const patch = rule?.action === 'patch';
  if (patch && nearlyAlways(rule.check)) errors.push('a patch whose check holds for nearly every call (present, truthy, not absent) changes every call: narrow it with all');
  if (patch && target.versions === undefined) errors.push('a patch rule needs probe.versions: a patch fits the versions it was written for');
  for (const op of Array.isArray(rule?.patch) ? rule.patch : []) {
    if (op?.in_place === true) risky(`${op.op} with in_place changes an object the caller holds: run with --allow-risky after a review`);
    if (op?.op === 'return' && (op.value === null || ['boolean', 'number', 'string'].includes(typeof op.value))) {
      risky('return of a fixed boolean, number or string answers for the function (an authorisation check, say): run with --allow-risky after a review');
    }
  }
  const blocks = rule?.action === undefined || rule.action === 'block';
  if (blocks && rule?.scope === 'caller' && nearlyAlways(rule.check)) errors.push('a caller-scope block whose check holds for nearly every call blocks wherever the target runs: narrow it with all');
  // However it is written: a check that only asks what kind of value it reads holds on every call where
  // the target is always passed that kind.
  if ((patch || (blocks && rule?.scope === 'caller')) && !nearlyAlways(rule.check) && kindOnly(rule.check)) {
    risky(`a ${patch ? 'patch' : 'caller-scope block'} whose check asks only what kind of value it reads (typeof, brand, constructorName, present) holds on every call where the target is always passed that kind: narrow it with all, or run with --allow-risky after a review`);
  }
  const leaves = leavesOf(rule?.check);
  if (leaves.some((l) => l.type === 'hostIn' && l.ref === '$request.host')) {
    errors.push('hostIn with $request.host is decided by the request being checked, and inconclusive behind a proxy that is not trusted: compare with $site.hosts');
  }
  // A listed host is compared without its port, so `example.com:8080` holds for example.com on every port.
  const ported = leaves.filter((l) => l.type === 'hostIn' && Array.isArray(l.value)).flatMap((l) => l.value).filter(hostHasPort);
  if (ported.length > 0) {
    warnings.push(`hostIn compares hostnames without their port: "${String(ported[0]).slice(0, 64)}" holds for that host on every port`);
  }
  // A `*.` pattern is read the same written as a hostname or inside a URL; the hostname form says what it matches.
  const patternUrl = leaves.filter((l) => l.type === 'hostIn' && Array.isArray(l.value)).flatMap((l) => l.value)
    .find((h) => typeof h === 'string' && h.includes('://') && normalizeHost(h)?.startsWith('*.'));
  if (patternUrl !== undefined) {
    warnings.push(`hostIn value "${patternUrl.slice(0, 64)}" is a *. pattern written as a URL: list it as the plain pattern "${normalizeHost(patternUrl)}"`);
  }
  if (leaves.some((l) => WALKING_TYPES.has(l.type) || (typeof l.on === 'string' && l.on.split('.').some((seg) => seg === '*' || seg === '**')) || (l.type === 'fromRequest' && l.value === undefined))) {
    warnings.push('the check walks the value (keys, depth, every element or every request input): on a function called often with large values it costs CPU on each call; a monitor rule pauses past 100 ms a second');
  }
  for (const leaf of plainTypeofLeaves(rule?.check)) {
    const type = Array.isArray(leaf.value) ? leaf.value[0] : leaf.value;
    warnings.push(`typeof on ${String(leaf.on).slice(0, 64)} holds where the value is NOT a ${String(type).slice(0, 16)}: for "is a ${String(type).slice(0, 16)}", put it under not`);
  }
  // An `inherited` leaf reads the prototype on purpose.
  const inherited = [...new Set(leaves.filter((l) => l.type !== 'inherited').flatMap(readNames).filter((name) => USUALLY_INHERITED.has(name)))];
  if (inherited.length > 0) {
    warnings.push(`the check reads ${inherited.slice(0, 4).join(', ')}, usually inherited rather than own: checks read own data properties only, so it reads as absent on most objects; read an own field, or the call that receives the value`);
  }
  if (rule?.outsideRequest === 'block') warnings.push('outsideRequest: block throws at startup, in timers and in jobs too: only for a target whose callers there catch');
  const negated = wildcardsUnderNot(rule?.check);
  if (negated.length > 0) {
    warnings.push(`not over ${String(negated[0]).slice(0, 64)} holds only where no element matches, so one more element that does (another header named or valued so, in a list the request fills) turns it off: read the one element meant (headers.transfer-encoding, not rawHeaders.*)`);
  }
  if (patch) {
    // An error either way: where both bind one function, the first that applies wins and the result
    // depends on the order of the rules. Two targets that meet only maybe are kept apart by giving both a
    // fingerprint.
    for (const other of rules) {
      if (other === rule || other?.action !== 'patch') continue;
      const relation = patchTargetRelation(other, rule);
      if (relation === 'disjoint') continue;
      errors.push(relation === 'same'
        ? `another patch rule (${String(other.id)}) has the same target: the first that applies wins, so the result depends on their order`
        : `another patch rule (${String(other.id)}) can bind the same target: one targets by fingerprint and the other by function name, so they meet where that function has that fingerprint, and there the first that applies wins: give both a fingerprint`);
      break;
    }
  }
  return { errors, warnings };
}

/** Split delivered probe rules into the usable ones and the rejected, with reasons. Never throws. */
export function validateProbeRules(rules) {
  const accepted = [];
  const rejected = [];
  if (rules === undefined || rules === null) return { accepted, rejected };
  if (!Array.isArray(rules)) return { accepted, rejected: [{ id: '(probes)', reason: 'must be a list' }] };
  const seen = new Set();
  for (const rule of rules.slice(0, PROBE_RULE_LIMITS.maxRules)) {
    let reason;
    try {
      reason = probeRuleProblem(rule);
    } catch {
      reason = 'probe rule could not be read';
    }
    const id = idOf(rule);
    if (!reason && seen.has(id)) reason = 'duplicate probe rule id';
    if (reason) rejected.push({ id, reason });
    else {
      seen.add(id);
      accepted.push(rule);
    }
  }
  if (rules.length > PROBE_RULE_LIMITS.maxRules) {
    rejected.push({ id: '(probes)', reason: `more than ${PROBE_RULE_LIMITS.maxRules} probe rules` });
  }
  return { accepted, rejected };
}

// Half of a surrogate pair on its own; with the u flag a whole pair is one code point and does not match.
const LONE_SURROGATE = /\p{Cs}/u;
const LONE_SURROGATES = /\p{Cs}/gu;

/** An id as reported: at most 128 UTF-16 units, cut between code points, with any lone surrogate replaced. */
export function reportableId(id) {
  let text = String(id);
  if (text.length > 128) text = text.slice(0, /[\uD800-\uDBFF]/.test(text[127]) ? 127 : 128);
  return text.replace(LONE_SURROGATES, '\uFFFD');
}

function idOf(rule) {
  try {
    return rule && (typeof rule.id === 'string' || typeof rule.id === 'number') ? reportableId(rule.id) : '(unidentified)';
  } catch {
    return '(unidentified)';
  }
}
