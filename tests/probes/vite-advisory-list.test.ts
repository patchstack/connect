import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdvisoryList } from '../../src/probes/advisory-list.js';

// The lookup answers in turn, as a lookup whose answer changed between two watch-mode builds would.
const answers: AdvisoryList[] = [];
vi.mock('../../src/probes/build.js', async (actual) => {
  const real: any = await actual();
  return { ...real, advisoryListFor: async () => answers[0] };
});
const { patchstackProbes } = await import('../../src/probes/vite.js');

const project = mkdtempSync(join(tmpdir(), 'ps-vite-list-'));
const file = join(project, 'node_modules', 'kept', 'index.js');
mkdirSync(join(project, 'node_modules', 'kept'), { recursive: true });
writeFileSync(join(project, 'node_modules', 'kept', 'package.json'), JSON.stringify({ name: 'kept', version: '1.0.0' }));
const source = 'exports.read = function read(v) { return { v: String(v) }; };\n';
writeFileSync(file, source);
afterAll(() => rmSync(project, { recursive: true, force: true }));

describe('the Vite plugin and the advisory list', () => {
  it('looks the list up at each build start, and transforms a cached module again when it changed', async () => {
    const plugin: any = patchstackProbes({ target: 'node', include: ['kept'], advisoryRoot: project });
    const ctx: any = {};
    answers[0] = { source: 'api', packages: ['kept'], returnProbes: ['kept'] };
    await plugin.buildStart.call(ctx);
    const first = plugin.transform.call(ctx, source, file, { ssr: true });
    answers[0] = { source: 'api', packages: [], returnProbes: [] };
    await plugin.buildStart.call(ctx);
    // The cached result of the first build is out of date under the new list.
    expect(plugin.shouldTransformCachedModule.call(ctx, { id: file, meta: first.meta })).toBe(true);
    const second = plugin.transform.call(ctx, source, file, { ssr: true });
    expect(second.code).not.toBe(first.code);
    expect(second.meta.patchstackProbesList).not.toBe(first.meta.patchstackProbesList);
    // The same list again: the module's cached transform stands.
    await plugin.buildStart.call(ctx);
    expect(plugin.shouldTransformCachedModule.call(ctx, { id: file, meta: second.meta })).toBe(false);
    const app = plugin.transform.call(ctx, 'export const a = 1;\n', '/app/src/main.js', { ssr: true });
    expect(plugin.shouldTransformCachedModule.call(ctx, { id: '/app/src/main.js', meta: app.meta })).toBe(false);
  });

  it('transforms again a dependency the previous list left out of an edge build, for a new plugin and a reused cache', async () => {
    const ctx: any = {};
    // An edge build of the packages with advisories and those the list adds (`edgeAllDependencies` off
    // where the build has that setting).
    const edge = { target: 'edge', advisoryRoot: project, edgeAllDependencies: false } as const;
    // The first build's list leaves the package out: its module is cached as it was.
    answers[0] = { source: 'api', packages: [], returnProbes: [] };
    const before: any = patchstackProbes(edge);
    await before.buildStart.call(ctx);
    const first = before.transform.call(ctx, source, file, { ssr: true });
    expect(first?.code).toBeUndefined();
    // The next build, with a new plugin and the same cache, gets a list that names it.
    answers[0] = { source: 'api', packages: ['kept'], returnProbes: [] };
    const after: any = patchstackProbes(edge);
    await after.buildStart.call(ctx);
    expect(after.shouldTransformCachedModule.call(ctx, { id: file, meta: first?.meta ?? {} })).toBe(true);
    const second = after.transform.call(ctx, source, file, { ssr: true });
    expect(second.code).toContain('kept@1.0.0:');
    // A cached dependency without the list's mark, made before it was kept, is transformed again too.
    expect(after.shouldTransformCachedModule.call(ctx, { id: file, meta: { patchstackProbesBuild: second.meta.patchstackProbesBuild } })).toBe(true);
    // Under the same list the new result stands, and so does a left-out module's.
    expect(after.shouldTransformCachedModule.call(ctx, { id: file, meta: second.meta })).toBe(false);
    const other = join(project, 'node_modules', 'other', 'index.js');
    mkdirSync(join(project, 'node_modules', 'other'), { recursive: true });
    writeFileSync(join(project, 'node_modules', 'other', 'package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
    writeFileSync(other, source);
    const skipped = after.transform.call(ctx, source, other, { ssr: true });
    expect(skipped.code).toBeUndefined();
    expect(after.shouldTransformCachedModule.call(ctx, { id: other, meta: skipped.meta })).toBe(false);
  });

  it('keeps an explicit list out of each module\'s metadata, and a changed list still changes the build key', () => {
    const many = (extra: string): AdvisoryList => ({ source: 'bundled', packages: [...Array.from({ length: 5000 }, (_, i) => `package-number-${i}`), extra], returnProbes: Array.from({ length: 5000 }, (_, i) => `package-number-${i}`) });
    const ctx: any = {};
    const plugin: any = patchstackProbes({ target: 'node', include: ['kept'], advisoryList: many('a') });
    const made = plugin.transform.call(ctx, source, file, { ssr: true });
    const browser = plugin.transform.call(ctx, source, file, { ssr: false });
    // Under a kilobyte, where the list itself is over 200 kB.
    expect(JSON.stringify(made.meta.patchstackProbesBuild).length).toBeLessThan(1024);
    expect(JSON.stringify(browser.meta).length).toBeLessThan(1024);
    expect(plugin.shouldTransformCachedModule.call(ctx, { id: file, meta: made.meta })).toBe(false);
    // Another list: the cached module is made again.
    const other: any = patchstackProbes({ target: 'node', include: ['kept'], advisoryList: many('b') });
    expect(other.shouldTransformCachedModule.call(ctx, { id: file, meta: made.meta })).toBe(true);
    expect(other.transform.call(ctx, source, file, { ssr: true }).meta.patchstackProbesBuild).not.toBe(made.meta.patchstackProbesBuild);
    // The same list, as a new object: the cached module stands.
    const same: any = patchstackProbes({ target: 'node', include: ['kept'], advisoryList: many('a') });
    expect(same.shouldTransformCachedModule.call(ctx, { id: file, meta: made.meta })).toBe(false);
  });
});
