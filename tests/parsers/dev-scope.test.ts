import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeManifestChecksum } from '../../src/checksum.js';
import { buildWirePayload } from '../../src/normalize.js';
import { parseBunLockfile } from '../../src/parsers/bun.js';
import { scanLockfile } from '../../src/parsers/index.js';
import { parseNpmLockfile } from '../../src/parsers/npm.js';
import { parsePnpmLockfile } from '../../src/parsers/pnpm.js';
import type { PackageEntry } from '../../src/types.js';

/**
 * Dependency scope: whether the lockfile reaches a package only through devDependencies.
 *
 * The case this exists for is a build or lint tool (picomatch under a linter, esbuild under vite) that is
 * reported as a vulnerability in the app, when a production install never contains it. The direction that
 * must never happen is the opposite one: a production package reported as dev-only, which would take a real
 * finding out of the app's count. So every test of an unclear graph checks that scope is withheld.
 */

function project(files: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), 'ps-dev-scope-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
  return cwd;
}

const byName = (entries: PackageEntry[]) => Object.fromEntries(entries.map((e) => [`${e.name}@${e.version}`, e.dev]));

const PACKAGE_JSON = JSON.stringify({
  name: 'app',
  dependencies: { express: '^4.21.0' },
  devDependencies: { eslint: '^9.0.0' },
});

/** npm's own `dev` / `devOptional` flags, as `npm install` writes them in a v3 lockfile. */
const PACKAGE_LOCK_V3 = JSON.stringify({
  name: 'app',
  lockfileVersion: 3,
  packages: {
    '': { name: 'app', dependencies: { express: '^4.21.0' }, devDependencies: { eslint: '^9.0.0' } },
    'node_modules/express': { version: '4.21.0' },
    'node_modules/path-to-regexp': { version: '0.1.10' },
    'node_modules/eslint': { version: '9.0.0', dev: true },
    'node_modules/picomatch': { version: '2.3.1', dev: true },
    // Reached through dev AND through an optional production dependency: a production install can have it.
    'node_modules/fsevents': { version: '2.3.3', devOptional: true, optional: true },
    // The same name+version installed twice, once for production: not dev-only.
    'node_modules/ms': { version: '2.1.3', dev: true },
    'node_modules/express/node_modules/ms': { version: '2.1.3' },
  },
});

describe('package-lock.json', () => {
  it('reads npm’s dev flag, and keeps devOptional in production', async () => {
    const cwd = project({ 'package-lock.json': PACKAGE_LOCK_V3 });

    const scope = byName(await parseNpmLockfile(join(cwd, 'package-lock.json')));

    expect(scope['eslint@9.0.0']).toBe(true);
    expect(scope['picomatch@2.3.1']).toBe(true);
    expect(scope['express@4.21.0']).toBe(false);
    expect(scope['path-to-regexp@0.1.10']).toBe(false);
    expect(scope['fsevents@2.3.3']).toBe(false);
  });

  it('reads the dev flag from a v1 lockfile', async () => {
    const cwd = project({
      'package-lock.json': JSON.stringify({
        lockfileVersion: 1,
        dependencies: {
          lodash: { version: '4.17.21' },
          picomatch: { version: '2.3.1', dev: true },
        },
      }),
    });

    expect(byName(await parseNpmLockfile(join(cwd, 'package-lock.json')))).toEqual({
      'lodash@4.17.21': false,
      'picomatch@2.3.1': true,
    });
  });

  it('marks a package dev on the wire only when every installed copy is dev', async () => {
    const cwd = project({ 'package-lock.json': PACKAGE_LOCK_V3 });
    const { payload } = buildWirePayload({ ecosystem: 'npm', packages: await parseNpmLockfile(join(cwd, 'package-lock.json')) });

    expect(payload.devScope).toBe(true);
    const dev = payload.packages.filter((p) => p.dev === true).map((p) => p.name);
    expect(dev).toEqual(['eslint', 'picomatch']);
    // `ms` has a dev-only copy and a production copy, so it stays in production.
    expect(payload.packages.find((p) => p.name === 'ms')).toEqual({ name: 'ms', version: '2.1.3' });
  });

  it('reports scope through a full scan of the project', async () => {
    const cwd = project({ 'package.json': PACKAGE_JSON, 'package-lock.json': PACKAGE_LOCK_V3 });

    const { payload } = buildWirePayload(await scanLockfile(cwd));

    expect(payload.devScope).toBe(true);
    expect(payload.packages.find((p) => p.name === 'picomatch')?.dev).toBe(true);
    expect(payload.packages.find((p) => p.name === 'express')?.dev).toBeUndefined();
  });
});

describe('the build fingerprint', () => {
  it('does not change with dependency scope', async () => {
    const cwd = project({ 'package-lock.json': PACKAGE_LOCK_V3 });
    const packages = await parseNpmLockfile(join(cwd, 'package-lock.json'));
    const withScope = buildWirePayload({ ecosystem: 'npm', packages }).payload;
    const withoutScope = buildWirePayload({
      ecosystem: 'npm',
      packages: packages.map(({ dev: _dev, ...rest }) => rest),
    }).payload;

    expect(withScope.packages.some((p) => p.dev === true)).toBe(true);
    expect(withoutScope.devScope).toBe(false);
    expect(computeManifestChecksum(withScope.packages)).toBe(computeManifestChecksum(withoutScope.packages));
  });
});

describe('pnpm-lock.yaml', () => {
  it('reads v6 dev flags', async () => {
    const cwd = project({
      'pnpm-lock.yaml': `lockfileVersion: '6.0'

dependencies:
  express:
    specifier: ^4.21.0
    version: 4.21.0

devDependencies:
  eslint:
    specifier: ^9.0.0
    version: 9.0.0

packages:

  /express@4.21.0:
    resolution: {integrity: sha512-a}
    dev: false

  /eslint@9.0.0:
    resolution: {integrity: sha512-b}
    dev: true

  /picomatch@2.3.1:
    resolution: {integrity: sha512-c}
    dev: true
`,
    });

    expect(byName(await parsePnpmLockfile(join(cwd, 'pnpm-lock.yaml')))).toEqual({
      'express@4.21.0': false,
      'eslint@9.0.0': true,
      'picomatch@2.3.1': true,
    });
  });

  it('reads a missing flag in v5-v8 as a package both scopes reach, so production', async () => {
    const cwd = project({
      'pnpm-lock.yaml': `lockfileVersion: '6.0'

packages:

  /express@4.21.0:
    resolution: {integrity: sha512-a}
    dev: false

  /eslint@9.0.0:
    resolution: {integrity: sha512-b}
    dev: true

  /picomatch@2.3.1:
    resolution: {integrity: sha512-c}
`,
    });

    const entries = await parsePnpmLockfile(join(cwd, 'pnpm-lock.yaml'));
    expect(byName(entries)).toEqual({ 'express@4.21.0': false, 'eslint@9.0.0': true, 'picomatch@2.3.1': false });
    expect(buildWirePayload({ ecosystem: 'npm', packages: entries }).payload.devScope).toBe(true);
  });

  it('withholds scope when the lockfile version is missing', async () => {
    const cwd = project({
      'pnpm-lock.yaml': `packages:

  /eslint@9.0.0:
    resolution: {integrity: sha512-b}
    dev: true
`,
    });

    const entries = await parsePnpmLockfile(join(cwd, 'pnpm-lock.yaml'));
    expect(entries.every((e) => e.dev === undefined)).toBe(true);
    expect(buildWirePayload({ ecosystem: 'npm', packages: entries }).payload.devScope).toBe(false);
  });

  it('withholds scope for v9, which no longer writes the flag', async () => {
    const cwd = project({
      'pnpm-lock.yaml': `lockfileVersion: '9.0'

importers:
  .:
    devDependencies:
      eslint:
        specifier: ^9.0.0
        version: 9.0.0

packages:

  eslint@9.0.0:
    resolution: {integrity: sha512-b}

snapshots:

  eslint@9.0.0: {}
`,
    });

    const entries = await parsePnpmLockfile(join(cwd, 'pnpm-lock.yaml'));
    expect(entries.map((e) => e.dev)).toEqual([undefined]);
  });
});

/** A bun.lock: a production server, a dev build tool, and a package both of them use. */
const BUN_LOCK = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "app",
      "dependencies": {
        "express": "^4.21.0",
      },
      "devDependencies": {
        "vite": "^6.0.0",
      },
    },
  },
  "packages": {
    "express": ["express@4.21.0", "", { "dependencies": { "debug": "2.6.9", "path-to-regexp": "0.1.10" } }, "sha512-a"],
    "path-to-regexp": ["path-to-regexp@0.1.10", "", {}, "sha512-b"],
    "debug": ["debug@4.4.0", "", { "dependencies": { "ms": "^2.1.3" } }, "sha512-c"],
    "express/debug": ["debug@2.6.9", "", { "dependencies": { "ms": "2.0.0" } }, "sha512-d"],
    "express/debug/ms": ["ms@2.0.0", "", {}, "sha512-e"],
    "ms": ["ms@2.1.3", "", {}, "sha512-f"],
    "vite": ["vite@6.0.0", "", { "dependencies": { "debug": "^4.4.0", "esbuild": "^0.24.0", "path-to-regexp": "0.1.10" } }, "sha512-g"],
    "esbuild": ["esbuild@0.24.0", "", { "optionalDependencies": { "@esbuild/darwin-arm64": "0.24.0" } }, "sha512-h"],
    "@esbuild/darwin-arm64": ["@esbuild/darwin-arm64@0.24.0", "", {}, "sha512-i"],
  }
}
`;

describe('bun.lock', () => {
  it('walks the graph from production and development roots', async () => {
    const cwd = project({ 'bun.lock': BUN_LOCK });

    expect(byName(await parseBunLockfile(join(cwd, 'bun.lock')))).toEqual({
      'express@4.21.0': false,
      // Shared by express and vite: production.
      'path-to-regexp@0.1.10': false,
      // express's own nested copy, resolved nearest first.
      'debug@2.6.9': false,
      'ms@2.0.0': false,
      // The top-level copies only vite reaches.
      'debug@4.4.0': true,
      'ms@2.1.3': true,
      'vite@6.0.0': true,
      'esbuild@0.24.0': true,
      '@esbuild/darwin-arm64@0.24.0': true,
    });
  });

  it('reads the dependencies of git, github and tarball entries, which sit one place earlier', async () => {
    const lock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "app",
      "dependencies": { "mylib": "github:org/mylib", "tarlib": "https://example.test/tarlib.tgz" },
      "devDependencies": { "devtool": "1.0.0" },
    },
  },
  "packages": {
    "mylib": ["mylib@github:org/mylib#abc", { "dependencies": { "lodash": "4.17.20" } }, "org-mylib-abc"],
    "tarlib": ["tarlib@https://example.test/tarlib.tgz", { "dependencies": { "ms": "2.1.3" } }],
    "devtool": ["devtool@1.0.0", "", { "dependencies": { "lodash": "4.17.20", "ms": "2.1.3" } }, "sha512-a"],
    "lodash": ["lodash@4.17.20", "", {}, "sha512-b"],
    "ms": ["ms@2.1.3", "", {}, "sha512-c"],
  }
}
`;
    const cwd = project({ 'bun.lock': lock });

    expect(byName(await parseBunLockfile(join(cwd, 'bun.lock')))).toEqual({
      // The github and tarball packages themselves are not reported (no registry version to look up).
      'devtool@1.0.0': true,
      // Reached by the github and tarball packages too: production.
      'lodash@4.17.20': false,
      'ms@2.1.3': false,
    });
  });

  it('withholds scope when a production package has an entry shape it does not know', async () => {
    const cwd = project({ 'bun.lock': BUN_LOCK.replace('"path-to-regexp": ["path-to-regexp@0.1.10", "", {}, "sha512-b"]', '"path-to-regexp": ["path-to-regexp@0.1.10"]') });

    const entries = await parseBunLockfile(join(cwd, 'bun.lock'));
    expect(entries.every((e) => e.dev === undefined)).toBe(true);
  });

  it('withholds scope when a production dependency cannot be resolved', async () => {
    // express names a dependency the file does not contain. Whatever it was, the walk cannot tell what it
    // reaches, so nothing may be called dev-only on its strength.
    const cwd = project({ 'bun.lock': BUN_LOCK.replace('"path-to-regexp": "0.1.10" } }, "sha512-a"', '"path-to-regexp": "0.1.10", "missing": "1.0.0" } }, "sha512-a"') });

    const entries = await parseBunLockfile(join(cwd, 'bun.lock'));
    expect(entries.every((e) => e.dev === undefined)).toBe(true);
  });

  it('resolves a workspace package’s dependencies from its own workspace block', async () => {
    const lock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root", "dependencies": { "api": "workspace:*" }, "devDependencies": { "eslint": "^9.0.0" } },
    "packages/api": { "name": "api", "dependencies": { "pg": "^8.0.0" } },
  },
  "packages": {
    "api": ["api@workspace:packages/api"],
    "pg": ["pg@8.13.0", "", {}, "sha512-a"],
    "eslint": ["eslint@9.0.0", "", {}, "sha512-b"],
  }
}
`;
    const cwd = project({ 'bun.lock': lock });

    expect(byName(await parseBunLockfile(join(cwd, 'bun.lock')))).toEqual({
      'pg@8.13.0': false,
      'eslint@9.0.0': true,
    });
  });
});

describe('bun.lock walk, against crafted lockfiles', () => {
  it('walks a 20,000-package graph in linear time', async () => {
    // `queue.shift()` made this quadratic: 20 s for this graph before the walk read its queue by index.
    const count = 20_000;
    const packages: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) {
      const dependencies: Record<string, string> = {};
      for (let j = 1; j <= 10; j++) dependencies[`p${(i * 7 + j * 131) % count}`] = '1.0.0';
      packages[`p${i}`] = [`p${i}@1.0.0`, '', { dependencies }, 'sha512-x'];
    }
    const roots: Record<string, string> = {};
    for (let i = 0; i < count; i += 10) roots[`p${i}`] = '1.0.0';
    const cwd = project({ 'bun.lock': JSON.stringify({ lockfileVersion: 1, workspaces: { '': { name: 'app', dependencies: roots } }, packages }) });

    const started = performance.now();
    const entries = await parseBunLockfile(join(cwd, 'bun.lock'));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(entries).toHaveLength(count);
  });

  it('withholds scope for a workspace descriptor naming an Object.prototype key', async () => {
    // `byPath['constructor']` used to find Object.prototype.constructor and read it as a workspace with no
    // dependencies, so `pg` (a production dependency of the real workspace) came out dev-only.
    const lock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root", "dependencies": { "api": "workspace:*" }, "devDependencies": { "pg": "^8.0.0" } },
    "packages/api": { "name": "api", "dependencies": { "pg": "^8.0.0" } },
  },
  "packages": {
    "api": ["api@workspace:constructor"],
    "pg": ["pg@8.13.0", "", {}, "sha512-a"],
  }
}
`;
    const cwd = project({ 'bun.lock': lock });
    const entries = await parseBunLockfile(join(cwd, 'bun.lock'));
    expect(entries.every((e) => e.dev === undefined)).toBe(true);
  });
});
