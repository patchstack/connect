import { describe, expect, it } from 'vitest';
import { patchstackProbes } from '../../src/probes/vite.js';

// Rollup calls `intro` once per chunk. The plugin reads every module's record once per output, so the
// work grows with the chunks plus the modules, not with their product.
describe('the Rollup plugin reads module records once per output', () => {
  const run = (chunks: number, outputs = 1) => {
    const plugin: any = patchstackProbes({ target: 'node' });
    let reads = 0;
    const ids = Array.from({ length: chunks }, (_, i) => `/app/node_modules/m${i}/index.js`);
    const ctx: any = {
      getModuleIds: () => ids[Symbol.iterator](),
      getModuleInfo: () => {
        reads++;
        return { meta: {} };
      },
    };
    return (async () => {
      await plugin.buildStart.call(ctx);
      for (let o = 0; o < outputs; o++) {
        plugin.renderStart.call(ctx, { format: 'es' });
        for (let i = 0; i < chunks; i++) plugin.intro.call(ctx);
      }
      return reads;
    })();
  };

  it('grows linearly with the chunk count', async () => {
    expect(await run(50)).toBe(50);
    expect(await run(200)).toBe(200);
  });

  it('reads them again for each output and each build', async () => {
    expect(await run(10, 3)).toBe(30);
  });
});
