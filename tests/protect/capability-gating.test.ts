import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { matchProblem, parameterProblem } from '../../src/protect/rules/contract.js';

/**
 * A rule that uses vocabulary added in contract 2.14 must be REFUSED by a guard built on 2.13, never
 * accepted and run as something else. The refusal is what makes delivering it to an older guard safe:
 * the rule is dropped with a reported reason instead of shipping as protection that never matches.
 *
 * The 2.13 document is the one this repository published, kept as a fixture so the check reads that
 * guard's grammar rather than a description of it. The failure this guards against is a spelling an
 * older grammar happens to admit: `server.HTTP_RAW_…` would pass the `HTTP_` prefix and resolve to a
 * header nobody sends.
 */
const previous = JSON.parse(readFileSync(new URL('./fixtures/rule-contract-2.13.json', import.meta.url), 'utf8'));

function refusedBy(contract: any, parameter: string): boolean {
  const dot = parameter.indexOf('.');
  const name = dot === -1 ? parameter : parameter.slice(0, dot);
  const source = contract.sources[name];
  if (source === undefined) return true;
  if (dot === -1) return source.keyed === true;
  if (source.keyed !== true) return true;
  const key = parameter.slice(dot + 1);
  if (source.keys === 'any') return false;
  if (source.keys?.includes(key)) return false;
  return !(source.key_prefixes ?? []).some((prefix: string) => key.startsWith(prefix) && key.length > prefix.length);
}

const ADDED_PARAMETERS = [
  'body',
  'query',
  'server.REQUEST_URI_RAW',
  'server.REQUEST_TARGET_SOURCE',
  'server.RAW_HEADER_NAMES',
  'server.RAW_HTTP_X_ORIGINAL_URL',
  'server.RAW_HTTP_HOST',
  'multipart.header_names',
  'multipart.content_disposition',
];

describe('vocabulary added in contract 2.14', () => {
  it('is published by this contract', () => {
    for (const parameter of ADDED_PARAMETERS) expect(parameterProblem(parameter), parameter).toBeNull();
    expect(matchProblem({ type: 'deep_key', key: '__proto__' }, 'body')).toBeNull();
  });

  it.each(ADDED_PARAMETERS)('is refused by a 2.13 guard: %s', (parameter) => {
    expect(previous.version).toBe('2.13');
    expect(refusedBy(previous, parameter)).toBe(true);
  });

  it('includes a match type a 2.13 guard does not know', () => {
    expect(previous.match_types).not.toContain('deep_key');
  });

  it('changes nothing a 2.13 guard already accepted', () => {
    for (const parameter of ['server.REQUEST_URI', 'server.REQUEST_PATH', 'server.HTTP_HOST', 'post.a', 'get.*', 'raw']) {
      expect(refusedBy(previous, parameter), parameter).toBe(false);
      expect(parameterProblem(parameter), parameter).toBeNull();
    }
  });
});

/**
 * Contract 2.15 adopts the probe rule schema, under `probes`, and changes nothing else: a 2.14 guard reads
 * every request rule the same way, and ignores the probe rule bundle field it does not know.
 */
const v214 = JSON.parse(readFileSync(new URL('./fixtures/rule-contract-2.14.json', import.meta.url), 'utf8'));

describe('contract 2.15', () => {
  it('is the 2.14 contract with the probe rule schema added', () => {
    const current = JSON.parse(readFileSync(new URL('../../rule-contract.json', import.meta.url), 'utf8'));
    expect(v214.version).toBe('2.14');
    expect(current.version).toBe('2.15');
    expect(v214).not.toHaveProperty('probes');
    const { version: _current, probes, ...rest } = current;
    const { version: _previous, ...previousRest } = v214;
    expect(rest).toEqual(previousRest);
    expect(probes.kind).toBe('probe');
  });
});
