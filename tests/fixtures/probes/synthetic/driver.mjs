// Calls each case's inputs in three passes within one process: probes dormant, the case rules switched on
// (without a reload), and the rules switched off again. The last line printed is the JSON report.
import { activateProbeRules, configureProbes, deactivateProbeRules, probeStatus, runInProbeRequest } from './runtime.mjs';
import { CASES } from './cases/index.mjs';

const BLOCK_CODE = 'PATCHSTACK_PROBE_BLOCKED';

// Keys a call adds to the shared prototypes are recorded and then deleted, so no input leaks into the next.
const SHARED = [Object.prototype, Array.prototype, Function.prototype, String.prototype];
const known = SHARED.map((proto) => new Set(Object.getOwnPropertyNames(proto)));

function restoreShared() {
  const leaked = [];
  for (let i = 0; i < SHARED.length; i++) {
    for (const name of Object.getOwnPropertyNames(SHARED[i])) {
      if (known[i].has(name)) continue;
      leaked.push(name);
      delete SHARED[i][name];
    }
  }
  return leaked;
}

// A comparable picture of a value: plain data as is, other values by a short label.
function picture(value, level = 0) {
  switch (typeof value) {
    case 'undefined':
      return '(undefined)';
    case 'function':
      return '(function)';
    case 'bigint':
      return `${value}n`;
    case 'symbol':
      return String(value);
    default:
      break;
  }
  if (value === null || typeof value !== 'object') return value;
  if (level > 6) return '(deep)';
  if (value instanceof Uint8Array) return `(bytes ${value.length})`;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => picture(item, level + 1));
  const shown = {};
  for (const key of Object.keys(value).slice(0, 50)) shown[key] = picture(value[key], level + 1);
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) shown['(prototype)'] = proto?.constructor?.name ?? '(other)';
  return shown;
}

// One input, called the way an application calls a library: inside a request, where a block throws.
async function callOnce(testCase, input) {
  let outcome;
  try {
    const value = await runInProbeRequest({ method: 'POST', path: '/case' }, () => testCase.run(input));
    outcome = { result: picture(value) };
  } catch (error) {
    outcome = error?.code === BLOCK_CODE ? { blocked: error.ruleId } : { error: String(error?.name ?? 'Error') };
  }
  outcome.polluted = restoreShared();
  return outcome;
}

async function pass(label) {
  const report = {};
  for (const testCase of CASES) {
    const entry = { benign: [], unsafe: [] };
    for (const input of testCase.benign) entry.benign.push(await callOnce(testCase, input));
    for (const input of testCase.unsafe) entry.unsafe.push(await callOnce(testCase, input));
    if (label === 'dormant') entry.shows = entry.unsafe.map((seen) => testCase.shows(seen) === true);
    report[testCase.id] = entry;
  }
  return report;
}

async function runPasses() {
  configureProbes({ report: () => {} });
  const dormant = await pass('dormant');
  const activation = activateProbeRules(CASES.map((testCase) => ({ id: testCase.id, kind: 'probe', ...testCase.rule, action: 'block', mode: 'block' })));
  const active = await pass('active');
  deactivateProbeRules();
  const after = await pass('after');
  const resolved = {};
  for (const rule of activation.active) resolved[rule.id] = rule.probes.length;
  const { pending, rejected, unsupported } = activation;
  console.log(JSON.stringify({ dormant, active, after, resolved, pending, rejected, unsupported, hits: probeStatus().stats.hits }));
}

// Not top-level await: some of the builds the driver runs in wrap it as a CommonJS module.
runPasses();
