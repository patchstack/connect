import { describe, it, expect } from 'vitest';
import { probeRuleLintProblems, probeRuleProblem } from '../../src/protect/probes/rules.js';
import { isReadableRange, overlaps, satisfies } from '../../src/protect/probes/semver.js';

// What load-time validation and `probes lint` accept matches what the runtime does with a rule.

const blockRule = (probe: object) => ({ id: 'r', probe: { package: 'lib', function: 'f', ...probe }, check: { on: 'arg:0', type: 'maxLength', value: 8 }, action: 'block' });

describe('version ranges', () => {
  it('refuses a comparator with no major number, which would read as every version', () => {
    for (const range of ['-1.2', '--', '-x', 'v', '=', '>=', '< v', '1.0.0 - v', '>=1.0.0 || =']) {
      expect(isReadableRange(range), range).toBe(false);
      expect(probeRuleProblem(blockRule({ versions: range })), range).toMatch(/not a readable version range/);
    }
  });

  it('keeps wildcards and partial versions', () => {
    for (const range of ['*', 'x', '>=*', '1', '1.x', 'v1.2', '=1.2.3', '>= 1.0.0, < 1.2.6', '1.0 - 2', '^0.2', '~1.2.3 || >=3']) {
      expect(isReadableRange(range), range).toBe(true);
      expect(probeRuleProblem(blockRule({ versions: range })), range).toBeNull();
    }
  });

  it('refuses an empty alternative beside ||, which would read as every version', () => {
    for (const range of ['<1.0.0 ||', '1.0.0 ||', '|| 1.0.0', '>=1 ||  || <0.5', '1.0.0 || ,', '||']) {
      expect(isReadableRange(range), range).toBe(false);
      expect(probeRuleProblem(blockRule({ versions: range })), range).toMatch(/not a readable version range/);
    }
    for (const range of ['', ' ', '*', '* || 1.0.0', '1.0.0 || x']) expect(isReadableRange(range), range).toBe(true);
  });

  it('leaves matching as it was', () => {
    expect(satisfies('0.5.0', '<1.0.0 ||')).toBe(true);
    expect(satisfies('5.0.0', '1.0.0 ||')).toBe(true);
    expect(satisfies('1.2.3', '>=1.0.0 <2')).toBe(true);
    expect(satisfies('1.2.3', '*')).toBe(true);
    expect(satisfies('3.0.0', '<2')).toBe(false);
  });
});

describe('two patch rules on one target', () => {
  const patchRule = (id: string, probe: object) => ({
    id, probe: { package: 'lib', ...probe }, action: 'patch', mode: 'block',
    check: { on: 'arg:0', type: 'regex', value: '/x/' }, patch: [{ op: 'clamp', at: 'arg:0', max: 3 }],
  });
  const clash = (a: object, b: object) => {
    const first = patchRule('a', a);
    const second = patchRule('b', b);
    return /same target/.test(probeRuleLintProblems(second, { rules: [first, second] }).errors.join());
  };

  it('finds the same target written differently', () => {
    expect(clash({ function: 'f', versions: '<2' }, { versions: '<2', function: 'f' })).toBe(true);
    expect(clash({ function: 'f', versions: '<2' }, { function: 'f', fingerprint: '1a2b3c4d', versions: '<2' })).toBe(true);
    expect(clash({ function: 'f', versions: '<6.10.3' }, { function: 'f', versions: '<6.9.0' })).toBe(true);
    expect(clash({ function: 'f', versions: '<2', file: 'lib/a.js' }, { function: 'f', versions: '<2' })).toBe(true);
    expect(clash({ function: 'f', versions: '<2', file: 'dist/chunk-OE4NN4TA.mjs' }, { function: 'f', versions: '<2', file: 'dist/chunk-B7XQ2ZPA.js' })).toBe(true);
    expect(clash({ function: 'f', versions: '1.x || 3.x' }, { function: 'f', versions: '>=3.1.0 <4' })).toBe(true);
  });

  it('keeps apart targets the runtime binds apart', () => {
    expect(clash({ function: 'f', versions: '<2' }, { function: 'g', versions: '<2' })).toBe(false);
    expect(clash({ function: 'f', versions: '<2' }, { function: 'f', versions: '>=2' })).toBe(false);
    expect(clash({ function: 'f', versions: '<2', fingerprint: '1a2b3c4d' }, { function: 'f', versions: '<2', fingerprint: '5e6f7a8b' })).toBe(false);
    expect(clash({ function: 'f', versions: '<2', file: 'lib/a.js' }, { function: 'f', versions: '<2', file: 'lib/b.js' })).toBe(false);
    expect(clash({ function: 'f', versions: '<2' }, { package: 'other', function: 'f', versions: '<2' })).toBe(false);
  });

  it('reads a function-only target and a fingerprint-only target as one', () => {
    expect(clash({ function: 'f', versions: '<2' }, { fingerprint: '1a2b3c4d', versions: '<2' })).toBe(true);
  });

  it('keeps apart a patch on the arguments and one on the return value, which run from separate tables', () => {
    const entry = patchRule('a', { function: 'f', versions: '<2' });
    const exit = {
      ...patchRule('b', { function: 'f', versions: '<2' }),
      check: { on: 'return.url', type: 'regex', value: '/x/' }, patch: [{ op: 'clamp', at: 'return.url', max: 3 }],
    };
    const otherExit = { ...exit, id: 'c' };
    expect(probeRuleProblem(exit)).toBeNull();
    const errors = (rule: object, rules: object[]) => probeRuleLintProblems(rule, { rules }).errors.filter((e) => /same target/.test(e));
    expect(errors(exit, [entry, exit])).toEqual([]);
    expect(errors(entry, [entry, exit])).toEqual([]);
    expect(errors(exit, [exit, otherExit])).toHaveLength(1);
  });

  it('reads overlapping ranges', () => {
    expect(overlaps('<6.10.3', '<6.9.0')).toBe(true);
    expect(overlaps('<=1.2.3', '>=1.2.3')).toBe(true);
    expect(overlaps('<1.2.3', '>=1.2.3')).toBe(false);
    expect(overlaps('^1.2.0', '~1.3.0')).toBe(true);
    expect(overlaps('1.2.3', '1.2.4')).toBe(false);
    expect(overlaps(undefined, '<1')).toBe(true);
    expect(overlaps('*', '>=5')).toBe(true);
    expect(overlaps('>1.2.3', '<=1.2.3')).toBe(false);
    expect(overlaps('>1.0.0', '<=1.0.1')).toBe(true);
  });

  it('skips an unreadable set inside ||, as satisfies does', () => {
    expect(overlaps('nonsense || <1', '>=2')).toBe(false);
    expect(overlaps('nonsense || <1', '<0.5')).toBe(true);
    expect(overlaps('nonsense', '*')).toBe(false);
  });

  it('finds no overlap where only a prerelease fits, unless a range names one of that version and the other admits it', () => {
    expect(overlaps('>1.0.0', '<1.0.1')).toBe(false);
    expect(overlaps('<2.0.0', '>=2.0.0-0')).toBe(false);
    expect(satisfies('2.0.0-1', '<2.0.0')).toBe(false);
    expect(overlaps('>=2.0.0-beta.1 <2.0.0', '<2.0.0-rc.1 >=2.0.0-alpha')).toBe(true);
    expect(satisfies('2.0.0-beta.1', '>=2.0.0-beta.1 <2.0.0')).toBe(true);
    expect(satisfies('2.0.0-beta.1', '<2.0.0-rc.1 >=2.0.0-alpha')).toBe(true);
    expect(overlaps('1.2.3-beta', '1.2.3-beta')).toBe(true);
    expect(overlaps('>1.0.0 <1.0.1-rc', '>=1.0.1-alpha')).toBe(true);
    expect(overlaps('>1.0.0 <1.0.1-rc', '>=1.0.0 <1.0.1')).toBe(false);    // A range that names no prerelease of a version reads one as that release, as satisfies does.
    expect(overlaps('>1.0.0 <1.0.1-rc', '<=1.0.1')).toBe(true);
    expect(satisfies('1.0.1-beta', '>1.0.0 <1.0.1-rc')).toBe(true);
    expect(satisfies('1.0.1-beta', '<=1.0.1')).toBe(true);
    expect(overlaps('>=15.0.0-canary.3 <15.0.0', '>=15.0.0 <15.0.4')).toBe(true);
    expect(overlaps('>=15.0.0-canary.3 <15.0.0', '>=15.0.1 <15.0.4')).toBe(false);
  });
});

describe('patch targets the runtime cannot use', () => {
  const patchRule = (patch: object[]) => ({
    id: 'p', probe: { package: 'lib', function: 'f', versions: '<2' }, action: 'patch', mode: 'block',
    check: { on: 'arg:0', type: 'regex', value: '/x/' }, patch,
  });

  it('refuses ** in a patch path, which a patch would read as a key', () => {
    expect(probeRuleProblem(patchRule([{ op: 'delete', at: 'arg:0.**', keys: ['a'] }]))).toMatch(/\*\*/);
    expect(probeRuleProblem(patchRule([{ op: 'set', at: 'arg:0.a', from: 'arg:1.**.b' }]))).toMatch(/\*\*/);
    expect(probeRuleProblem(patchRule([{ op: 'delete', at: 'arg:0', keys: ['a'], keys_from: 'arg:1.**' }]))).toMatch(/\*\*/);
    expect(probeRuleProblem(patchRule([{ op: 'delete', at: 'arg:0.a', keys: ['b'] }]))).toBeNull();
  });

  it('refuses an operation that replaces this, and keeps delete and rename on it', () => {
    for (const op of [
      { op: 'set', at: 'this', value: {}, in_place: true },
      { op: 'rewrite', at: 'this', steps: [{ fn: 'trim' }], in_place: true },
      { op: 'clamp', at: 'this', max: 1, in_place: true },
      { op: 'coerce', at: 'this', to: 'string', in_place: true },
    ]) {
      expect(probeRuleProblem(patchRule([op])), op.op).toMatch(/cannot replace this/);
    }
    expect(probeRuleProblem(patchRule([{ op: 'delete', at: 'this', keys: ['a'], in_place: true }]))).toBeNull();
    expect(probeRuleProblem(patchRule([{ op: 'rename', at: 'this', from: 'a', to: 'b', in_place: true }]))).toBeNull();
    expect(probeRuleProblem(patchRule([{ op: 'set', at: 'this.a', value: 1, in_place: true }]))).toBeNull();
  });
});

describe('patches the runtime runs', () => {
  const patchRule = (patch: object[]) => ({
    id: 'p', probe: { package: 'lib', function: 'f', versions: '<2' }, action: 'patch', mode: 'block',
    check: { on: 'arg:0', type: 'regex', value: '/x/' }, patch,
  });

  it('reads a rename\'s from as a key, so one that starts with return is not a read of the return value', () => {
    expect(probeRuleProblem(patchRule([{ op: 'rename', at: 'arg:0', from: 'returnTo', to: 'next' }]))).toBeNull();
    expect(probeRuleProblem(patchRule([{ op: 'set', at: 'arg:0.a', from: 'return.b' }]))).toMatch(/return value/);
  });

  it('takes $$ in a replacement, as the runtime does, and refuses a lone $', () => {
    const replace = (text: string) => probeRuleProblem(patchRule([{ op: 'rewrite', at: 'arg:0', steps: [{ fn: 'replace', pattern: '/a/', with: text }] }]));
    for (const ok of ['$$', 'a$$b', '$1$$', '$$$1', '$$$$', 'plain']) expect(replace(ok), ok).toBeNull();
    for (const bad of ['$', 'a$b', '$$$', '$0', '$&']) expect(replace(bad), bad).toMatch(/\$1-\$9 and \$\$/);
  });
});

describe('hostIn values', () => {
  const hostRule = (value: string[]) => ({ id: 'h', probe: { package: 'lib', function: 'f' }, check: { on: 'arg:0', type: 'hostIn', value }, action: 'block' });

  it('refuses a URL whose parsed host is not the host its text shows', () => {
    for (const value of [
      'https://ex%61mple.com',
      'https://exa\tmple.com',
      'https://exa\nmple.com',
      'https://example.com\\@other.test',
      'https://\\example.com',
      'https://user@example.com',
      'https://ｅxample.com',
      'https://bücher.de',
      'http://0x7f.1',
      'https://user@*.example.com',
      'https://*.ex%61mple.com',
      'http://[::1]@example.com',
      'http://[0:0:0:0:0:0:0:1]@example.com',
    ]) {
      expect(probeRuleProblem(hostRule([value])), JSON.stringify(value)).toMatch(/hostIn value/);
    }
  });

  it('keeps hostnames, patterns and plain URLs', () => {
    for (const value of [
      'example.com', '*.example.com', 'https://example.com', 'https://Example.COM:8443/path?q', 'https://example.com./', 'http://[::1]:3000', 'https://xn--bcher-kva.de',
    ]) {
      expect(probeRuleProblem(hostRule([value])), value).toBeNull();
    }
  });

  it('keeps a *. pattern inside a URL, which the runtime reads as the pattern', () => {
    for (const value of ['https://*.example.com', 'https://*.Example.com:8443/']) {
      expect(probeRuleProblem(hostRule([value])), value).toBeNull();
    }
  });

  it('keeps an IPv6 address written in another form of the same address', () => {
    for (const value of ['http://[0:0:0:0:0:0:0:1]', 'http://[0:0:0:0:0:0:0:1]:3000/', 'http://[::FFFF:127.0.0.1]', 'http://[2001:DB8::0:1]']) {
      expect(probeRuleProblem(hostRule([value])), value).toBeNull();
    }
  });

  it('reads an accepted URL value as the host its text shows', async () => {
    const { normalizeHost } = await import('../../src/protect/probes/site.js');
    expect(normalizeHost('https://*.example.com')).toBe('*.example.com');
    expect(normalizeHost('http://[0:0:0:0:0:0:0:1]')).toBe('[::1]');
    expect(normalizeHost('http://[::FFFF:127.0.0.1]')).toBe('[::ffff:7f00:1]');
  });

  it('warns in lint about a *. pattern written as a URL', () => {
    const warned = (value: string[]) => probeRuleLintProblems(hostRule(value)).warnings.filter((w) => /plain pattern/.test(w));
    expect(warned(['https://*.example.com'])).toHaveLength(1);
    expect(warned(['https://*.example.com'])[0]).toMatch(/"\*\.example\.com"/);
    expect(warned(['*.example.com', 'https://example.com'])).toEqual([]);
  });

  it('leaves the runtime reading of a value as it was', async () => {
    const { normalizeHost } = await import('../../src/protect/probes/site.js');
    expect(normalizeHost('https://ex%61mple.com')).toBe('example.com');
    expect(normalizeHost('example.com:8080')).toBe('example.com');
  });

  it('warns in lint about a listed host with a port, which holds on every port', () => {
    const warned = (value: string[]) => probeRuleLintProblems(hostRule(value)).warnings.filter((w) => /without their port/.test(w));
    expect(warned(['example.com:8080'])).toHaveLength(1);
    expect(warned(['https://example.com:8443/'])).toHaveLength(1);
    expect(warned(['[::1]:3000'])).toHaveLength(1);
    expect(warned(['example.com', 'https://example.com/', '[::1]'])).toEqual([]);
    expect(warned(['example.com:', 'http://a.com:', 'http://a.com:/path', '[::1]:'])).toEqual([]);
    expect(probeRuleProblem(hostRule(['example.com:8080']))).toBeNull();
  });
});

describe('not over every element', () => {
  const rule = (check: object) => ({ id: 'n', probe: { package: 'lib', function: 'f' }, check, action: 'block' });
  const warned = (check: object) => probeRuleLintProblems(rule(check)).warnings.filter((w) => /holds only where no element matches/.test(w));

  it('warns where one more element that matches would turn the check off', () => {
    const upgrade = { on: 'arg:0.rawHeaders.*', type: 'regex', value: '/^websocket$/i' };
    expect(warned({ not: upgrade })).toHaveLength(1);
    expect(warned({ all: [{ on: 'arg:0.method', type: 'equals', value: 'GET' }, { not: { any: [upgrade] } }] })).toHaveLength(1);
    expect(warned({ not: { on: 'arg:0.**', type: 'deniedKeys', value: ['x'] } })).toHaveLength(1);
  });

  it('keeps quiet on a wildcard outside not, and on not over one element', () => {
    expect(warned({ on: 'arg:0.rawHeaders.*', type: 'regex', value: '/^websocket$/i' })).toEqual([]);
    expect(warned({ not: { on: 'arg:0.headers.upgrade', type: 'regex', value: '/^websocket$/i' } })).toEqual([]);
  });
});
