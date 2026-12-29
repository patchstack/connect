import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Yarn's Plug'n'Play patches `fs` with file handles that do not implement sync. A write still completes.
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  fsyncSync: () => { throw new Error('Method not implemented'); },
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      return Object.assign(handle, { sync: async () => { throw new Error('FileHandle.sync: Method not implemented'); } });
    },
  };
});

const { ignoreUnsupportedSync, writeProjectFileSync } = await import('../src/safe-file.js');
const { writeSecretFile } = await import('../src/config.js');

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-sync-'));
  dirs.push(dir);
  return dir;
}

describe('a file system without sync', () => {
  it('still writes a project file', () => {
    const dir = project();
    writeProjectFileSync(dir, join(dir, 'a.json'), '{}\n');
    expect(readFileSync(join(dir, 'a.json'), 'utf8')).toBe('{}\n');
  });

  it('still writes the secret file', async () => {
    const dir = project();
    await writeSecretFile(dir, { apiKey: 'k' } as never);
    expect(JSON.parse(readFileSync(join(dir, '.patchstackrc.local.json'), 'utf8'))).toEqual({ apiKey: 'k' });
  });

  it('still fails on any other error', () => {
    expect(() => ignoreUnsupportedSync(Object.assign(new Error('no space left'), { code: 'ENOSPC' }))).toThrow('no space left');
    expect(() => ignoreUnsupportedSync(Object.assign(new Error('x'), { code: 'ENOSYS' }))).not.toThrow();
  });
});
