import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startRunsDevTooling } from '../../src/parsers/run-commands.js';

const dirs: string[] = [];
function app(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'run-commands-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
const pkg = (value: object) => JSON.stringify(value);
const vite = { dependencies: { react: '^18' }, devDependencies: { vite: '^5', tsx: '^4' } };

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('startRunsDevTooling', () => {
  it('is null without a package.json', () => {
    expect(startRunsDevTooling(app({}))).toBeNull();
  });

  it('is false for a static app with no run command', () => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ ...vite, scripts: { dev: 'vite', build: 'vite build' } }) }))).toBe(false);
  });

  it('is false when start runs node', () => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ ...vite, scripts: { start: 'NODE_ENV=production node server.js' } }) }))).toBe(false);
  });

  it('catches vite preview as the start command', () => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ ...vite, scripts: { start: 'vite preview --host' } }) }))).toBe(true);
  });

  it('follows npm run into another script', () => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ ...vite, scripts: { start: 'npm run build && npm run serve', build: 'vite build', serve: 'npx tsx server.ts' } }) }))).toBe(true);
  });

  it('reads a Replit run command', () => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ ...vite, scripts: { dev: 'vite' } }), '.replit': 'run = "npm run dev"\n' }))).toBe(true);
  });

  it('reads a Procfile web process', () => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ ...vite, scripts: { dev: 'vite' } }), Procfile: 'web: pnpm dev\n' }))).toBe(true);
  });

  it('resolves a binary whose name differs from its package', () => {
    const dir = app({
      'package.json': pkg({ devDependencies: { '@acme/serve-kit': '^1' }, scripts: { start: 'acme-serve dist' } }),
      'node_modules/@acme/serve-kit/package.json': pkg({ name: '@acme/serve-kit', bin: { 'acme-serve': 'cli.js' } }),
    });
    expect(startRunsDevTooling(dir)).toBe(true);
  });

  it('ignores a binary that is also a production dependency', () => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ dependencies: { vite: '^5' }, devDependencies: { vite: '^5' }, scripts: { start: 'vite preview' } }) }))).toBe(false);
  });
});

describe('scanLockfile with a dev server as the live server', () => {
  const lock = (start: string) => app({
    'package.json': pkg({ name: 'x', version: '1.0.0', dependencies: { ms: '2.1.3' }, devDependencies: { vite: '5.0.0' }, scripts: { start } }),
    'package-lock.json': pkg({
      name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: {
        '': { name: 'x', version: '1.0.0', dependencies: { ms: '2.1.3' }, devDependencies: { vite: '5.0.0' } },
        'node_modules/ms': { version: '2.1.3' },
        'node_modules/vite': { version: '5.0.0', dev: true },
      },
    }),
  });

  it('keeps dev scope when start runs node', async () => {
    const { scanLockfile } = await import('../../src/parsers/index.js');
    const manifest = await scanLockfile(lock('node server.js'));
    expect(manifest.packages.find((p) => p.name === 'vite')?.dev).toBe(true);
  });

  it('withholds dev scope when start runs vite preview', async () => {
    const { scanLockfile } = await import('../../src/parsers/index.js');
    const manifest = await scanLockfile(lock('vite preview --port 3000'));
    expect(manifest.packages.every((p) => p.dev === undefined)).toBe(true);
    const { buildWirePayload } = await import('../../src/normalize.js');
    expect(buildWirePayload(manifest).payload.devScope).toBe(false);
  });
});

describe('startRunsDevTooling fails closed', () => {
  const base = { dependencies: { express: '^4', next: '^14', serve: '^14', 'cross-env': '^7' }, devDependencies: { vite: '^5', tsx: '^4', 'ts-node': '^10', 'dotenv-cli': '^7' } };
  const start = (cmd: string, scripts: Record<string, string> = {}) =>
    startRunsDevTooling(app({ 'package.json': pkg({ ...base, scripts: { ...scripts, start: cmd } }) }));

  it.each([
    'sh -c "vite preview"',
    'node --import tsx server.ts',
    "NODE_OPTIONS='--import tsx' node server.ts",
    "env NODE_OPTIONS='--import tsx' node server.ts",
    'export NODE_OPTIONS=--require=ts-node/register; node server.ts',
    'node --require ./node_modules/ts-node/register server.ts',
    'node --require=/app/node_modules/ts-node/register server.ts',
    'node --env-file=.env server.js',
    'npm --prefix ./worker run build',
    'npx --package=vite node server.js',
    'node node_modules/sibling/node_modules/unknown-tool/bin.js',
    'node --loader=tsx server.ts',
    'node -r ts-node/register server.ts',
    'node node_modules/vite/bin/vite.js preview',
    'bun x vite',
    'bun run vite',
    'yarn vite',
    'pnpm vite',
    'npm exec vite',
    'npm --prefix . run dev',
    'dotenv -e .env -- node server.js',
    'some-unknown-launcher',
    'npm run missing',
  ])('withholds for %s', (cmd) => {
    expect(start(cmd, { dev: 'vite' })).toBe(true);
  });

  it.each([
    'node server.js',
    'NODE_ENV=production node dist/index.js',
    'node --enable-source-maps --max-old-space-size=512 server.js',
    'npx --yes node server.js',
    'next start -p 3000',
    'serve -s dist',
    'npm run build && node server.js',
    'cross-env NODE_ENV=production node server.js',
    'bun server.ts',
  ])('keeps scope for %s', (cmd) => {
    expect(start(cmd, { build: 'echo built' })).toBe(false);
  });

  it('includes npm lifecycle hooks for the configured start and nested scripts', () => {
    expect(start('node server.js', { prestart: 'tsx prepare.ts' })).toBe(true);
    expect(start('npm run serve', { serve: 'node server.js', postserve: 'tsx after.ts' })).toBe(true);
    expect(start('npm run serve', { serve: 'node server.js', preserver: 'tsx other.ts' })).toBe(false);
  });

  it('reads a multi-line .replit argv with sh -c', () => {
    const dir = app({
      'package.json': pkg({ ...base, scripts: { dev: 'vite' } }),
      '.replit': 'run = [\n  "sh",\n  "-c",\n  "npm run dev"\n]\n',
    });
    expect(startRunsDevTooling(dir)).toBe(true);
  });

  it('withholds for a .replit run it cannot read', () => {
    const dir = app({ 'package.json': pkg({ ...base }), '.replit': 'run = something.odd\n' });
    expect(startRunsDevTooling(dir)).toBe(true);
  });
});

describe('a stale lockfile', () => {
  it('withholds stale scope for descendants of a newly promoted dev dependency', async () => {
    const dir = app({
      'package.json': pkg({ name: 'x', version: '1.0.0', dependencies: { ms: '2.1.3', vite: '5.0.0' } }),
      'package-lock.json': pkg({
        name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true,
        packages: {
          '': { name: 'x', version: '1.0.0', dependencies: { ms: '2.1.3', vite: '5.0.0' } },
          'node_modules/ms': { version: '2.1.3' },
          'node_modules/vite': { version: '5.0.0', dev: true, dependencies: { esbuild: '0.21.0' } },
          'node_modules/esbuild': { version: '0.21.0', dev: true },
        },
      }),
    });
    const { scanLockfile } = await import('../../src/parsers/index.js');
    const manifest = await scanLockfile(dir);
    expect(manifest.packages.find((p) => p.name === 'esbuild')).toBeDefined();
    expect(manifest.packages.every((p) => p.dev === undefined)).toBe(true);
  });
});

describe('run commands declared by hosting', () => {
  const base = { dependencies: { express: '^4' }, devDependencies: { vite: '^5' }, scripts: { dev: 'vite' } };
  const withFile = (name: string, body: string) => startRunsDevTooling(app({ 'package.json': pkg(base), [name]: body }));

  it.each([
    ['Dockerfile', 'FROM node:20\nCMD ["npm", "run", "dev"]\n'],
    ['Dockerfile', 'FROM node:20\nCMD npm run dev\n'],
    ['Dockerfile', 'FROM node:20\nENV NODE_OPTIONS=--import=tsx\nCMD ["node", "server.js"]\n'],
    ['Containerfile', 'FROM node:20\nENTRYPOINT ["npx", "vite", "--host"]\n'],
    ['railway.json', JSON.stringify({ deploy: { startCommand: 'npm run dev' } })],
    ['railway.toml', '[deploy]\nstartCommand = "npm run dev"\n'],
    ['nixpacks.toml', '[start]\ncmd = "vite preview"\n'],
    ['render.yaml', 'services:\n  - type: web\n    startCommand: npm run dev\n'],
    ['fly.toml', '[processes]\napp = "npm run dev"\n'],
    ['Dockerfile', 'FROM node:20\nCMD [not json\n'],
  ])('withholds for %s %#', (name, body) => {
    expect(withFile(name, body)).toBe(true);
  });

  it.each([
    ['Dockerfile', 'FROM node:20\nRUN npm ci --omit=dev\nCMD ["node", "server.js"]\n'],
    ['railway.json', JSON.stringify({ deploy: { startCommand: 'node server.js' } })],
    ['render.yaml', 'services:\n  - type: web\n    startCommand: node server.js\n'],
  ])('keeps scope for %s %#', (name, body) => {
    expect(withFile(name, body)).toBe(false);
  });
});

describe('a workspace member with no lockfile of its own', () => {
  it('reads the workspace root lockfile, without claiming scope', async () => {
    const root = app({
      'package.json': pkg({ name: 'mono', private: true, workspaces: ['apps/*'] }),
      'package-lock.json': pkg({
        name: 'mono', lockfileVersion: 3, requires: true,
        packages: {
          '': { name: 'mono', workspaces: ['apps/*'] },
          'apps/web': { name: 'web', dependencies: { ms: '2.1.3' }, devDependencies: { vite: '5.0.0' } },
          'node_modules/web': { resolved: 'apps/web', link: true },
          'node_modules/ms': { version: '2.1.3' },
          'node_modules/vite': { version: '5.0.0', dev: true, dependencies: { esbuild: '0.21.0' } },
          'node_modules/esbuild': { version: '0.21.0', dev: true },
        },
      }),
      'apps/web/package.json': pkg({ name: 'web', dependencies: { ms: '2.1.3' }, devDependencies: { vite: '5.0.0' } }),
    });
    const { scanLockfile } = await import('../../src/parsers/index.js');
    const manifest = await scanLockfile(join(root, 'apps/web'));

    expect(manifest.packages.map((p) => p.name)).toEqual(expect.arrayContaining(['ms', 'vite']));
    expect(manifest.packages.every((p) => p.dev === undefined)).toBe(true);
    expect(manifest.warnings?.join(' ')).toContain('workspace');
  });

  it('still fails outside any workspace', async () => {
    const dir = app({ 'package.json': pkg({ name: 'solo' }) });
    const { scanLockfile } = await import('../../src/parsers/index.js');
    await expect(scanLockfile(dir)).rejects.toMatchObject({ code: 'LOCKFILE_NOT_FOUND' });
  });

  describe('hosting config syntax it cannot misread as safe', () => {
    const base = { 'package.json': pkg({ ...vite, scripts: { start: 'node server.js' } }) };
    const unsafe: Array<[string, Record<string, string>]> = [
      ['a TOML multi-line string', { 'railway.toml': '[deploy]\nstartCommand = """npm run dev"""\n' }],
      ['a TOML literal multi-line string', { 'nixpacks.toml': "[start]\ncmd = '''vite preview'''\n" }],
      ['a YAML single-quoted value with an escaped quote', { 'render.yaml': "services:\n  - type: web\n    startCommand: 'node server.js & echo ''up'' & npx vite preview'\n" }],
      ['a Fly process group of any name', { 'fly.toml': 'app = "my-app"\n[processes]\nserver = "npm run dev"\n' }],
      ['a quoted Fly process key', { 'fly.toml': 'app = "my-app"\n[processes]\n"web" = "npm run dev"\n' }],
      ['a dotted TOML key', { 'railway.toml': 'deploy.startCommand = "npm run dev"\n' }],
      ['a TOML inline table', { 'railway.toml': 'deploy = { startCommand = "npm run dev" }\n' }],
      ['a render key opening a list item', { 'render.yaml': 'services:\n  - startCommand: npm run dev\n' }],
      ['a render flow map', { 'render.yaml': 'services:\n  - {type: web, startCommand: npm run dev}\n' }],
      ['a render Docker command', { 'render.yml': 'services:\n  - type: web\n    dockerCommand: npm run dev\n' }],
      ['railway.json with a comment', { 'railway.json': '{ // prod\n "deploy": {"startCommand":"node server.js"} }' }],
      ['a railway.json environment override', { 'railway.json': pkg({ deploy: { startCommand: 'node server.js' }, environments: { production: { deploy: { startCommand: 'npm run dev' } } } }) }],
      ['a Dockerfile continuation across a blank line', { Dockerfile: 'FROM node:20\nCMD npm run migrate && \\\n\n    npm run dev\n' }],
      ['a Dockerfile escape directive', { Dockerfile: '# escape=`\nFROM node:20\nCMD node server.js `\n  & npx vite preview\n' }],
      ['Dockerfile.prod', { 'Dockerfile.prod': 'FROM node:20\nCMD ["npm","run","dev"]\n' }],
      ['docker/Dockerfile', { 'docker/Dockerfile': 'FROM node:20\nCMD npx vite preview\n' }],
      ['a compose command override', { 'docker-compose.yml': 'services:\n  web:\n    build: .\n    command: npm run dev\n' }],
      ['nixpacks.json', { 'nixpacks.json': pkg({ start: { cmd: 'npm run dev' } }) }],
      ['a Procfile worker', { Procfile: 'web: node server.js\nworker: tsx worker.ts\n' }],
    ];
    for (const [label, files] of unsafe) {
      it(`fails closed on ${label}`, () => {
        expect(startRunsDevTooling(app({ ...base, ...files }))).toBe(true);
      });
    }

    it('still reads plain production configs as safe, Fly included', () => {
      expect(startRunsDevTooling(app({
        ...base,
        'fly.toml': 'app = "my-app"\nprimary_region = "ams"\n[processes]\nweb = "node server.js"\n',
        'railway.toml': '[deploy]\nstartCommand = "node server.js"\n',
        'render.yaml': "services:\n  - type: web\n    startCommand: 'node server.js'\n",
        Dockerfile: 'FROM node:20\nCMD node \\\n  server.js\n',
      }))).toBe(false);
    });
  });
});
