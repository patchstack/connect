import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
    expect(startRunsDevTooling(app({ 'package.json': pkg({ dependencies: { serve: '^14' }, devDependencies: { serve: '^14' }, scripts: { start: 'serve -s dist' } }) }))).toBe(false);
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

describe('review findings: production-loaded dev tooling is never called dev-only', () => {
  const lockedApp = (packageJson: string, extra: Record<string, string> = {}) => app({
    'package.json': packageJson,
    'package-lock.json': pkg({
      name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: {
        '': { name: 'x', version: '1.0.0', dependencies: { ms: '2.1.3' }, devDependencies: { vite: '5.0.0' } },
        'node_modules/ms': { version: '2.1.3' },
        'node_modules/vite': { version: '5.0.0', dev: true },
      },
    }),
    ...extra,
  });

  it('withholds scope when package.json cannot be parsed', async () => {
    // A byte-order mark, as some Windows editors write it: JSON.parse refuses it, so start is unread.
    const dir = lockedApp(`﻿${pkg({ name: 'x', version: '1.0.0', dependencies: { ms: '2.1.3' }, devDependencies: { vite: '5.0.0' }, scripts: { start: 'vite preview' } })}`);
    const { scanLockfile } = await import('../../src/parsers/index.js');
    const manifest = await scanLockfile(dir);
    expect(manifest.packages.every((p) => p.dev === undefined)).toBe(true);
  });

  it('withholds scope when no lockfile matches package.json', async () => {
    // `express` was added to dependencies after the lockfile was written: what it pulls in is unrecorded,
    // and may be a package the stale lockfile calls dev-only.
    const dir = lockedApp(pkg({ name: 'x', version: '1.0.0', dependencies: { ms: '2.1.3', express: '^4' }, devDependencies: { vite: '5.0.0' } }));
    const { scanLockfile } = await import('../../src/parsers/index.js');
    const manifest = await scanLockfile(dir);
    expect(manifest.warnings?.join(' ')).toContain('No package list matches package.json');
    expect(manifest.packages.every((p) => p.dev === undefined)).toBe(true);
  });

  const prod = { dependencies: { next: '^14', vite: '^5', concurrently: '^8', nodemon: '^3', 'npm-run-all': '^4', pm2: '^5', express: '^4' }, devDependencies: { typescript: '^5', 'ts-node': '^10', '@vitejs/plugin-react': '^4' } };
  const start = (cmd: string, scripts: Record<string, string> = {}) =>
    startRunsDevTooling(app({ 'package.json': pkg({ ...prod, scripts: { ...scripts, start: cmd } }) }));

  it.each([
    'next dev',
    'npx next dev -p 3000',
    'pnpm next dev',
    'node node_modules/next/dist/bin/next dev',
    'vite preview',
    'vite',
    'concurrently "node server.js" "vite"',
    'run-p serve watch',
    'nodemon server.ts',
    'pm2-runtime ecosystem.config.js',
    'node $NODE_FLAGS server.js',
    'npm run serve -w apps/web',
    'npm start --workspace=apps/web',
    'cd apps/web && npm run serve',
  ])('withholds for %s, whichever group installs the binary', (cmd) => {
    expect(start(cmd, { serve: 'node server.js', watch: 'echo' })).toBe(true);
  });

  it.each([
    'next start',
    'npx next start -p 3000',
    'vite build && node server.js',
    'npm run serve -- --port 3000',
    'cd dist && node server.js',
  ])('still keeps scope for %s', (cmd) => {
    expect(start(cmd, { serve: 'node server.js' })).toBe(false);
  });

  it.each([
    ['docker-compose.yml', 'services:\n  web:\n    build: .\n    environment:\n      NODE_OPTIONS: --import tsx\n'],
    ['fly.toml', 'app = "x"\n[env]\nNODE_OPTIONS = "--require ts-node/register"\n'],
    ['render.yaml', 'services:\n  - type: web\n    startCommand: node server.js\n    envVars:\n      - key: NODE_OPTIONS\n        value: --import tsx\n'],
    ['.replit', 'run = "node server.js"\n[env]\nNODE_OPTIONS = "--import tsx"\n'],
    ['.npmrc', 'node-options=--import tsx\n'],
  ])('withholds when %s sets node options for the live process', (name, body) => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ ...prod, scripts: { start: 'npm run serve', serve: 'node server.js' } }), [name]: body }))).toBe(true);
  });
});

describe('start-command evidence added with the incomplete-evidence change', () => {
  const base = { dependencies: { express: '^4', 'dotenv': '^16' }, devDependencies: { tsx: '^4', 'cross-env': '^7' } };
  const scripts = (value: Record<string, string>) => startRunsDevTooling(app({ 'package.json': pkg({ ...base, scripts: value }) }));

  it.each([
    'node $(cat .entry)',
    'node `cat .entry`',
    'env -i node server.js',
    'cross-env NODE_ENV=production node server.js',
    'node --import undeclared-loader server.js',
    'node --inspect server.js',
  ])('withholds for %s', (cmd) => {
    expect(scripts({ start: cmd })).toBe(true);
  });

  it.each([
    'env -- node server.js',
    'node --import dotenv/config server.js',
    'node --import node:module server.js',
  ])('keeps scope for %s', (cmd) => {
    expect(scripts({ start: cmd })).toBe(false);
  });

  it('withholds for a prestart hook with no start script, and for an empty start', () => {
    expect(scripts({ prestart: 'echo' })).toBe(true);
    expect(scripts({ start: '  ' })).toBe(true);
  });
});

describe('review findings: crafted repositories cannot slow, crash or fool the run-command reader', () => {
  const serveDeps = { dependencies: { '@remix-run/serve': '^2' }, devDependencies: { serve: '^14' }, scripts: { start: 'serve -s build' } };

  it('keeps a dev binary dev when a production scoped package shares its unscoped name', () => {
    // `@remix-run/serve` used to overwrite `serve` as the owner of the `serve` binary.
    expect(startRunsDevTooling(app({ 'package.json': pkg(serveDeps) }))).toBe(true);
    expect(startRunsDevTooling(app({
      'package.json': pkg(serveDeps),
      'node_modules/serve/package.json': pkg({ name: 'serve', bin: { serve: 'build/main.js' } }),
      'node_modules/@remix-run/serve/package.json': pkg({ name: '@remix-run/serve', bin: { 'remix-serve': 'dist/cli.js' } }),
    }))).toBe(true);
  });

  it('still reads an installed production binary as production', () => {
    expect(startRunsDevTooling(app({
      'package.json': pkg({ ...serveDeps, scripts: { start: 'remix-serve build' } }),
      'node_modules/serve/package.json': pkg({ name: 'serve', bin: { serve: 'build/main.js' } }),
      'node_modules/@remix-run/serve/package.json': pkg({ name: '@remix-run/serve', bin: { 'remix-serve': 'dist/cli.js' } }),
    }))).toBe(false);
  });

  it('withholds when a dev package’s installed manifest cannot be read', () => {
    expect(startRunsDevTooling(app({
      'package.json': pkg({ dependencies: { express: '^4' }, devDependencies: { tsx: '^4' }, scripts: { start: 'express-cli' } }),
      'node_modules/express/package.json': pkg({ name: 'express', bin: { 'express-cli': 'cli.js' } }),
      'node_modules/tsx/package.json': '{ not json',
    }))).toBe(true);
  });

  it('reads each script once however often it is called', () => {
    // Five levels each calling the next 30 times was 30^5 reads: 21 s.
    const scripts: Record<string, string> = { start: Array(30).fill('npm run s1').join(' && ') };
    for (let i = 1; i < 5; i++) scripts[`s${i}`] = Array(30).fill(`npm run s${i + 1}`).join(' && ');
    scripts.s5 = 'node server.js';
    const started = performance.now();
    expect(startRunsDevTooling(app({ 'package.json': pkg({ dependencies: {}, scripts }) }))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('withholds for a script that calls itself', () => {
    expect(startRunsDevTooling(app({ 'package.json': pkg({ dependencies: {}, scripts: { start: 'npm run a', a: 'node a.js && npm run b', b: 'npm run a' } }) }))).toBe(true);
  });

  describe('80 KB inputs built to make a regex backtrack', () => {
    const n = 80_000;
    it.each([
      ['.replit blank lines', { '.replit': '\n'.repeat(n) }],
      ['.replit unclosed arrays', { '.replit': 'run = [\n'.repeat(n / 8) }],
      ['.npmrc blank lines', { '.npmrc': '\n'.repeat(n) }],
      ['an unclosed TOML header', { 'railway.toml': `[a${' '.repeat(n)}` }],
      ['a TOML value with a long gap', { 'railway.toml': `startCommand = a${' '.repeat(n)}b` }],
      ['a YAML value with a long gap', { 'compose.yml': `command: a${' '.repeat(n)}b` }],
      ['a Dockerfile ENV with a long gap', { Dockerfile: `ENV${' '.repeat(n)}x` }],
      ['a Dockerfile CMD ending in a carriage return', { Dockerfile: `CMD${' '.repeat(n)}\r` }],
    ])('reads %s in well under a second', (_label, files) => {
      const started = performance.now();
      startRunsDevTooling(app({ 'package.json': pkg({ dependencies: {} }), ...files }));
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it('reads the same values from ordinary configs as before', () => {
      const base = { 'package.json': pkg({ ...vite, scripts: { start: 'node server.js' } }) };
      expect(startRunsDevTooling(app({ ...base, '.replit': 'run = [\n  "sh", "-c",\n  "node server.js"\n]\n' }))).toBe(false);
      expect(startRunsDevTooling(app({ ...base, '.replit': '\n  run = "npm run start"\n[deployment]\nrun = ["sh", "-c", "npx vite preview"]\n' }))).toBe(true);
      expect(startRunsDevTooling(app({ ...base, '.npmrc': '\n  node_options=--import tsx\n' }))).toBe(true);
      expect(startRunsDevTooling(app({ ...base, 'railway.toml': '[ deploy ]  # the service\nstartCommand = node server.js   # plain\n' }))).toBe(false);
      expect(startRunsDevTooling(app({ ...base, 'railway.toml': '[[ "deploy" ]]\nstartCommand = vite#x # c\n' }))).toBe(true);
      expect(startRunsDevTooling(app({ ...base, 'railway.toml': '[deploy]\nstartCommand = node server.js # && vite\n' }))).toBe(false);
      expect(startRunsDevTooling(app({ ...base, Dockerfile: 'FROM node:20\nENV  PORT=3000   NODE_OPTIONS=--import=tsx\nCMD node server.js\n' }))).toBe(true);
    });
  });

  describe('files that are not ordinary files', () => {
    it('fails closed, without hanging, on a Procfile linked to /dev/zero', () => {
      if (process.platform === 'win32') return;
      const dir = app({ 'package.json': pkg({ dependencies: {} }) });
      symlinkSync('/dev/zero', join(dir, 'Procfile'));
      expect(startRunsDevTooling(dir)).toBe(true);
    });

    it('fails closed on a FIFO .replit instead of blocking on it', () => {
      if (process.platform === 'win32') return;
      const dir = app({ 'package.json': pkg({ dependencies: {} }) });
      execFileSync('mkfifo', [join(dir, '.replit')]);
      expect(startRunsDevTooling(dir)).toBe(true);
    });

    it('fails closed on an oversized config and on a directory where a config belongs', () => {
      expect(startRunsDevTooling(app({ 'package.json': pkg({ dependencies: {} }), 'railway.json': ' '.repeat(1024 * 1024 + 1) }))).toBe(true);
      const dir = app({ 'package.json': pkg({ dependencies: {} }) });
      mkdirSync(join(dir, 'fly.toml'));
      expect(startRunsDevTooling(dir)).toBe(true);
    });

    it('withholds when a dev package’s installed manifest links to /dev/zero', () => {
      if (process.platform === 'win32') return;
      const dir = app({
        'package.json': pkg({ dependencies: { express: '^4' }, devDependencies: { tsx: '^4' }, scripts: { start: 'express' } }),
        'node_modules/tsx/.keep': '',
      });
      symlinkSync('/dev/zero', join(dir, 'node_modules/tsx/package.json'));
      expect(startRunsDevTooling(dir)).toBe(true);
    });
  });

  it.each([
    ['a start script named toString', { 'package.json': pkg({ dependencies: {}, scripts: { start: 'toString' } }) }],
    ['a start script naming __proto__', { 'package.json': pkg({ dependencies: {}, scripts: { start: '__proto__ x' } }) }],
    ['a Procfile running constructor', { 'package.json': pkg({ dependencies: {} }), Procfile: 'web: constructor\n' }],
    ['yarn running hasOwnProperty', { 'package.json': pkg({ dependencies: {}, scripts: { start: 'yarn hasOwnProperty' } }) }],
    ['npm running the script valueOf', { 'package.json': pkg({ dependencies: {}, scripts: { start: 'npm run valueOf' } }) }],
  ])('withholds, without throwing, for %s', (_label, files) => {
    expect(startRunsDevTooling(app(files))).toBe(true);
  });

  it('reads a railway.json nested 5,000 arrays deep without overflowing the stack', () => {
    const depth = 5000;
    const deep = (inner: string) => '['.repeat(depth) + inner + ']'.repeat(depth);
    expect(startRunsDevTooling(app({ 'package.json': pkg({ dependencies: {} }), 'railway.json': deep('') }))).toBe(false);
    expect(startRunsDevTooling(app({ 'package.json': pkg({ ...vite }), 'railway.json': deep(pkg({ startCommand: 'npx vite preview' })) }))).toBe(true);
  });
});

describe('a workspace root that does not list the scanned directory', () => {
  const lock = pkg({
    name: 'mono', lockfileVersion: 3, requires: true,
    packages: { '': { name: 'mono', workspaces: ['packages/*'] }, 'node_modules/internal-secret-pkg': { version: '9.9.9' } },
  });

  it('is not used: the scan fails as it would with no workspace above', async () => {
    const root = app({
      'package.json': pkg({ name: 'mono', private: true, workspaces: ['packages/*'] }),
      'package-lock.json': lock,
      'Downloads/someone-elses-app/package.json': pkg({ name: 'app', dependencies: { express: '4' } }),
    });
    const { scanLockfile } = await import('../../src/parsers/index.js');
    await expect(scanLockfile(join(root, 'Downloads/someone-elses-app'))).rejects.toMatchObject({ code: 'LOCKFILE_NOT_FOUND' });
  });

  it.each([
    [{ workspaces: { packages: ['apps/**', '!apps/legacy/**'] } }, {}, 'apps/web/site', true],
    [{ workspaces: { packages: ['apps/**', '!apps/legacy/**'] } }, {}, 'apps/legacy/site', false],
    [{ workspaces: ['./apps/web/'] }, {}, 'apps/web', true],
    [{ workspaces: ['apps/we*'] }, {}, 'apps/web', true],
    [{ workspaces: ['apps/*'] }, {}, 'apps/web/nested', false],
    [{}, { 'pnpm-workspace.yaml': "packages:\n  - 'apps/*' # the apps\n  - \"!apps/old\"\ncatalog:\n  - 'tools/*'\n" }, 'apps/web', true],
    [{}, { 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - '!apps/old'\n" }, 'apps/old', false],
    [{}, { 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\ncatalog:\n  - 'tools/*'\n" }, 'tools/x', false],
    [{}, { 'pnpm-workspace.yaml': "packages: ['libs/**', 'apps/web']\n" }, 'libs/a/b', true],
  ])('%j %j accepts %s as a member: %s', async (rootPackage, extra, member, accepted) => {
    const root = app({
      'package.json': pkg({ name: 'mono', private: true, ...rootPackage }),
      'package-lock.json': lock,
      [`${member}/package.json`]: pkg({ name: 'm' }),
      ...extra,
    });
    const { scanLockfile } = await import('../../src/parsers/index.js');
    const scanning = scanLockfile(join(root, member));
    if (accepted) await expect(scanning).resolves.toMatchObject({ packages: [expect.objectContaining({ name: 'internal-secret-pkg' })] });
    else await expect(scanning).rejects.toMatchObject({ code: 'LOCKFILE_NOT_FOUND' });
  });
});
