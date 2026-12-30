import { describe, expect, it } from 'vitest';
import { fromFetchRequest } from '../../src/protect/engine/fetch.js';
import { formPairs } from '../../src/protect/engine/urlencoded.js';

// A form body is read into the pairs Node's URLSearchParams and querystring give, in time linear in its size.
describe('a form body', () => {
  it('reads the same pairs as URLSearchParams, odd input included', () => {
    for (const text of [
      'a=1&b=2', 'a=1&a=2&a=3', 'a+b=c+d', 'a=%41%42', 'a=%zz&b=%4', 'a=%', '=v&k=', '&&a&&b=&', 'a=%E2%82%AC', 'a=%FF%FE',
      'a=%C3', 'é=%41é', 'a=b=c', '%3D=%26', 'x=%u0041', '😀%C3=1', 'a=\ud800',
    ]) {
      expect(formPairs(text), text).toEqual([...new URLSearchParams(text)]);
    }
  });

  it('shapes a form body of many bare names in time linear in its size', async () => {
    const time = async (pieces: number) => {
      const body = '&x'.repeat(pieces);
      const startedAt = performance.now();
      await fromFetchRequest(new Request('http://app.test/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }));
      return performance.now() - startedAt;
    };
    const best = async (pieces: number, runs: number) => {
      let least = Infinity;
      for (let run = 0; run < runs; run++) least = Math.min(least, await time(pieces));
      return least;
    };
    await time(20_000);
    const small = await best(16_384, 5);
    const large = await best(262_144, 3);
    // Sixteen times the input: linear work takes about sixteen times as long, quadratic about 256 times.
    expect(large / Math.max(small, 0.5)).toBeLessThan(80);
  });

  it('reads a body of many bare names in time linear in its size', () => {
    const time = (pieces: number) => {
      const text = '&x'.repeat(pieces);
      const startedAt = performance.now();
      formPairs(text);
      return performance.now() - startedAt;
    };
    const best = (pieces: number, runs: number) => {
      let least = Infinity;
      for (let run = 0; run < runs; run++) least = Math.min(least, time(pieces));
      return least;
    };
    time(20_000);
    const small = best(16_384, 5);
    const large = best(262_144, 3);
    // Sixteen times the input: linear work takes about sixteen times as long, quadratic about 256 times.
    expect(large / Math.max(small, 0.5)).toBeLessThan(80);
  });
});
