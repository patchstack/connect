import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildWirePayload } from '../../src/normalize.js';
import { scanLockfile } from '../../src/parsers/index.js';
import { bunLock, json, MANIFESTS, npmLock, PNPM, pnpmLock, ROOT, VERSIONS, WEB } from './workspace-fixture.js';

/**
 * Dependency scope for a workspace member scanned from its own folder, which has no lockfile: the scope is
 * read from the workspace root's lockfile, for that member alone.
 * The workspace is the one `workspace-fixture.ts` describes.
 */

const dirs: string[] = [];
function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-member-scope-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function scopeOf(dir: string): Promise<{ devScope: boolean; dev: Record<string, boolean> }> {
  const manifest = await scanLockfile(dir);
  return {
    devScope: buildWirePayload(manifest).payload.devScope,
    dev: Object.fromEntries(manifest.packages.filter((entry) => entry.name in VERSIONS).map((entry) => [entry.name, entry.dev === true])),
  };
}

const LOCKFILES: Array<[string, Record<string, string>]> = [
  ['pnpm', { ...PNPM, 'pnpm-lock.yaml': pnpmLock() }],
  ['npm', { ...MANIFESTS, 'package-lock.json': npmLock() }],
  ['bun', { ...MANIFESTS, 'bun.lock': bunLock() }],
];

describe.each(LOCKFILES)('a %s workspace member scanned from its own folder', (_manager, files) => {
  it('gets its own scope, not the workspace’s', async () => {
    const root = workspace(files);

    expect(await scopeOf(join(root, 'apps/web'))).toEqual({
      devScope: true,
      dev: {
        // Its own production dependencies, and those of the workspace it depends on.
        react: false, 'loose-envify': false, lodash: false,
        // Its build tool, and what only that tool pulls in, though another member ships it.
        vite: true, esbuild: true,
        // The root's tooling, and the devDependencies of other members.
        prettier: true, semver: true, picomatch: true,
        // Another member's production dependency: still listed, and not called development-only.
        ms: false,
      },
    });
  });

  it('keeps a package it ships in production when it also builds with it', async () => {
    const root = workspace(files);

    const { dev } = await scopeOf(join(root, 'apps/api'));

    expect(dev).toMatchObject({ esbuild: false, ms: false, semver: true, vite: true, react: false });
  });

  it('marks the same packages from the root as before', async () => {
    const root = workspace(files);

    const { devScope, dev } = await scopeOf(root);

    expect(devScope).toBe(true);
    expect(dev).toMatchObject({ esbuild: false, vite: true, prettier: true, react: false, ms: false });
  });
});

describe('a workspace member whose scope cannot be read with certainty gets none', () => {
  const withheld = async (files: Record<string, string>, member = 'apps/web') => {
    const root = workspace(files);
    const manifest = await scanLockfile(join(root, member));
    expect(manifest.packages.length).toBeGreaterThan(0);
    expect(manifest.packages.filter((entry) => entry.dev !== undefined)).toEqual([]);
    expect(buildWirePayload(manifest).payload.devScope).toBe(false);
  };
  const pnpm = (lock: string, extra: Record<string, string> = {}) => ({ ...PNPM, 'pnpm-lock.yaml': lock, ...extra });

  it('when its package.json declares a production dependency the lockfile does not give it', async () => {
    await withheld(pnpm(pnpmLock(), { 'apps/web/package.json': json({ ...WEB, dependencies: { ...WEB.dependencies, ms: '2.1.3' } }) }));
  });

  it('when its start command runs a devDependency', async () => {
    await withheld(pnpm(pnpmLock(), { 'apps/web/package.json': json({ ...WEB, scripts: { start: 'vite preview' } }) }));
  });

  it('when the workspace root’s start command runs a devDependency', async () => {
    await withheld(pnpm(pnpmLock(), { 'package.json': json({ ...ROOT, scripts: { start: 'prettier --check .' } }) }));
  });

  it('when the lockfile lists no importer for it', async () => {
    await withheld(pnpm(pnpmLock(), { 'apps/admin/package.json': json({ name: '@qa/admin', dependencies: {} }) }), 'apps/admin');
  });

  it('when it links to a folder outside the workspace', async () => {
    await withheld(pnpm(pnpmLock({ web: 'version: link:../../../elsewhere' })));
  });

  it('when a package it reaches depends on a workspace', async () => {
    const linked = "  react@18.3.1:\n    dependencies:\n      '@qa/shared': link:packages/shared\n      loose-envify: 1.4.0\n";
    await withheld(pnpm(pnpmLock({ snapshots: { react: linked } })));
  });

  it('when a dependency resolves to nothing in the lockfile', async () => {
    await withheld(pnpm(pnpmLock({ snapshots: { 'loose-envify': '' } })));
  });

  it('npm: when it links to a folder the lockfile does not list', async () => {
    await withheld({ ...MANIFESTS, 'package-lock.json': npmLock({ resolved: '../elsewhere', link: true }) });
  });

  it('bun: when it depends on a workspace the lockfile does not list', async () => {
    await withheld({ ...MANIFESTS, 'bun.lock': bunLock(['@qa/shared@workspace:packages/elsewhere']) });
  });

  it('yarn: the lockfile records no scope for anyone', async () => {
    await withheld({
      ...MANIFESTS,
      'yarn.lock': [
        '# yarn lockfile v1',
        '',
        ...Object.entries(VERSIONS).map(([name, version]) => `${name}@${version}:\n  version "${version}"\n`),
      ].join('\n'),
    });
  });
});
