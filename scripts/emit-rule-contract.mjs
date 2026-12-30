#!/usr/bin/env node
// Writes `rule-contract.json` from src/protect/rules/published-contract.js: contract.js and the probe contract.
//
// The engine's rule vocabulary, published for the layers that produce or forward a rule document: the
// vPatch skill that authors one, Hub's importer, and the platform's ingress. None of them can import this
// package's source, and each of them was checking a different, weaker thing — so a rule naming a source the
// resolver cannot resolve passed every gate and screened nothing.
//
// Committed, like capabilities.json, so a change to the contract is a reviewable diff rather than something
// that appears silently in dist. `tests/protect/rule-contract-artifact.test.ts` fails if it drifts.
//
// Deliberately NOT in package.json `files`: consumers vendor this file from the repository and record which
// version they copied, which is what makes the version field load-bearing. Shipping it in the tarball would
// invite reading it at runtime from an installed copy, where its version says nothing about the engine the
// consumer is actually talking to.
//
// It also writes `probe-target-overlap.json` beside it (see scripts/probe-target-overlap.mjs): cases of how
// two probe targets compare, which the same layers vendor with the contract. `--check` checks both.
import { writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishedRuleContract } from '../src/protect/rules/published-contract.js';
import { targetOverlapDocument } from './probe-target-overlap.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const document = {
  $comment: 'Generated from src/protect/rules/contract.js by scripts/emit-rule-contract.mjs. Do not edit.',
  ...publishedRuleContract(),
};

const files = [
  ['rule-contract.json', JSON.stringify(document, null, 2) + '\n'],
  ['probe-target-overlap.json', JSON.stringify(targetOverlapDocument(), null, 2) + '\n'],
];

if (process.argv.includes('--check')) {
  for (const [name, text] of files) {
    let current = '';
    try {
      current = readFileSync(join(root, name), 'utf8');
    } catch {
      console.error(`${name} is missing — run \`npm run rule-contract\` and commit the result.`);
      process.exit(1);
    }
    if (current !== text) {
      console.error(`${name} is stale — run \`npm run rule-contract\` and commit the result.`);
      process.exit(1);
    }
  }
  console.log('rule-contract.json and probe-target-overlap.json are up to date.');
} else {
  for (const [name, text] of files) writeFileSync(join(root, name), text);
  console.log(`wrote rule-contract.json (contract version ${document.version}) and probe-target-overlap.json`);
}
