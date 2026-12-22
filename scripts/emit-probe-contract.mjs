#!/usr/bin/env node
// Writes `src/protect/probes/probe-contract.js` and `src/protect/probes/probe-version.js` from
// `src/protect/probes/probe-contract.json`.
//
// The JSON file is the experimental probe rule schema, kept apart from `rule-contract.json` (which other
// layers vendor byte for byte) until a contract version adopts it. The runtime reads the same data through
// the generated module, because a JSON import needs import attributes that not every runtime or bundler the
// protect build targets accepts. `probe-version.js` holds the version alone, for the part of the runtime that
// every guard loads: the rest of the contract is read only with the probe runtime. `--check` fails when
// either module has drifted from the JSON.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const json = fileURLToPath(new URL('../src/protect/probes/probe-contract.json', import.meta.url));
const out = fileURLToPath(new URL('../src/protect/probes/probe-contract.js', import.meta.url));
const versionOut = fileURLToPath(new URL('../src/protect/probes/probe-version.js', import.meta.url));
const contract = JSON.parse(readFileSync(json, 'utf8'));
const text =
  '// Generated from probe-contract.json by scripts/emit-probe-contract.mjs. Do not edit.\n' +
  'const freeze = (value) => {\n' +
  "  if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);\n" +
  '  return Object.freeze(value);\n' +
  '};\n\n' +
  `export const PROBE_CONTRACT = freeze(${JSON.stringify(contract, null, 2)});\n`;
const versionText =
  '// Generated from probe-contract.json by scripts/emit-probe-contract.mjs. Do not edit.\n' +
  `export const PROBE_CONTRACT_VERSION = ${JSON.stringify(contract.version)};\n`;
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
