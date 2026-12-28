import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdvisoryList } from '../../src/probes/advisory-list.js';

// The lookup's answer, changed in between as a lookup whose answer changed between two builds would be.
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
  it('looks the list up once, at the first build start, and builds with it', async () => {
    const plugin: any = patchstackProbes({ target: 'node', include: ['kept'], advisoryRoot: project });
    const ctx: any = {};
    answers[0] = { source: 'api', packages: ['kept'], returnProbes: ['kept'] };
    await plugin.buildStart.call(ctx);
    const first = plugin.transform.call(ctx, source, file, { ssr: true });
    expect(first.code).toContain('__psv');
    // A later build of the same plugin keeps that list: a changed list applies from the next start.
    answers[0] = { source: 'api', packages: [], returnProbes: [] };
    await plugin.buildStart.call(ctx);
    expect(plugin.shouldTransformCachedModule.call(ctx, { id: file, meta: first.meta })).toBe(false);
    expect(plugin.transform.call(ctx, source, file, { ssr: true }).code).toBe(first.code);
  });

  it("keeps an explicit list out of each module's metadata", () => {
    const many: AdvisoryList = { source: 'bundled', packages: Array.from({ length: 5000 }, (_, i) => `package-number-${i}`), returnProbes: Array.from({ length: 5000 }, (_, i) => `package-number-${i}`) };
    const ctx: any = {};
    const plugin: any = patchstackProbes({ target: 'node', include: ['kept'], advisoryList: many });
    const made = plugin.transform.call(ctx, source, file, { ssr: true });
    const browser = plugin.transform.call(ctx, source, file, { ssr: false });
    // Under a kilobyte, where the list itself is over 200 kB.
    expect(JSON.stringify(made.meta.patchstackProbesBuild).length).toBeLessThan(1024);
    expect(JSON.stringify(browser.meta).length).toBeLessThan(1024);
    expect(plugin.shouldTransformCachedModule.call(ctx, { id: file, meta: made.meta })).toBe(false);
  });
});
