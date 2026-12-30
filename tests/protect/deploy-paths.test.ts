import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deployPaths } from '../../src/protect/install/deploy-paths.js';
import { probeChecks, unwireProbes, wireInstrumentScript } from '../../src/protect/install/probes.js';
import { readFileSync } from 'node:fs';

// `protect --check`: each hosting config in the repository that runs a build or install, and whether it
// runs the package.json step that adds dormant probes where the app is deployed.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(files: Record<string, string>, scripts: Record<string, string> = { build: 'patchstack-connect probes restore && next build && patchstack-connect probes instrument --best-effort' }): string {
  const dir = mkdtempSync(join(tmpdir(), 'ps-deploy-paths-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts, dependencies: { express: '5' } }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const POSTINSTALL = { start: 'node server.js', postinstall: 'patchstack-connect probes instrument --best-effort' };

describe('deploy paths', () => {
  it.each([
    ['vercel.json', '{"buildCommand":"npm run build"}', 'build', null],
    ['vercel.json', '{"buildCommand":"next build"}', 'build', 'runs the build tool directly'],
    ['vercel.json', '{"installCommand":"npm ci --ignore-scripts"}', 'postinstall', 'runs with --ignore-scripts'],
    ['vercel.json', '{"installCommand":"pnpm install"}', 'postinstall', null],
    ['netlify.toml', '[build]\ncommand = "pnpm build"\npublish = "dist"\n', 'build', null],
    ['netlify.toml', '[build]\n  command = "npx vite build"\n', 'build', 'runs the build tool directly'],
    ['wrangler.toml', 'name = "x"\n[build]\ncommand = "yarn build"\n', 'build', null],
    ['wrangler.toml', 'name = "x"\n[build] # the Worker\ncommand = "vite build"\n', 'build', 'runs the build tool directly'],
    ['wrangler.toml', 'name = "x"\n[build]\ncommand = "esbuild src/index.ts --bundle --outfile=dist/index.js"\n', 'build', 'runs the build tool directly'],
    ['railway.json', '{"build":{"buildCommand":"npm run build"}}', 'build', null],
    ['railway.json', '{"build":{"buildCommand":"npm ci --ignore-scripts && npm run build"}}', 'postinstall', 'runs with --ignore-scripts'],
    ['railway.toml', '[build]\nbuildCommand = "tsc -p ."\n', 'build', 'runs the build tool directly'],
    ['render.yaml', 'services:\n  - type: web\n    buildCommand: npm install && npm run build\n', 'build', null],
    ['render.yaml', 'services:\n  - type: web\n    buildCommand: "npm install && nuxt build"\n', 'build', 'runs the build tool directly'],
    ['.replit', 'run = "npm start"\n[deployment]\nbuild = ["sh", "-c", "npm run build"]\n', 'build', null],
    ['.replit', '[deployment]\nbuild = ["sh", "-c", "npx astro build"]\n', 'build', 'runs the build tool directly'],
    ['Dockerfile', 'FROM node:22\nCOPY . .\nRUN npm ci\nRUN npm run build\nCMD ["npm", "start"]\n', 'build', null],
    ['Dockerfile', 'FROM node:22\nCOPY . .\nRUN npm ci \\\n  && npx next build\nCMD ["npm", "start"]\n', 'build', 'runs the build tool directly'],
    ['Dockerfile', 'FROM node:22\nCOPY . .\nRUN npm ci --ignore-scripts\nCMD ["node", "server.js"]\n', 'postinstall', 'runs with --ignore-scripts'],
    ['Dockerfile', 'FROM node:22\nCOPY . .\nRUN ["npm", "ci"]\nCMD ["node", "server.js"]\n', 'postinstall', null],
    ['Dockerfile.prod', 'FROM node:22\nENV NPM_CONFIG_IGNORE_SCRIPTS=true\nRUN npm ci\n', 'postinstall', 'runs with --ignore-scripts'],
    ['.npmrc', 'ignore-scripts=true\n', 'postinstall', 'installs run no lifecycle scripts'],
  ])('%s: %s, with the step in %s', (file, text, stepIn, problem) => {
    const dir = app({ [file]: text });
    const found = deployPaths(dir, stepIn as string);
    expect(found.length).toBeGreaterThan(0);
    for (const one of found) expect(one.file).toBe(file);
    if (problem === null) expect(found.every((one) => one.problem === null)).toBe(true);
    else expect(found.some((one) => one.problem?.includes(problem as string))).toBe(true);
  });

  it('says nothing of a config that does not touch the step', () => {
    // A build command says nothing of a step that runs on install, and an install says nothing of a build step.
    expect(deployPaths(app({ 'vercel.json': '{"buildCommand":"next build"}' }), 'postinstall')).toEqual([]);
    expect(deployPaths(app({ 'vercel.json': '{"installCommand":"npm ci --ignore-scripts"}' }), 'build')).toEqual([]);
    expect(deployPaths(app({ 'netlify.toml': '[build]\npublish = "dist"\n' }), 'build')).toEqual([]);
    expect(deployPaths(app({}), 'build')).toEqual([]);
  });

  it('follows the package scripts a build command runs to the step, or names where it stops', () => {
    const wired = 'patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --best-effort';
    const prod = app({ 'netlify.toml': '[build]\ncommand = "npm run build:prod"\n' }, { build: wired, 'build:prod': 'vite build --mode production' });
    expect(deployPaths(prod, 'build')).toEqual([{ file: 'netlify.toml', command: 'npm run build:prod', problem: expect.stringContaining('`npm run build:prod` runs `(vite build --mode production)`, which never runs the `build` script') }]);
    // A script that runs the build script, which holds the step, two hops away.
    const reaches = app({ 'netlify.toml': '[build]\ncommand = "pnpm build:prod"\n', 'vercel.json': '{"buildCommand":"yarn run release"}' }, { build: wired, 'build:prod': 'npm run build', release: 'npm run-script build:prod' });
    expect(deployPaths(reaches, 'build')).toEqual([
      { file: 'vercel.json', command: 'yarn run release', problem: null },
      { file: 'netlify.toml', command: 'pnpm build:prod', problem: null },
    ]);
    // A workspace runner hands the build to other packages: not judged by these scripts.
    expect(deployPaths(app({ 'netlify.toml': '[build]\ncommand = "npm run build:all"\n' }, { build: wired, 'build:all': 'turbo run build' }), 'build')).toEqual([]);
  });

  it('names an install after the step, which replaces the files it instrumented, and protect runs the step again after it', () => {
    const wired = 'patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --best-effort';
    // A deploy that ends with a production reinstall (`npm ci --omit=dev`), in the hosting config.
    const replit = app({ '.replit': '[deployment]\nbuild = ["sh", "-c", "npm run build && npm ci --omit=dev"]\n' }, { build: wired });
    expect(deployPaths(replit, 'build')).toEqual([{ file: '.replit', command: 'sh -c npm run build && npm ci --omit=dev', problem: expect.stringContaining('`npm ci` runs after `probes instrument`') }]);
    // `npm prune` keeps what it leaves, probes included.
    expect(deployPaths(app({ '.replit': '[deployment]\nbuild = ["sh", "-c", "npm run build && npm prune --omit=dev"]\n' }, { build: wired }), 'build'))
      .toEqual([{ file: '.replit', command: 'sh -c npm run build && npm prune --omit=dev', problem: null }]);
    // An install that runs lifecycle scripts runs an install-time step again; one with --ignore-scripts does not.
    const scripts = { build: `${wired}`, postinstall: 'patchstack-connect probes instrument --best-effort' };
    expect(deployPaths(app({ 'netlify.toml': '[build]\ncommand = "npm run build && npm ci --omit=dev"\n' }, scripts), 'build').every((one) => one.problem === null)).toBe(true);
    expect(deployPaths(app({ 'netlify.toml': '[build]\ncommand = "npm run build && npm ci --omit=dev --ignore-scripts"\n' }, scripts), 'build').some((one) => one.problem?.includes('runs after `probes instrument`'))).toBe(true);

    // In the build script itself: named, then protect adds the step after the install, and nothing is named.
    const ending = app({}, { build: `${wired} && npm ci --omit=dev` });
    expect(deployPaths(ending, 'build')).toEqual([{ file: 'package.json', command: `${wired} && npm ci --omit=dev`, problem: expect.stringContaining('`npm ci` runs after') }]);
    expect(wireInstrumentScript(ending, null).changed).toEqual(['package.json']);
    const build = (JSON.parse(readFileSync(join(ending, 'package.json'), 'utf8')) as { scripts: { build: string } }).scripts.build;
    expect(build).toMatch(/^patchstack-connect probes restore --best-effort && vite build && patchstack-connect probes instrument --best-effort && npm ci --omit=dev && \S+ probes instrument/);
    expect(deployPaths(ending, 'build')).toEqual([]);
    expect(wireInstrumentScript(ending, null).changed).toEqual([]);
    unwireProbes(ending);
    expect((JSON.parse(readFileSync(join(ending, 'package.json'), 'utf8')) as { scripts: { build: string } }).scripts.build).toBe('vite build && npm ci --omit=dev');
    // The hosting config that ends in the install, with the step written after it, is not named.
    const appended = app({ '.replit': '[deployment]\nbuild = ["sh", "-c", "npm run build && npm ci --omit=dev && npx @patchstack/connect probes instrument"]\n' }, { build: wired });
    expect(deployPaths(appended, 'build').every((one) => one.problem === null)).toBe(true);
  });

  it('reads the workspace root above the app too', () => {
    const root = app({ 'vercel.json': '{"buildCommand":"turbo run build"}', 'Dockerfile': 'FROM node:22\nRUN pnpm install\nRUN pnpm exec vite build\n' });
    const member = join(root, 'apps', 'web');
    mkdirSync(member, { recursive: true });
    const found = deployPaths(member, 'build', root);
    expect(found).toEqual([
      { file: '../../vercel.json', command: 'turbo run build', problem: null },
      expect.objectContaining({ file: '../../Dockerfile', command: 'pnpm exec vite build', problem: expect.stringContaining('npm run build') }),
    ]);
  });

  it('are lines of protect --check, a ✗ with what to change for each that skips the step', () => {
    const ok = probeChecks(app({ 'vercel.json': '{"buildCommand":"npm run build"}' }), false);
    expect(ok).toContainEqual(expect.objectContaining({ label: 'the deploy runs the `build` step (vercel.json: `npm run build`)', ok: true }));
    const skipped = probeChecks(app({ 'netlify.toml': '[build]\ncommand = "next build"\n' }), false);
    expect(skipped).toContainEqual(expect.objectContaining({
      label: 'the deploy runs the `build` step (netlify.toml: `next build`)',
      ok: false,
      hint: expect.stringContaining("use the package's build script (`npm run build`) instead"),
    }));
    expect(skipped.find((check) => check.label.startsWith('the deploy runs'))?.optional).toBeUndefined();
    // Where a Connect build plugin adds the probes, a skipped script is a note, not a failure.
    const withPlugin = probeChecks(app({
      'netlify.toml': '[build]\ncommand = "next build"\n',
      'next.config.mjs': "import { withPatchstackProbes } from '@patchstack/connect/probes';\nexport default withPatchstackProbes({});\n",
    }), false);
    expect(withPlugin).toContainEqual(expect.objectContaining({ label: 'the deploy runs the `build` step (netlify.toml: `next build`)', ok: false, optional: true, hint: expect.stringContaining('the Connect build plugin still adds the probes') }));
    const install = probeChecks(app({ Dockerfile: 'FROM node:22\nRUN npm ci --ignore-scripts\n' }, POSTINSTALL), false);
    expect(install).toContainEqual(expect.objectContaining({ ok: false, hint: expect.stringContaining('drop --ignore-scripts') }));
  });

  it('notes on --check that Yarn 1 runs postinstall only on an install that changes something', () => {
    const yarn = app({ 'yarn.lock': '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n' }, POSTINSTALL);
    expect(probeChecks(yarn, true)).toContainEqual(expect.objectContaining({ label: 'Yarn 1 runs postinstall only on an install that changes something', ok: false, optional: true }));
    const npm = app({ 'package-lock.json': '{}' }, POSTINSTALL);
    expect(probeChecks(npm, true).some((check) => check.label.startsWith('Yarn 1'))).toBe(false);
  });
});
