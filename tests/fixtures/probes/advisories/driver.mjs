// Runs every advisory case three times in one process: with all probes dormant, after the case rules are
// switched on (no reload), and after they are switched off again. Prints one line of JSON.
import { activateProbeRules, configureProbes, deactivateProbeRules, probeStatus, runInProbeRequest } from './runtime.mjs';
import { CASES } from './cases/index.mjs';

const BLOCKED = 'PATCHSTACK_PROBE_BLOCKED';

// What a call did, in a form two runs can compare: its result or error, and any keys it added to shared
// prototypes (which are removed again so one input cannot affect the next).
const PROTOTYPES = [Object.prototype, Array.prototype, Function.prototype, String.prototype];
const before = PROTOTYPES.map((p) => new Set(Object.getOwnPropertyNames(p)));

function summarize(value, depth = 0) {
  if (value === undefined) return '(undefined)';
  if (typeof value === 'function') return '(function)';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return String(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 6) return '(deep)';
  if (value instanceof Uint8Array) return `(bytes ${value.length})`;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => summarize(v, depth + 1));
  const out = {};
  for (const key of Object.keys(value).slice(0, 50)) out[key] = summarize(value[key], depth + 1);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) out['(prototype)'] = proto?.constructor?.name ?? '(other)';
  return out;
}

function cleanPrototypes() {
  const added = [];
  PROTOTYPES.forEach((proto, i) => {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (before[i].has(key)) continue;
      added.push(key);
      delete proto[key];
    }
  });
  return added;
}

async function observe(testCase, input) {
  try {
    // As an application would call it: while handling a request, where a blocking rule may throw.
    const result = await runInProbeRequest({ method: 'POST', path: '/case' }, () => testCase.run(input));
    return { result: summarize(result), polluted: cleanPrototypes() };
  } catch (error) {
    const polluted = cleanPrototypes();
    if (error?.code === BLOCKED) return { blocked: error.ruleId, polluted };
    return { error: String(error?.name ?? 'Error'), polluted };
  }
}

async function phase(name) {
  const out = {};
  for (const testCase of CASES) {
    const benign = [];
    const unsafe = [];
    for (const input of testCase.benign) benign.push(await observe(testCase, input));
    for (const input of testCase.unsafe) unsafe.push(await observe(testCase, input));
    out[testCase.ghsa] = { benign, unsafe };
    if (name === 'dormant') out[testCase.ghsa].shows = testCase.unsafe.map((_, i) => testCase.shows(unsafe[i]) === true);
  }
  return out;
}

(async () => {
  configureProbes({ report: () => {} });
  const dormant = await phase('dormant');
  const rules = CASES.map((c) => ({ id: c.ghsa, kind: 'probe', ...c.rule, action: 'block', mode: 'block' }));
  const activation = activateProbeRules(rules);
  const active = await phase('active');
  deactivateProbeRules();
  const after = await phase('after');
  const resolved = Object.fromEntries(activation.active.map((a) => [a.id, a.probes.length]));
  console.log(JSON.stringify({ dormant, active, after, resolved, pending: activation.pending, rejected: activation.rejected, unsupported: activation.unsupported, hits: probeStatus().stats.hits }));
})();
