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
    await time(20_000);
    const small = Math.min(await time(32_768), await time(32_768));
    const large = Math.min(await time(262_144), await time(262_144));
    expect(large / Math.max(small, 0.5)).toBeLessThan(24);
  });

  it('reads a body of many bare names in time linear in its size', () => {
    const time = (pieces: number) => {
      const text = '&x'.repeat(pieces);
      const startedAt = performance.now();
      formPairs(text);
      return performance.now() - startedAt;
    };
    time(20_000);
    const small = Math.min(time(32_768), time(32_768), time(32_768));
    const large = Math.min(time(262_144), time(262_144), time(262_144));
    // Eight times the input: linear work takes about eight times as long, quadratic about sixty-four.
    expect(large / Math.max(small, 0.5)).toBeLessThan(24);
  });
});
