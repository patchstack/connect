import { describe, it, expect } from 'vitest';
import { linearRegexProblem, probePatternProblem } from '../../src/protect/probes/linear-regex.js';

// The patterns a probe rule may use: only those the platform runs in time proportional to the text.
describe('the linear-time pattern screen', () => {
  it('accepts the shapes rules use', () => {
    const accepted: Array<[string, string?]> = [
      ['(?:^|\\S)\\s{64,}\\S'],
      ['(?:^|[^\\/])\\/{1024}'],
      ['-----BEGIN [A-Z ]*(PUBLIC KEY|CERTIFICATE)-----'],
      [':\\w+[^\\/\\w:.(]+:\\w+(?![\\w(])'],
      ['^\\s*protocol\\.[a-z.]*allow', 'i'],
      ['(?:^|[\\r\\n])[^\\S\\r\\n]*\\[(?:[^\\]\\r\\n]*\\.)?__proto__[.\\]]'],
      ['^[^.]*(ImFsZyI6IkhT|bGciOiJIU|YWxnIjoiSF)'],
      ['(?:^|[.\\[\\]\'"])(?:__proto__|constructor[.\\[\\]\'"]+prototype)(?:[.\\[\\]\'"]|$)'],
      ['^\\p{L}+$', 'u'],
      ['[\\u{1F600}-\\u{1F64F}]', 'u'],
    ];
    for (const [source, flags] of accepted) expect(linearRegexProblem(source, flags), source).toBeNull();
  });

  it('refuses backreferences, whatever the group is called', () => {
    for (const source of ['(a)\\1', '(?<n>a)\\k<n>', 'x(?<π>a*)\\k<π>!', '(?<\\u0061>a)\\k<a>']) {
      expect(linearRegexProblem(source, ''), source).toBe('a backreference');
    }
  });

  it('refuses a \\p property in a negated class, which it can only judge as every character', () => {
    expect(linearRegexProblem('a[^\\P{L}]*$', 'u')).toMatch(/\\p property in a negated character class/);
    expect(linearRegexProblem('a[^\\p{L}]*$', 'u')).toMatch(/\\p property in a negated character class/);
  });

  it('reads characters past U+FFFF as the platform does, with and without u', () => {
    // Without u, a literal astral character is two code units, the first a high surrogate.
    expect(linearRegexProblem('[\u{1F600}][\\ud800-\\udbff]*$', '')).toMatch(/start inside of/);
    // With u, an escaped surrogate pair is one character.
    expect(linearRegexProblem('\\ud83d\\ude00\\u{1F600}*$', 'u')).toMatch(/start inside of/);
  });

  it('refuses choices that multiply, outside repetitions too', () => {
    expect(linearRegexProblem('x' + '(?:a|a)'.repeat(20) + 'b', '')).toMatch(/too many alternatives/);
    expect(linearRegexProblem('[ab]' + '(?:[ab]|a)'.repeat(90) + '!', '')).toMatch(/too many alternatives/);
    expect(linearRegexProblem('a?'.repeat(8) + 'a'.repeat(8), '')).toMatch(/too many alternatives/);
    // A few are allowed; alternatives that start differently are not choices at all.
    expect(linearRegexProblem('(?:ab|ac)d', '')).toBeNull();
    expect(linearRegexProblem('(?:a|b)'.repeat(40), '')).toBeNull();
  });

  it('refuses the shapes that backtrack', () => {
    const refused: Array<[string, RegExp]> = [
      ['(a+)+$', /repetition inside a repeated group/],
      ['(a|ab)+c', /branches can start with the same character/],
      ['(?:|a)+', /can match nothing/],
      ['\\p{L}+$', /start inside of/],
      ['a+b', /start inside of/],
      ['^\\d+\\w+$', /followed by something it can also match/],
      ['(?=a+)x', /lookaround that repeats/],
      ['^\\s*x', /line terminator/],
    ];
    for (const [source, why] of refused) expect(linearRegexProblem(source, source === '^\\s*x' ? 'm' : source.includes('\\p') ? 'u' : ''), source).toMatch(why);
  });

  it('runs every accepted pattern on its worst text in time proportional to the text', () => {
    const cases: Array<[string, string, string]> = [
      ['(?:^|\\S)\\s{64,}\\S', '', ' '],
      ['^\\p{L}+$', 'u', 'a'],
      ['(?:ab|ac)d', '', 'a'],
      ['-----BEGIN [A-Z ]*(PUBLIC KEY|CERTIFICATE)-----', '', 'A'],
    ];
    for (const [source, flags, unit] of cases) {
      expect(linearRegexProblem(source, flags)).toBeNull();
      const re = new RegExp(source, flags);
      // Each text is built, and made one flat string by a first run, before anything is timed. Built in the
      // timed run, the longer text (just over 128 KiB) costs an allocation of its own that the shorter one
      // does not, which on Linux takes several times what the match does.
      const texts = new Map<number, string>();
      const textOf = (n: number) => {
        let text = texts.get(n);
        if (text === undefined) {
          text = (source.startsWith('-----') ? '-----BEGIN ' : '') + unit.repeat(n) + '1';
          re.test(text);
          texts.set(n, text);
        }
        return text;
      };
      const time = (n: number) => {
        const text = textOf(n);
        const start = performance.now();
        re.test(text);
        return performance.now() - start;
      };
      // The median of five runs each: one run can be stretched by whatever else the machine is doing.
      const median = (n: number) => [0, 1, 2, 3, 4].map(() => time(n)).sort((x, y) => x - y)[2];
      time(32_768);
      const ratio = () => median(131_072) / Math.max(median(32_768), 0.05);
      // Four times the text: about four times the time, never the sixteen of a quadratic run. Up to three
      // measurements, as a loaded machine can stretch one; a quadratic run is over the limit on every one.
      let best = ratio();
      for (let i = 0; i < 2 && best >= 10; i++) best = Math.min(best, ratio());
      expect(best, source).toBeLessThan(10);
    }
  });

  it('checks the /…/flags form rules carry', () => {
    expect(probePatternProblem('/a+b/')).toMatch(/^is not a linear-time pattern: /);
    expect(probePatternProblem('/(?:^|a)b/')).toBeNull();
    expect(probePatternProblem('/a/gg')).toMatch(/is not a pattern/);
    expect(probePatternProblem('/(/')).toMatch(/compiles/);
  });
});
