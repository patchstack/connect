import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearPackageCache, packageInfo, probeIdPrefix } from '../../src/probes/package-info.js';
import { scratchDir } from './helpers.js';

describe('the package a file belongs to', () => {
  it('attributes a vendored copy to its own name where the package holding it pins that version', () => {
    const { dir, remove } = scratchDir('package-info');
    try {
      clearPackageCache();
      const host = join(dir, 'node_modules', 'host');
      const put = (at: string, json: object) => {
        mkdirSync(at, { recursive: true });
        writeFileSync(join(at, 'package.json'), JSON.stringify(json));
        writeFileSync(join(at, 'index.js'), '');
      };
      put(host, { name: 'host', version: '15.5.9', devDependencies: { cookie: '0.4.1', aliased: 'npm:aliased@2.0.0', ranged: '^1.0.0' } });
      put(join(host, 'dist', 'compiled', 'cookie'), { name: 'cookie', main: 'index.js' });
      put(join(host, 'dist', 'compiled', 'aliased'), { name: 'aliased' });
      put(join(host, 'dist', 'compiled', 'ranged'), { name: 'ranged' });
      put(join(host, 'dist', 'compiled', 'unpinned'), { name: 'unpinned' });
      put(join(host, 'dist', 'esm'), { type: 'module' });
      const cookie = join(host, 'dist', 'compiled', 'cookie', 'index.js');
      expect(packageInfo(cookie)).toEqual({ name: 'cookie', version: '0.4.1', dir: join(host, 'dist', 'compiled', 'cookie') });
      expect(probeIdPrefix(packageInfo(cookie), cookie)).toBe('cookie@0.4.1:index.js:');
      expect(packageInfo(join(host, 'dist', 'compiled', 'aliased', 'index.js'))).toMatchObject({ name: 'aliased', version: '2.0.0' });
      // No exact version known: the copy stays the host's, as before; nothing is guessed.
      for (const name of ['ranged', 'unpinned']) expect(packageInfo(join(host, 'dist', 'compiled', name, 'index.js'))).toMatchObject({ name: 'host', version: '15.5.9', dir: host });
      expect(packageInfo(join(host, 'dist', 'esm', 'index.js'))).toMatchObject({ name: 'host', dir: host });
    } finally {
      clearPackageCache();
      remove();
    }
  });
});
