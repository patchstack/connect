import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PROBE_CONTRACT } from '../../src/protect/probes/probe-contract.js';
import { ruleContract } from '../../src/protect/rules/contract.js';
import { FINGERPRINT_LENGTH } from '../../src/probes/transform.js';
import { CHECK_LIMITS, CHECK_TYPES } from '../../src/protect/probes/checks.js';
import { PROBE_RULE_LIMITS } from '../../src/protect/probes/rules.js';
import { repoRoot } from './helpers.js';

/**
 * Probe rules are experimental, so their schema lives in its own file and the published rule contract is
 * left exactly as it is: other layers keep byte-identical copies of `rule-contract.json`.
 */
describe('the experimental probe contract', () => {
  it('is what the runtime reads, generated from the JSON file', () => {
    const json = JSON.parse(readFileSync(`${repoRoot}src/protect/probes/probe-contract.json`, 'utf8'));
    expect(PROBE_CONTRACT).toEqual(json);
    const output = execFileSync(process.execPath, ['scripts/emit-probe-contract.mjs', '--check'], { cwd: repoRoot, encoding: 'utf8' });
    expect(output).toContain('up to date');
  });

  it('drives the checks, the rule limits and the fingerprint length', () => {
    expect(CHECK_TYPES).toEqual(PROBE_CONTRACT.check_types);
    expect(CHECK_LIMITS).toEqual(PROBE_CONTRACT.check_limits);
    expect(PROBE_RULE_LIMITS).toEqual(PROBE_CONTRACT.rule_limits);
    expect(FINGERPRINT_LENGTH).toBe(PROBE_CONTRACT.fingerprint.length);
  });

  it('stays out of the published rule contract', () => {
    const published = JSON.parse(readFileSync(`${repoRoot}rule-contract.json`, 'utf8'));
    expect(JSON.stringify(published)).not.toContain('probe');
    expect(JSON.stringify(ruleContract())).not.toContain('experimental');
  });
});
