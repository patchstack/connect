import { describe, it, expect, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scratchDir } from './helpers.js';

// The plan cache's folder in the system's temporary folder, which other users can write to: the cache
// folder ownership check, and plan files written new rather than through what is already at their path.

const posix = typeof process.getuid === 'function';
const saved = process.env.TMPDIR;
const removers: Array<() => void> = [];

afterEach(() => {
  if (saved === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved;
  for (const remove of removers.splice(0)) remove();
  vi.doUnmock('../../src/probes/write-whole.js');
  vi.resetModules();
});

/** A project whose node_modules/.cache cannot be made, and a temporary folder of its own. */
function setup(): { app: string; temp: string; folder: string } {
  const { dir, remove } = scratchDir('cache-folder');
  removers.push(remove);
  const app = join(dir, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'node_modules'), 'a file, not a folder');
  const temp = join(dir, 'tmp');
  mkdirSync(temp);
  process.env.TMPDIR = temp;
  return { app, temp, folder: join(temp, `patchstack-probes-${process.getuid!()}`) };
}

describe.skipIf(!posix)('the cache folder ownership check', () => {
  it('makes the folder private, and uses it', async () => {
    const { loadTimeCacheDir } = await import('../../src/probes/plan-cache.js');
    const { app, folder } = setup();
    expect(loadTimeCacheDir(app)).toBe(folder);
    expect(lstatSync(folder).mode & 0o777).toBe(0o700);
  });

  it('does not use a cache folder another user can write', async () => {
    const { loadTimeCacheDir } = await import('../../src/probes/plan-cache.js');
    const { app, folder } = setup();
    mkdirSync(folder);
    chmodSync(folder, 0o777);
    expect(loadTimeCacheDir(app)).toBeNull();
    chmodSync(folder, 0o770);
    expect(loadTimeCacheDir(app)).toBeNull();
    chmodSync(folder, 0o700);
    expect(loadTimeCacheDir(app)).toBe(folder);
  });

  it('does not use a link in place of the folder', async () => {
    const { loadTimeCacheDir } = await import('../../src/probes/plan-cache.js');
    const { app, temp, folder } = setup();
    const elsewhere = join(temp, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, folder);
    expect(loadTimeCacheDir(app)).toBeNull();
  });
});

describe('plan files', () => {
  it('are written new, not through a link already at their path', async () => {
    const { openPlanCache, PLAN_FOLDER } = await import('../../src/probes/plan-cache.js');
    const { dir, remove } = scratchDir('cache-link');
    removers.push(remove);
    const key = 'ab'.padEnd(64, '0');
    const target = join(dir, 'target.txt');
    writeFileSync(target, 'unchanged');
    const shard = join(dir, 'cache', PLAN_FOLDER, 'ab');
    mkdirSync(shard, { recursive: true });
    const file = join(shard, `${key}.json`);
    symlinkSync(target, file);
    const cache = openPlanCache(join(dir, 'cache'));
    cache.set(key, null);
    await vi.waitFor(() => expect(lstatSync(file).isSymbolicLink()).toBe(false), { timeout: 2000 });
    expect(readFileSync(target, 'utf8')).toBe('unchanged');
    expect(readFileSync(file, 'utf8')).toBe('null');
  });

  it('are written a few at a time', async () => {
    let active = 0;
    let most = 0;
    let written = 0;
    vi.doMock('../../src/probes/write-whole.js', async (original) => ({
      ...(await original<typeof import('../../src/probes/write-whole.js')>()),
      writeWholeAsync: async () => {
        active++;
        most = Math.max(most, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        written++;
      },
    }));
    const { openPlanCache } = await import('../../src/probes/plan-cache.js');
    const { dir, remove } = scratchDir('cache-burst');
    removers.push(remove);
    const cache = openPlanCache(dir);
    for (let i = 0; i < 100; i++) cache.set(i.toString(16).padStart(64, '0'), null);
    await vi.waitFor(() => expect(written).toBe(100), { timeout: 5000 });
    expect(most).toBe(16);
    expect(existsSync(dir)).toBe(true);
  });
});
