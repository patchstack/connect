import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('../../src/map/surface.js', async (original) => ({ ...(await original<typeof import('../../src/map/surface.js')>()), clientOnlyBundle: vi.fn(() => null) }));

const { clientOnlyBundle } = await import('../../src/map/surface.js');
const { unwireProbes } = await import('../../src/protect/install/probes.js');

describe('removal in a workspace package', () => {
  it('reads no package sources where no other package carries the plugin that reads the originals', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const root = mkdtempSync(path.join(tmpdir(), 'ps-probes-sibling-reads-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }));
      const api = path.join(root, 'apps', 'api');
      mkdirSync(api, { recursive: true });
      writeFileSync(path.join(api, 'package.json'), JSON.stringify({ name: 'api', scripts: { build: 'tsc && patchstack-connect probes instrument --best-effort' } }, null, 2) + '\n');
      for (const name of ['site', 'admin']) {
        const dir = path.join(root, 'apps', name);
        mkdirSync(path.join(dir, 'src'), { recursive: true });
        writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, dependencies: { vite: '5' }, scripts: { build: 'vite build' } }, null, 2) + '\n');
        writeFileSync(path.join(dir, 'index.html'), '<script type="module" src="/src/main.ts"></script>\n');
        writeFileSync(path.join(dir, 'src', 'main.ts'), 'document.title = "x";\n');
      }
      expect(unwireProbes(api).changed).toEqual(['package.json']);
      expect(clientOnlyBundle).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
