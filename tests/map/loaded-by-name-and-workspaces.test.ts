import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadedByName } from '../../src/map/loaded-by-name.js';
import { localPackagesOutside } from '../../src/map/local-packages.js';
import { buildInputMap } from '../../src/map/index.js';

const dirs: string[] = [];
function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'byname-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const specifiers = (text: string) => loadedByName(text).map((edge) => edge.specifier).sort();

describe('loadedByName', () => {
  it('reads an Express view engine', () => {
    expect(specifiers(`const app = express();\napp.set('view engine', 'ejs');`)).toEqual(['ejs']);
  });

  it('reads knex, Sequelize and TypeORM drivers only beside their library', () => {
    expect(specifiers(`import knex from 'knex';\nknex({ client: 'pg', connection })`)).toEqual(['pg']);
    expect(specifiers(`new Sequelize(url, { dialect: 'postgres' })`)).toEqual(['pg', 'pg-hstore']);
    expect(specifiers(`import { DataSource } from 'typeorm';\nnew DataSource({ type: 'mysql' })`)).toEqual(['mysql', 'mysql2']);
    expect(specifiers(`const apollo = { client: 'pg' }`)).toEqual([]);
  });

  it('ignores unknown driver names while retaining nearby recognized drivers', () => {
    expect(loadedByName([
      `knex({ client: 'constructor' });`,
      `pino({ transport: { target: 'pino-pretty' } });`,
      `new Sequelize(url, { dialect: '__proto__' });`,
      `typeorm({ type: 'postgres' });`,
    ].join('\n'))).toEqual([
      { specifier: 'pino-pretty', names: [], line: 2 },
      { specifier: 'pg', names: [], line: 4 },
    ]);
  });

  it('reads a pino transport target, not a relative one', () => {
    expect(specifiers(`pino({ transport: { target: 'pino-pretty' } })`)).toEqual(['pino-pretty']);
    expect(specifiers(`pino({ transport: { target: './log.js' } })`)).toEqual([]);
  });

  it('records the line of the load', () => {
    expect(loadedByName(`// a\n// b\napp.set("view engine", "pug")`)[0]?.line).toBe(3);
  });
});

describe('localPackagesOutside', () => {
  it('names a workspace sibling linked from node_modules', () => {
    const root = tree({
      'packages/db/package.json': '{"name":"@acme/db"}',
      'packages/db/index.js': "module.exports = require('pg')",
      'apps/web/package.json': JSON.stringify({ dependencies: { '@acme/db': 'workspace:*', express: '^4' } }),
    });
    mkdirSync(join(root, 'apps/web/node_modules/@acme'), { recursive: true });
    symlinkSync(join(root, 'packages/db'), join(root, 'apps/web/node_modules/@acme/db'));
    const web = join(root, 'apps/web');
    expect(localPackagesOutside(web, web)).toEqual(['@acme/db']);
    // Mapped from the root, the sibling is inside the walk.
    expect(localPackagesOutside(web, root)).toEqual([]);
  });

  it('treats an uninstalled workspace: dependency as outside', () => {
    const dir = tree({ 'package.json': JSON.stringify({ dependencies: { '@acme/ui': 'workspace:^' } }) });
    expect(localPackagesOutside(dir, dir)).toEqual(['@acme/ui']);
  });

  it('ignores registry dependencies and a file: path inside the app', () => {
    const dir = tree({ 'package.json': JSON.stringify({ dependencies: { express: '^4', local: 'file:./vendor/local' } }) });
    expect(localPackagesOutside(dir, dir)).toEqual([]);
  });
});

describe('the map', () => {
  it('lists a view engine as imported and keeps a workspace app incomplete', async () => {
    const root = tree({
      'packages/db/package.json': '{"name":"@acme/db"}',
      'apps/web/package.json': JSON.stringify({ dependencies: { '@acme/db': 'workspace:*', express: '^4', ejs: '^3' } }),
      'apps/web/server.js': "const express = require('express');\nconst app = express();\napp.set('view engine', 'ejs');\napp.get('/', (req, res) => res.render('index'));\n",
    });
    const { map, error }: any = await buildInputMap(join(root, 'apps/web'));
    expect(error).toBeUndefined();
    expect(map.imports.map((i: any) => i.package)).toContain('ejs');
    expect(map.coverage.importsComplete).toBe(false);
    expect(map.coverage.importCoverageGaps.localPackagesOutside).toEqual(['@acme/db']);
  });

  it('reads an installed workspace sibling and its calls, and stays complete', async () => {
    const root = tree({
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
      'packages/shared/package.json': '{"name":"@acme/shared"}',
      'packages/shared/index.js': "const _ = require('lodash');\nexports.merge = (a, b) => _.merge(a, b);\n",
      'apps/web/package.json': JSON.stringify({ dependencies: { '@acme/shared': 'workspace:*', express: '^4', lodash: '^4' } }),
      'apps/web/server.js': "const express = require('express');\nconst { merge } = require('@acme/shared');\nconst app = express();\napp.post('/m', (req, res) => res.json(merge({}, req.body)));\n",
    });
    mkdirSync(join(root, 'apps/web/node_modules/@acme'), { recursive: true });
    symlinkSync(join(root, 'packages/shared'), join(root, 'apps/web/node_modules/@acme/shared'));
    const { map }: any = await buildInputMap(join(root, 'apps/web'));
    expect(map.coverage.importsComplete).toBe(true);
    expect(map.coverage.importCoverageGaps?.localPackagesOutside).toBeUndefined();
    const lodash = map.imports.find((i: any) => i.package === 'lodash');
    expect(lodash.sites.map((s: any) => s.file)).toEqual(['../../packages/shared/index.js']);
    expect((map.apiInvocations ?? []).some((i: any) => i.package === 'lodash')).toBe(true);
  });

  it('keeps a sibling it cannot fully read as a gap', async () => {
    const root = tree({
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
      'packages/plugins/package.json': '{"name":"@acme/plugins"}',
      'packages/plugins/index.js': "module.exports = (name) => require(name);\n",
      'apps/web/package.json': JSON.stringify({ dependencies: { '@acme/plugins': 'workspace:*' } }),
      'apps/web/server.js': "require('@acme/plugins');\n",
    });
    mkdirSync(join(root, 'apps/web/node_modules/@acme'), { recursive: true });
    symlinkSync(join(root, 'packages/plugins'), join(root, 'apps/web/node_modules/@acme/plugins'));
    const { map }: any = await buildInputMap(join(root, 'apps/web'));
    expect(map.coverage.importsComplete).toBe(false);
    expect(map.coverage.importCoverageGaps.localPackagesOutside).toEqual(['@acme/plugins']);
  });
});

describe('workspace siblings it must not miss', () => {
  it('collects runtime siblings without attributing development or peer-only siblings to the app', async () => {
    const root = tree({
      'package.json': JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }),
      'apps/web/package.json': JSON.stringify({
        optionalDependencies: { runtime: 'file:../../packages/runtime' },
        devDependencies: { tooling: 'file:../../packages/tooling' },
        peerDependencies: { peer: 'file:../../packages/peer' },
      }),
      'apps/web/server.js': `require('runtime');`,
      'packages/runtime/package.json': '{"name":"runtime"}',
      'packages/runtime/index.js': `require('runtime-fixture-dependency');`,
      'packages/tooling/package.json': '{"name":"tooling"}',
      'packages/tooling/index.js': `require('tooling-fixture-dependency');`,
      'packages/peer/package.json': '{"name":"peer"}',
      'packages/peer/index.js': `require('peer-fixture-dependency');`,
    });
    const { map, error } = await buildInputMap(join(root, 'apps/web'));
    if (!map) throw new Error(error);
    const imported = map.imports?.map((entry) => entry.package);
    expect(imported).toContain('runtime-fixture-dependency');
    expect(imported).not.toContain('tooling-fixture-dependency');
    expect(imported).not.toContain('peer-fixture-dependency');
    expect(map.coverage.importsComplete).toBe(true);
  });

  it('keeps readable source evidence from a sibling with skipped build output', async () => {
    const root = tree({
      'package.json': JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }),
      'apps/web/package.json': JSON.stringify({ dependencies: { db: 'file:../../packages/db' } }),
      'apps/web/server.js': `require('db');`,
      'packages/db/package.json': '{"name":"db"}',
      'packages/db/src/index.ts': `import lodash from 'lodash'; export const search = lodash.find;`,
      'packages/db/dist/index.js': `module.exports = require('lodash').find;`,
    });
    const { map, error } = await buildInputMap(join(root, 'apps/web'));
    if (!map) throw new Error(error);
    const lodash = map.imports?.find((entry) => entry.package === 'lodash');
    expect(lodash?.sites).toEqual([expect.objectContaining({ file: '../../packages/db/src/index.ts' })]);
    expect(map.coverage.importsComplete).toBe(false);
    expect(map.coverage.importCoverageGaps?.localPackagesOutside).toEqual(['db']);
  });

  it('finds an npm workspace sibling hoisted into the root node_modules', async () => {
    const root = tree({
      '.git/HEAD': 'ref: refs/heads/main\n',
      'package.json': JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }),
      'packages/db/package.json': '{"name":"@acme/db"}',
      'packages/db/index.js': "const { Pool } = require('pg');\nmodule.exports = new Pool();\n",
      'apps/web/package.json': JSON.stringify({ dependencies: { '@acme/db': '*', express: '^4' } }),
      'apps/web/server.js': "const express = require('express');\nconst db = require('@acme/db');\nconst app = express();\napp.get('/u', async (req, res) => res.json(await db.query('select 1')));\n",
      'node_modules/express/package.json': '{"name":"express"}',
    });
    mkdirSync(join(root, 'node_modules/@acme'), { recursive: true });
    symlinkSync(join(root, 'packages/db'), join(root, 'node_modules/@acme/db'));
    const { map }: any = await buildInputMap(join(root, 'apps/web'));
    expect(map.imports.map((i: any) => i.package)).toContain('pg');
    expect(map.coverage.importsComplete).toBe(true);
  });

  it('records a sibling past the walk bound as a gap', async () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }),
      'apps/web/package.json': JSON.stringify({ dependencies: { p0: 'workspace:*', express: '^4' } }),
      'apps/web/server.js': "const express = require('express');\nrequire('p0');\nconst app = express();\napp.get('/x', (req, res) => res.send('ok'));\n",
    };
    for (let i = 0; i <= 4; i++) {
      const deps = i < 4 ? { [`p${i + 1}`]: 'workspace:*' } : { 'node-serialize': '^0.0.4' };
      files[`packages/p${i}/package.json`] = JSON.stringify({ name: `p${i}`, dependencies: deps });
      files[`packages/p${i}/index.js`] = i < 4 ? `require('p${i + 1}');\n` : "require('node-serialize');\n";
    }
    const root = tree(files);
    for (let i = 0; i <= 4; i++) {
      const from = i === 0 ? 'apps/web' : `packages/p${i - 1}`;
      mkdirSync(join(root, from, 'node_modules'), { recursive: true });
      symlinkSync(join(root, `packages/p${i}`), join(root, from, 'node_modules', `p${i}`));
    }
    const { map }: any = await buildInputMap(join(root, 'apps/web'));
    expect(map.coverage.importsComplete).toBe(false);
    expect(map.coverage.importCoverageGaps.localPackagesOutside).toEqual(['p4']);
  });

  it('requires opt-in for local packages outside the enclosing repository', async () => {
    const external = tree({
      'package.json': '{"name":"external"}',
      'index.js': "module.exports = require('external-fixture-dependency');\n",
    });
    const root = tree({
      '.git/HEAD': 'ref: refs/heads/main\n',
      'apps/web/package.json': JSON.stringify({ dependencies: { external: `file:${external}` } }),
      'apps/web/server.js': "require('external');\n",
    });
    const app = join(root, 'apps/web');
    const safe = await buildInputMap(app);
    if (!safe.map) throw new Error(safe.error);
    expect(safe.map.imports?.map((entry) => entry.package)).not.toContain('external-fixture-dependency');
    expect(safe.map.coverage.importsComplete).toBe(false);
    expect(safe.map.coverage.importCoverageGaps?.localPackagesOutside).toEqual(['external']);

    const optedIn = await buildInputMap(app, { followSymlinks: true });
    if (!optedIn.map) throw new Error(optedIn.error);
    expect(optedIn.map.imports?.map((entry) => entry.package)).toContain('external-fixture-dependency');
    expect(optedIn.map.coverage.importsComplete).toBe(true);
  });

  it('walks both local sources when the same name resolves differently across siblings', async () => {
    const root = tree({
      'package.json': JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }),
      'apps/web/package.json': JSON.stringify({ dependencies: { a: 'file:../../packages/a', b: 'file:../../packages/b' } }),
      'apps/web/server.js': "require('a'); require('b');\n",
      'packages/a/package.json': JSON.stringify({ dependencies: { shared: 'file:../one' } }),
      'packages/a/index.js': "require('shared');\n",
      'packages/b/package.json': JSON.stringify({ dependencies: { shared: 'file:../two' } }),
      'packages/b/index.js': "require('shared');\n",
      'packages/one/package.json': '{"name":"shared"}',
      'packages/one/index.js': "require('first-fixture-dependency');\n",
      'packages/two/package.json': '{"name":"shared"}',
      'packages/two/index.js': "require('second-fixture-dependency');\n",
    });
    const { map, error } = await buildInputMap(join(root, 'apps/web'));
    if (!map) throw new Error(error);
    expect(map.imports?.map((entry) => entry.package)).toEqual(expect.arrayContaining([
      'first-fixture-dependency', 'second-fixture-dependency',
    ]));
    expect(map.coverage.importsComplete).toBe(true);
  });

  it('does not walk a file: target that is no package, or a directory above the app', async () => {
    const root = tree({
      '.git/HEAD': 'ref: refs/heads/main\n',
      'private/notes.js': "require('stripe-fixture-dependency');\n",
      'vendor/app/package.json': JSON.stringify({ dependencies: { evil: 'file:../../private', up: 'file:../..' } }),
      'vendor/app/server.js': "require('evil'); require('up');\n",
    });
    const { map, error } = await buildInputMap(join(root, 'vendor/app'));
    if (!map) throw new Error(error);
    expect(map.imports?.map((entry) => entry.package)).not.toContain('stripe-fixture-dependency');
    expect(map.coverage.importCoverageGaps.localPackagesOutside).toEqual(['evil', 'up']);
    expect(map.coverage.importsComplete).toBe(false);
  });

  it('records a declared workspace source with a broken link as a gap', async () => {
    const root = tree({
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
      'apps/web/package.json': JSON.stringify({ dependencies: { unavailable: 'file:../../packages/unavailable' } }),
      'apps/web/server.js': "require('unavailable');\n",
    });
    mkdirSync(join(root, 'packages'), { recursive: true });
    symlinkSync(join(root, 'packages/missing'), join(root, 'packages/unavailable'));
    const { map, error } = await buildInputMap(join(root, 'apps/web'));
    if (!map) throw new Error(error);
    expect(map.coverage.importsComplete).toBe(false);
    expect(map.coverage.importCoverageGaps?.localPackagesOutside).toEqual(['unavailable']);
  });
});
