// Probe rules: the experimental rule kind that switches dormant probes on.
//
// EXPERIMENTAL. Probe rules are not part of the published rule contract. They travel in a separate bundle
// field, `experimental_probes`, which every existing consumer of the contract ignores, and their schema and
// limits live in `probe-contract.json`, apart from `rule-contract.json`, until a contract version adopts
// them. The shape below may change until then.
//
//   {
//     "id": "PSP-1",
//     "kind": "probe",
//     "probe": { "package": "qs", "versions": "<6.10.3", "file": "lib/parse.js",
//                "function": "parseObject", "fingerprint": "1a2b3c4d" },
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
import { checkProblem } from './checks.js';
import { patchProblem } from './patch.js';
import { isReadableRange } from './semver.js';
import { PROBE_CONTRACT } from './probe-contract.js';

export const PROBE_RULE_ACTIONS = PROBE_CONTRACT.actions;
export const PROBE_RULE_MODES = PROBE_CONTRACT.modes;
export const PROBE_RULE_SCOPES = PROBE_CONTRACT.scopes;
export const PROBE_RULE_FIELDS = PROBE_CONTRACT.rule_fields;
export const PROBE_TARGET_FIELDS = PROBE_CONTRACT.target_fields;
export const PROBE_FINGERPRINT = new RegExp(`^[0-9a-f]{${PROBE_CONTRACT.fingerprint.length}}$`);
export const PROBE_RULE_LIMITS = PROBE_CONTRACT.rule_limits;
export const PROBE_RULE_CLASS = new RegExp(PROBE_CONTRACT.class_pattern);

/** Why a probe rule cannot be used, or null. */
export function probeRuleProblem(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return 'probe rule must be an object';
  for (const key of Object.keys(rule)) {
    if (!PROBE_RULE_FIELDS.includes(key)) return `unknown probe rule field "${key.slice(0, 64)}"`;
  }
  if (!(typeof rule.id === 'string' && rule.id !== '' && rule.id.length <= 128) && !Number.isSafeInteger(rule.id)) {
    return 'probe rule needs an id';
  }
  if (rule.kind !== undefined && rule.kind !== 'probe') return 'kind must be "probe"';
  if (rule.action !== undefined && !PROBE_RULE_ACTIONS.includes(rule.action)) return 'action must be block, log, configuration or patch';
  if ((rule.action === 'patch') !== (rule.patch !== undefined)) return rule.action === 'patch' ? 'a patch rule needs a patch list' : 'patch is only for action "patch"';
  if (rule.mode !== undefined && !PROBE_RULE_MODES.includes(rule.mode)) return 'mode must be monitor or block';
  if (rule.scope !== undefined && !PROBE_RULE_SCOPES.includes(rule.scope)) return 'scope must be request or caller';
  if (rule.class !== undefined && (typeof rule.class !== 'string' || !PROBE_RULE_CLASS.test(rule.class))) {
    return 'class must be a lower-case name (letters, digits and hyphens, up to 64)';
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
const POSITIONAL_NAME = /(?:^|\.)anon@\d+:\d+(?:\.|$)/;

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
  // of the package moves; its fingerprint, taken from its source, stays the same.
  if (typeof target.function === 'string' && POSITIONAL_NAME.test(target.function) && target.fingerprint === undefined) {
    warnings.push(`probe.function "${target.function.slice(0, 128)}" names an unnamed function by its line and column, which any rebuild or release of the package changes: add probe.fingerprint (findProbes() and the probe map give it)`);
  }
  if (typeof target.file !== 'string') return warnings;
  if (hashedFileStem(target.file) !== null) {
    warnings.push(`probe.file "${target.file.slice(0, 128)}" names a build chunk with a content hash; it matches any chunk with the same stem in its folder, under any hash, and a release can move the function to another chunk: leave file out and target by function or fingerprint`);
  } else if (HASHED_CHUNK_PACKAGES.includes(target.package)) {
    warnings.push(`${target.package} ships its code in hashed build chunks; leave probe.file out and target the function by name or fingerprint`);
  }
  return warnings;
}

/** Split delivered probe rules into the usable ones and the rejected, with reasons. Never throws. */
export function validateProbeRules(rules) {
  const accepted = [];
  const rejected = [];
  if (rules === undefined || rules === null) return { accepted, rejected };
  if (!Array.isArray(rules)) return { accepted, rejected: [{ id: '(experimental_probes)', reason: 'must be a list' }] };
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
    rejected.push({ id: '(experimental_probes)', reason: `more than ${PROBE_RULE_LIMITS.maxRules} probe rules` });
  }
  return { accepted, rejected };
}

function idOf(rule) {
  try {
    return rule && (typeof rule.id === 'string' || typeof rule.id === 'number') ? String(rule.id).slice(0, 128) : '(unidentified)';
  } catch {
    return '(unidentified)';
  }
}
