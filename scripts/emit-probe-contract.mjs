#!/usr/bin/env node
// Writes `src/protect/probes/probe-contract.js` from `src/protect/probes/probe-contract.json`, and
// `src/protect/probes/probe-version.js` from the rule contract's version.
//
// The JSON file is the probe rule schema. Rule contract 2.15 adopted it: `rule-contract.json` publishes it
// under `probes` (see src/protect/rules/published-contract.js), and its `version` is the rule contract's. The runtime
// reads the same data through the generated module, because a JSON import needs import attributes that not
// every runtime or bundler the protect build targets accepts. `probe-version.js` holds the version alone, for
// the part of the runtime that every guard loads: the rest of the contract is read only with the probe
// runtime. `--check` fails when either module has drifted from the JSON, and both modes fail when the JSON's
// `version` is not the rule contract's.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const json = fileURLToPath(new URL('../src/protect/probes/probe-contract.json', import.meta.url));
const out = fileURLToPath(new URL('../src/protect/probes/probe-contract.js', import.meta.url));
const versionOut = fileURLToPath(new URL('../src/protect/probes/probe-version.js', import.meta.url));
const ruleContractSource = fileURLToPath(new URL('../src/protect/rules/contract.js', import.meta.url));
const contract = JSON.parse(readFileSync(json, 'utf8'));
// Read as text, so the check does not load the runtime's modules.
const ruleContractVersion = /^export const CONTRACT_VERSION = '([^']+)';$/m.exec(readFileSync(ruleContractSource, 'utf8'))?.[1];
if (contract.version !== ruleContractVersion) {
  console.error(`probe-contract.json has version ${JSON.stringify(contract.version)}, but the rule contract is ${JSON.stringify(ruleContractVersion)}: the probe schema is versioned with the rule contract.`);
  process.exit(1);
}
const text =
  '// Generated from probe-contract.json by scripts/emit-probe-contract.mjs. Do not edit.\n' +
  'const freeze = (value) => {\n' +
  "  if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);\n" +
  '  return Object.freeze(value);\n' +
  '};\n\n' +
  `export const PROBE_CONTRACT = /* @__PURE__ */ freeze(${JSON.stringify(contract, null, 2)});\n`;
const versionText =
  '// The rule contract version, from src/protect/rules/contract.js, by scripts/emit-probe-contract.mjs. Do not edit.\n' +
  `export const PROBE_CONTRACT_VERSION = ${JSON.stringify(ruleContractVersion)};\n`;
const read = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    // Missing counts as stale.
    return '';
  }
};

if (process.argv.includes('--check')) {
  if (read(out) !== text || read(versionOut) !== versionText) {
    console.error('src/protect/probes/probe-contract.js or probe-version.js is stale — run `npm run probe-contract` and commit the result.');
    process.exit(1);
  }
  console.log('probe-contract.js and probe-version.js are up to date.');
} else {
  writeFileSync(out, text);
  writeFileSync(versionOut, versionText);
  console.log(`wrote ${out} (${contract.version})`);
}
