import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseBunLockfile } from '../../src/parsers/bun.js';
import { newGraph, type DependencyGraph } from '../../src/parsers/graph.js';
import { parseNpmLockfile } from '../../src/parsers/npm.js';
import { parsePnpmLockfile } from '../../src/parsers/pnpm.js';
import { bunLock, npmLock, pnpmLock } from './workspace-fixture.js';

/**
 * What each importer declares, kept apart in the graph: the root and every workspace member, with the
 * packages its declarations resolve to and the other workspaces they link to.
 */

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Read = (lock: string) => Promise<DependencyGraph>;
const reader = (filename: string, parse: (file: string, graph: DependencyGraph) => Promise<unknown>): Read => async (lock) => {
  const dir = mkdtempSync(join(tmpdir(), 'ps-importers-'));
  dirs.push(dir);
  writeFileSync(join(dir, filename), lock);
  const graph = newGraph();
  await parse(join(dir, filename), graph);
  return graph;
};
const pnpm = reader('pnpm-lock.yaml', (file, graph) => parsePnpmLockfile(file, undefined, graph));
const npm = reader('package-lock.json', (file, graph) => parseNpmLockfile(file, graph));
const bun = reader('bun.lock', (file, graph) => parseBunLockfile(file, undefined, graph));

/** An importer with its nodes named, so one expectation reads the same for every lockfile. */
function declared(graph: DependencyGraph, importer: string) {
  const own = graph.importers?.get(importer);
  if (own === undefined) return undefined;
  const names = (ids: string[]) => ids.map((id) => graph.nodes.get(id)!.name).sort();
  return {
    production: names(own.production),
    productionLinks: own.productionLinks,
    development: names(own.development),
    developmentLinks: own.developmentLinks,
    productionNames: [...own.productionNames].sort(),
    complete: own.complete,
  };
}

describe.each([
  ['pnpm', pnpm, pnpmLock()],
  ['npm', npm, npmLock()],
  ['bun', bun, bunLock()],
] as Array<[string, Read, string]>)('the importers a %s lockfile records', (_manager, read, lock) => {
  it('keeps a member’s declarations apart from every other importer’s', async () => {
    const graph = await read(lock);

    expect([...graph.importers!.keys()].sort()).toEqual(['', 'apps/api', 'apps/web', 'packages/shared']);
    expect(declared(graph, 'apps/web')).toEqual({
      production: ['react'],
      productionLinks: ['packages/shared'],
      development: ['vite'],
      developmentLinks: [],
      productionNames: ['@qa/shared', 'react'],
      complete: true,
    });
    expect(declared(graph, 'apps/api')).toMatchObject({ production: ['esbuild', 'ms'], development: ['semver'], productionLinks: [] });
  });

  it('names the root by the empty path', async () => {
    const graph = await read(lock);

    expect(declared(graph, '')).toMatchObject({ production: [], development: ['prettier'], complete: true });
  });

  it('leaves the merged roots as they were', async () => {
    const graph = await read(lock);

    const roots = graph.roots.filter((root) => !root.name.startsWith('@qa/')).map((root) => `${root.name}:${root.dev ? 'dev' : 'prod'}`).sort();
    expect(roots).toEqual(['esbuild:prod', 'lodash:prod', 'ms:prod', 'picomatch:dev', 'prettier:dev', 'react:prod', 'semver:dev', 'vite:dev']);
    expect(graph.complete).toBe(true);
  });
});

describe('a declaration the lockfile does not follow', () => {
  it('pnpm: a link out of the workspace names an importer that is not there', async () => {
    const graph = await pnpm(pnpmLock({ web: 'version: link:../../../elsewhere' }));

    expect(declared(graph, 'apps/web')!.productionLinks).toEqual(['../elsewhere']);
    expect(graph.importers!.has('../elsewhere')).toBe(false);
  });

  it('pnpm: an absolute link leaves the importer incomplete', async () => {
    const graph = await pnpm(pnpmLock({ web: 'version: link:/srv/elsewhere' }));

    expect(declared(graph, 'apps/web')).toMatchObject({ productionLinks: [], complete: false });
  });

  it('pnpm: a package that depends on a workspace is marked as not followed', async () => {
    const linked = "  react@18.3.1:\n    dependencies:\n      '@qa/shared': link:packages/shared\n      loose-envify: 1.4.0\n";
    const graph = await pnpm(pnpmLock({ snapshots: { react: linked } }));

    expect([...graph.unfollowed!]).toEqual(['react@18.3.1']);
  });

  it('pnpm: a dependency group written as a flow mapping leaves the graph incomplete', async () => {
    const flow = '  react@18.3.1:\n    dependencies: {loose-envify: 1.4.0}\n';
    const graph = await pnpm(pnpmLock({ snapshots: { react: flow } }));

    expect(graph.complete).toBe(false);
  });

  it('npm: a link to a folder the lockfile does not list leaves the importer incomplete', async () => {
    const graph = await npm(npmLock({ resolved: '../elsewhere', link: true }));

    expect(declared(graph, 'apps/web')).toMatchObject({ productionLinks: [], complete: false });
    expect(declared(graph, 'apps/api')!.complete).toBe(true);
  });

  it('bun: a dependency on a workspace the lockfile does not list leaves the importer incomplete', async () => {
    const graph = await bun(bunLock(['@qa/shared@workspace:packages/elsewhere']));

    expect(declared(graph, 'apps/web')).toMatchObject({ productionLinks: [], complete: false });
  });
});
