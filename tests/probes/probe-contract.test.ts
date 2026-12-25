import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PROBE_CONTRACT } from '../../src/protect/probes/probe-contract.js';
import { PROBE_CONTRACT_VERSION } from '../../src/protect/probes/probe-version.js';
import { CONTRACT_VERSION } from '../../src/protect/rules/contract.js';
import { publishedRuleContract } from '../../src/protect/rules/published-contract.js';
import { FINGERPRINT_LENGTH } from '../../src/probes/transform.js';
import { CHECK_LIMITS, CHECK_TYPES } from '../../src/protect/probes/checks.js';
import { PROBE_RULE_LIMITS } from '../../src/protect/probes/rules.js';
import { repoRoot } from './helpers.js';

/**
 * The probe rule schema is part of the rule contract from 2.15. Its source is its own file, and
 * `rule-contract.json` publishes it under `probes`, versioned with the rest of the contract.
 */
describe('the probe contract', () => {
  it('is what the runtime reads, generated from the JSON file without its prose', () => {
    const json = JSON.parse(readFileSync(`${repoRoot}src/protect/probes/probe-contract.json`, 'utf8'));
    const machine = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(machine);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).filter(([k]) => k !== '$comment' && k !== 'description' && !k.endsWith('_description')).map(([k, v]) => [k, machine(v)]));
    };
    expect(PROBE_CONTRACT).toEqual(machine(json));
    expect(JSON.stringify(PROBE_CONTRACT)).not.toMatch(/description/);
    const output = execFileSync(process.execPath, ['scripts/emit-probe-contract.mjs', '--check'], { cwd: repoRoot, encoding: 'utf8' });
    expect(output).toContain('up to date');
  });

  it('is rule contract 2.15: a change to the contract version changes this line too', () => {
    expect(PROBE_CONTRACT.version).toBe('2.15');
    expect(PROBE_CONTRACT_VERSION).toBe('2.15');
  });

  it('drives the checks, the rule limits and the fingerprint length', () => {
    expect(CHECK_TYPES).toEqual(PROBE_CONTRACT.check_types);
    expect(CHECK_LIMITS).toEqual(PROBE_CONTRACT.check_limits);
    expect(PROBE_RULE_LIMITS).toEqual(PROBE_CONTRACT.rule_limits);
    expect(FINGERPRINT_LENGTH).toBe(PROBE_CONTRACT.fingerprint.length);
  });

  it('is published in the rule contract under `probes`, without a version of its own', () => {
    const published = JSON.parse(readFileSync(`${repoRoot}rule-contract.json`, 'utf8'));
    const json = JSON.parse(readFileSync(`${repoRoot}src/protect/probes/probe-contract.json`, 'utf8'));
    const { $comment: _comment, version: _version, ...schema } = json;
    expect(published.probes).toEqual(schema);
    expect(publishedRuleContract().probes).toEqual(schema);
    expect(published.probes).not.toHaveProperty('version');
  });

  it('carries the rule contract version, the one the runtime advertises in X-Patchstack-Probes', () => {
    const published = JSON.parse(readFileSync(`${repoRoot}rule-contract.json`, 'utf8'));
    expect(PROBE_CONTRACT_VERSION).toBe(published.version);
    expect(PROBE_CONTRACT_VERSION).toBe(CONTRACT_VERSION);
    expect(PROBE_CONTRACT.version).toBe(CONTRACT_VERSION);
  });
});
