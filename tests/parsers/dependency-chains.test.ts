import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeManifestChecksum } from '../../src/checksum.js';
import { buildWirePayload, type WirePackage, type WirePayload } from '../../src/normalize.js';
import { computeChains, newGraph, addEdge } from '../../src/parsers/graph.js';
import { scanLockfile } from '../../src/parsers/index.js';
import { splitDescriptors } from '../../src/parsers/yarn.js';

/**
 * Parent chains: for every package, whether the project declares it, and the shortest chains from a
 * direct dependency down to it.
 *
 * The fixtures are real lockfiles, written by npm 10, pnpm 9 and 8, yarn 4 and 1, and bun, for one small
 * project: `cross-spawn` and `debug` in production, `execa` as a devDependency. `execa` depends on
 * `cross-spawn` too, so the packages under `cross-spawn` are reached both ways, and yarn resolves execa's
 * copy to a second version.
 */

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'chains');
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A private copy, so nothing a scan or a test writes lands in the fixture. */
function copyOf(fixture: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-chains-'));
  scratch.push(dir);
  cpSync(join(FIXTURES, fixture), dir, { recursive: true });
  return dir;
}

async function payloadOf(dir: string, options: Parameters<typeof buildWirePayload>[1] = {}): Promise<WirePayload> {
  return buildWirePayload(await scanLockfile(dir), options).payload;
}

const entry = (payload: WirePayload, identity: string): WirePackage => {
  const found = payload.packages.find((pkg) => `${pkg.name}@${pkg.version}` === identity);
  expect(found, identity).toBeDefined();
  return found!;
};

describe.each(['npm', 'pnpm-v9', 'pnpm-v6', 'yarn-berry', 'yarn-v1', 'bun'])('a %s lockfile', (fixture) => {
  it('marks the declared packages direct, and only those', async () => {
    const payload = await payloadOf(copyOf(fixture));

    expect(payload.chainsComplete).toBe(true);
    const direct = payload.packages.filter((pkg) => pkg.direct === true).map((pkg) => pkg.name).sort();
    expect(direct).toEqual(['cross-spawn', 'debug', 'execa']);
    expect(payload.packages.every((pkg) => typeof pkg.direct === 'boolean')).toBe(true);
    expect(entry(payload, 'cross-spawn@7.0.6')).not.toHaveProperty('chains');
    expect(entry(payload, 'cross-spawn@7.0.6')).not.toHaveProperty('chainRoots');
  });

  it('gives a transitive package its shortest chain from each direct dependency', async () => {
    const payload = await payloadOf(copyOf(fixture));

    const isexe = entry(payload, 'isexe@2.0.0');
    expect(isexe.direct).toBe(false);
    expect(isexe.chains).toEqual([['cross-spawn', 'which']]);
    expect(isexe.devChains).toEqual([['execa', 'cross-spawn', 'which']]);
    expect(isexe.chainRoots).toBe(2);
    expect(entry(payload, 'ms@2.1.3')).toMatchObject({ direct: false, chains: [['debug']], chainRoots: 1 });
  });

  it('marks a chain that only a devDependency starts as dev, and keeps it out of `chains`', async () => {
    const payload = await payloadOf(copyOf(fixture));

    const mimic = entry(payload, 'mimic-fn@2.1.0');
    expect(mimic.devChains).toEqual([['execa', 'onetime']]);
    expect(mimic).not.toHaveProperty('chains');
    expect(mimic.chainRoots).toBe(1);
  });
});

describe('a second version of a package', () => {
  it('has its own chains: yarn resolves execa’s cross-spawn separately', async () => {
    const payload = await payloadOf(copyOf('yarn-berry'));

    expect(entry(payload, 'cross-spawn@7.1.2')).toMatchObject({ direct: false, devChains: [['execa']], chainRoots: 1 });
    expect(entry(payload, 'cross-spawn@7.0.6').direct).toBe(true);
  });
});

describe('the bounds', () => {
  it('keeps at most `maxChains`, shortest first', async () => {
    const payload = await payloadOf(copyOf('npm'), { chainLimits: { maxChains: 1, maxDepth: 10 } });

    const isexe = entry(payload, 'isexe@2.0.0');
    expect(isexe.chains).toEqual([['cross-spawn', 'which']]);
    expect(isexe).not.toHaveProperty('devChains');
    // Still says there are two, so a reader knows one is not shown.
    expect(isexe.chainRoots).toBe(2);
  });

  it('leaves out a chain longer than `maxDepth`, and still counts its direct dependency', async () => {
    const payload = await payloadOf(copyOf('npm'), { chainLimits: { maxChains: 3, maxDepth: 1 } });

    const isexe = entry(payload, 'isexe@2.0.0');
    expect(isexe).not.toHaveProperty('chains');
    expect(isexe).not.toHaveProperty('devChains');
    expect(isexe.chainRoots).toBe(2);
    expect(entry(payload, 'which@2.0.2').chains).toEqual([['cross-spawn']]);
  });

  it('sends fewer chains per package when they would not fit the byte budget', async () => {
    const full = await payloadOf(copyOf('npm'));
    // Every byte the chain fields add to the body, their keys and brackets included.
    const chainBytes = (payload: WirePayload) => JSON.stringify(payload).length - JSON.stringify({
      ...payload,
      packages: payload.packages.map(({ chains: _c, devChains: _d, ...rest }) => rest),
    }).length;
    const budget = chainBytes(full) - 1;

    const fitted = await payloadOf(copyOf('npm'), { chainByteBudget: budget });

    expect(chainBytes(fitted)).toBeLessThanOrEqual(budget);
    expect(entry(fitted, 'isexe@2.0.0').chains).toEqual([['cross-spawn', 'which']]);
    expect(entry(fitted, 'isexe@2.0.0')).not.toHaveProperty('devChains');
    expect(entry(fitted, 'isexe@2.0.0').chainRoots).toBe(2);
    expect(fitted.chainsComplete).toBe(true);
  });

  it('sends no chains at all when not even one each fits, and keeps the counts', async () => {
    const payload = await payloadOf(copyOf('npm'), { chainByteBudget: 10 });

    expect(payload.packages.some((pkg) => pkg.chains !== undefined || pkg.devChains !== undefined)).toBe(false);
    expect(entry(payload, 'isexe@2.0.0').chainRoots).toBe(2);
  });
});

describe('a graph too large to walk', () => {
  it('reports only `direct`, and says the chains are not complete', async () => {
    const payload = await payloadOf(copyOf('npm'), { chainLimits: { maxChains: 3, maxDepth: 10, maxWork: 10 } });

    expect(payload.chainsComplete).toBe(false);
    expect(entry(payload, 'cross-spawn@7.0.6').direct).toBe(true);
    expect(entry(payload, 'isexe@2.0.0')).toEqual({ name: 'isexe', version: '2.0.0', direct: false });
  });
});

describe('what the chains do not change', () => {
  it('leaves the build checksum on names and versions alone', async () => {
    const payload = await payloadOf(copyOf('npm'));
    const bare = payload.packages.map(({ name, version }) => ({ name, version }));

    expect(computeManifestChecksum(payload.packages)).toBe(computeManifestChecksum(bare));
  });

  it('carries package names only, never a path or a range', async () => {
    const payload = await payloadOf(copyOf('npm'));
    const names = new Set(payload.packages.map((pkg) => pkg.name));

    for (const pkg of payload.packages) {
      for (const chain of [...(pkg.chains ?? []), ...(pkg.devChains ?? [])]) {
        for (const name of chain) expect(names.has(name), name).toBe(true);
      }
    }
  });
});

describe('when the graph cannot be trusted whole', () => {
  it('says so when a required dependency is missing, and keeps the chains it could read', async () => {
    const dir = copyOf('npm');
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    delete lock.packages['node_modules/isexe'];
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));

    const payload = await payloadOf(dir);

    expect(payload.chainsComplete).toBe(false);
    expect(entry(payload, 'ms@2.1.3').chains).toEqual([['debug']]);
  });

  it('does not count an optional dependency this platform skipped as missing', async () => {
    const dir = copyOf('npm');
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    lock.packages['node_modules/debug'].optionalDependencies = { fsevents: '^2.3.3' };
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));

    expect((await payloadOf(dir)).chainsComplete).toBe(true);
  });

  it('says so when a package sits outside every chain', async () => {
    const dir = copyOf('npm');
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    lock.packages['node_modules/orphan'] = { version: '1.0.0' };
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));

    const payload = await payloadOf(dir);

    expect(payload.chainsComplete).toBe(false);
    expect(entry(payload, 'orphan@1.0.0')).toMatchObject({ direct: false, chainRoots: 0 });
  });

  it('sends nothing about chains for a v1 package-lock.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-chains-v1-'));
    scratch.push(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { debug: '4.3.7' } }));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 1,
      dependencies: { debug: { version: '4.3.7', requires: { ms: '^2.1.3' } }, ms: { version: '2.1.3' } },
    }));

    const payload = await payloadOf(dir);

    expect(payload.chainsComplete).toBe(false);
    expect(payload.packages.some((pkg) => 'direct' in pkg || 'chains' in pkg)).toBe(false);
  });

  it('marks no chain dev-only when the app is served by a devDependency', async () => {
    const dir = copyOf('npm');
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    // A command this reader cannot settle counts as running dev tooling.
    pkg.scripts = { start: 'eval "$START_COMMAND"' };
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    const manifest = await scanLockfile(dir);
    // The command runs a dev tool, so the scan withholds dev scope: no chain may claim it either.
    expect(manifest.packages.every((entry) => entry.dev === undefined)).toBe(true);

    const payload = buildWirePayload(manifest).payload;

    expect(payload.packages.some((p) => p.devChains !== undefined)).toBe(false);
    expect(entry(payload, 'isexe@2.0.0').chains).toEqual([['cross-spawn', 'which'], ['execa', 'cross-spawn', 'which']]);
  });

  it('drops the graph for a workspace member read through its root’s lockfile', async () => {
    const root = copyOf('npm');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    pkg.workspaces = ['apps/*'];
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
    const member = join(root, 'apps', 'web');
    cpSync(join(FIXTURES, 'npm', 'package.json'), join(member, 'package.json'));

    const payload = await payloadOf(member);

    expect(payload.chainsComplete).toBe(false);
    expect(payload.packages.some((p) => 'direct' in p)).toBe(false);
  });
});

describe('computeChains', () => {
  it('prefers a production chain over a dev chain of the same length', () => {
    const graph = newGraph();
    for (const name of ['a', 'b', 'leaf']) graph.nodes.set(name, { name, version: '1.0.0' });
    addEdge(graph, 'a', 'leaf');
    addEdge(graph, 'b', 'leaf');
    graph.roots.push({ name: 'a', id: 'a', dev: true }, { name: 'b', id: 'b', dev: false });

    const result = computeChains(graph, { maxChains: 1, maxDepth: 10 });

    expect(result.byIdentity.get('leaf@1.0.0')).toEqual({ direct: false, chains: [{ path: ['b'] }], roots: 2 });
  });

  it('treats a name a workspace declares as production unless every declaration is dev', () => {
    const graph = newGraph();
    for (const name of ['a', 'leaf']) graph.nodes.set(name, { name, version: '1.0.0' });
    addEdge(graph, 'a', 'leaf');
    graph.roots.push({ name: 'a', id: 'a', dev: true }, { name: 'a', id: 'a', dev: false });

    expect(computeChains(graph).byIdentity.get('leaf@1.0.0')!.chains).toEqual([{ path: ['a'] }]);
  });

  it('counts a package installed twice at one version once per direct dependency', () => {
    const graph = newGraph();
    graph.nodes.set('a', { name: 'a', version: '1.0.0' });
    graph.nodes.set('b', { name: 'b', version: '1.0.0' });
    graph.nodes.set('leaf-1', { name: 'leaf', version: '1.0.0' });
    graph.nodes.set('leaf-2', { name: 'leaf', version: '1.0.0' });
    addEdge(graph, 'a', 'leaf-1');
    addEdge(graph, 'a', 'b');
    addEdge(graph, 'b', 'leaf-2');
    graph.roots.push({ name: 'a', id: 'a', dev: false });

    expect(computeChains(graph).byIdentity.get('leaf@1.0.0')).toEqual({ direct: false, chains: [{ path: ['a'] }], roots: 1 });
  });

  it('terminates on a cycle', () => {
    const graph = newGraph();
    for (const name of ['a', 'b', 'c']) graph.nodes.set(name, { name, version: '1.0.0' });
    addEdge(graph, 'a', 'b');
    addEdge(graph, 'b', 'c');
    addEdge(graph, 'c', 'b');
    graph.roots.push({ name: 'a', id: 'a', dev: false });

    const result = computeChains(graph);

    expect(result.byIdentity.get('c@1.0.0')!.chains).toEqual([{ path: ['a', 'b'] }]);
    expect(result.complete).toBe(true);
  });
});

describe('yarn berry keys that resolve several descriptors', () => {
  it('splits a quoted list into descriptors', () => {
    expect(splitDescriptors('"path-key@npm:^3.0.0, path-key@npm:^3.1.0"')).toEqual([
      'path-key@npm:^3.0.0',
      'path-key@npm:^3.1.0',
    ]);
  });

  it('names the package correctly in the inventory', async () => {
    const payload = await payloadOf(copyOf('yarn-berry'));

    expect(payload.packages.map((pkg) => pkg.name)).toContain('path-key');
    expect(payload.packages.every((pkg) => /^(?:@[^/]+\/)?[^/@\s,^]+$/.test(pkg.name))).toBe(true);
  });
});

describe('a project with workspaces', () => {
  /** A fresh project from a file map, for lockfile shapes the generated fixtures do not cover. */
  function projectOf(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'ps-chains-ws-'));
    scratch.push(dir);
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
    return dir;
  }

  it('npm: marks each workspace package direct and keeps the chains complete', async () => {
    const dir = projectOf({
      'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/a'], dependencies: { debug: '^4.3.4' } }),
      'packages/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { lodash: '^4.17.21' } }),
      'package-lock.json': JSON.stringify({
        name: 'root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'root', workspaces: ['packages/a'], dependencies: { debug: '^4.3.4' } },
          'node_modules/a': { resolved: 'packages/a', link: true },
          'node_modules/debug': { version: '4.3.4', dependencies: { ms: '2.1.2' } },
          'node_modules/lodash': { version: '4.17.21' },
          'node_modules/ms': { version: '2.1.2' },
          'packages/a': { name: 'a', version: '1.0.0', dependencies: { lodash: '^4.17.21' } },
        },
      }),
    });

    const payload = await payloadOf(dir);

    expect(payload.chainsComplete).toBe(true);
    expect(entry(payload, 'a@1.0.0').direct).toBe(true);
    expect(entry(payload, 'lodash@4.17.21').direct).toBe(true);
    expect(entry(payload, 'ms@2.1.2').chains).toEqual([['debug']]);
    // The workspace's own dependencies are roots; the workspace is not a parent of them.
    expect(entry(payload, 'lodash@4.17.21')).not.toHaveProperty('chains');
  });

  it('bun: a dependency on a workspace is no gap in the graph', async () => {
    const dir = projectOf({
      'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'], dependencies: { a: 'workspace:*', debug: '^4.3.4' } }),
      'packages/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { ms: '2.1.2' } }),
      'bun.lock': JSON.stringify({
        lockfileVersion: 1,
        workspaces: {
          '': { name: 'root', dependencies: { a: 'workspace:*', debug: '^4.3.4' } },
          'packages/a': { name: 'a', version: '1.0.0', dependencies: { ms: '2.1.2' } },
        },
        packages: {
          a: ['a@workspace:packages/a'],
          debug: ['debug@4.3.4', '', { dependencies: { ms: '2.1.2' } }, 'sha512-x'],
          ms: ['ms@2.1.2', '', {}, 'sha512-y'],
        },
      }),
    });

    const payload = await payloadOf(dir);

    expect(payload.chainsComplete).toBe(true);
    expect(entry(payload, 'ms@2.1.2').direct).toBe(true);
  });

  const YARN_V1_LOCK = [
    '# yarn lockfile v1',
    '',
    '',
    'debug@^4.3.4:',
    '  version "4.3.4"',
    '  resolved "https://registry.yarnpkg.com/debug/-/debug-4.3.4.tgz#a"',
    '  dependencies:',
    '    ms "2.1.2"',
    '',
    'lodash@^4.17.21:',
    '  version "4.17.21"',
    '  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.21.tgz#b"',
    '',
    'ms@2.1.2:',
    '  version "2.1.2"',
    '  resolved "https://registry.yarnpkg.com/ms/-/ms-2.1.2.tgz#c"',
    '',
  ].join('\n');

  it('yarn v1: a dependency only a workspace declares is direct', async () => {
    const dir = projectOf({
      'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'], dependencies: { debug: '^4.3.4' } }),
      'packages/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0', devDependencies: { lodash: '^4.17.21' } }),
      // A member depending on another resolves to the workspace, which v1 leaves out of the lockfile.
      'packages/b/package.json': JSON.stringify({ name: 'b', version: '1.0.0', dependencies: { a: '1.0.0' } }),
      'packages/notes/README.md': 'not a package',
      'yarn.lock': YARN_V1_LOCK,
    });

    const payload = await payloadOf(dir);

    expect(payload.chainsComplete).toBe(true);
    expect(entry(payload, 'lodash@4.17.21').direct).toBe(true);
    expect(entry(payload, 'ms@2.1.2').chains).toEqual([['debug']]);
  });

  it('yarn v1: claims nothing about `direct` when a workspace pattern cannot be read', async () => {
    const dir = projectOf({
      'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/**'], dependencies: { debug: '^4.3.4' } }),
      'packages/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { lodash: '^4.17.21' } }),
      'yarn.lock': YARN_V1_LOCK,
    });

    const payload = await payloadOf(dir);

    expect(payload.chainsComplete).toBe(false);
    expect(payload.packages.some((p) => 'direct' in p)).toBe(false);
  });
});
