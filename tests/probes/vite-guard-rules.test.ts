import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { patchstackProbes } from '../../src/probes/vite.js';
import { repoRoot, scratchDir } from './helpers.js';

// The ES module guard reads its rules from a file beside the code it runs in. A server build that bundles
// the guard moves that code into its own output, so the plugin puts the file there.
describe('the rules of a guard bundled into a Vite server build', () => {
  const build = async (dir: string, options: Record<string, unknown>) => {
    const vite = await import('vite');
    await vite.build({ root: dir, configFile: false, logLevel: 'silent', plugins: [patchstackProbes({ advisoryList: { packages: [] } } as never) as never], ...options });
  };
  const project = (dir: string, rules: string | null) => {
    mkdirSync(join(dir, 'patchstack'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"app","type":"module"}');
    writeFileSync(join(dir, 'patchstack', 'guard.js'), readFileSync(join(repoRoot, 'src/protect/templates/express-guard.js'), 'utf8'));
    if (rules !== null) writeFileSync(join(dir, 'patchstack', 'rules.json'), rules);
    writeFileSync(join(dir, 'server.js'), "import * as guard from './patchstack/guard.js';\nexport const app = Object.keys(guard);\n");
    writeFileSync(join(dir, 'client.js'), 'document.title = "x";\n');
  };
  const ssr = (dir: string, output = {}) => build(dir, { build: { ssr: join(dir, 'server.js'), outDir: 'dist/server', rollupOptions: { output, external: [/^@patchstack\/connect/] } } });

  it('are written beside the chunk the guard is in', async () => {
    const { dir, remove } = scratchDir('vite-guard-rules');
    try {
      const rules = '{"rules":[],"probes":[]}\n';
      project(dir, rules);
      await ssr(dir);
      expect(readFileSync(join(dir, 'dist/server/rules.json'), 'utf8')).toBe(rules);
      await ssr(dir, { entryFileNames: 'nested/[name].js' });
      expect(readFileSync(join(dir, 'dist/server/nested/rules.json'), 'utf8')).toBe(rules);
      await build(dir, { build: { outDir: 'dist/client', rollupOptions: { input: join(dir, 'client.js') } } });
      expect(existsSync(join(dir, 'dist/client/rules.json'))).toBe(false);
    } finally {
      remove();
    }
  }, 60_000);

  it('do not stop the build where the file is missing', async () => {
    const { dir, remove } = scratchDir('vite-guard-no-rules');
    try {
      project(dir, null);
      await ssr(dir);
      expect(existsSync(join(dir, 'dist/server/rules.json'))).toBe(false);
    } finally {
      remove();
    }
  }, 60_000);
});
